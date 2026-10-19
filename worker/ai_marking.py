"""Machine-readable "this was made by AI" marking for generated media.

Regulation (EU) 2024/1689 Art. 50(2): a provider of an AI system that generates
synthetic audio, image, video or text must mark its output "in a
machine-readable format and detectable as artificially generated or
manipulated". It applies from 2 August 2026. Regulation (EU) 2026/1744 (the
Digital Omnibus on AI, in force 27 July 2026) gives systems placed on the
market BEFORE that date until 2 December 2026; a system placed on the market
after it has to comply from the start.

What this module does is the METADATA layer of that, in the vocabulary the
industry already reads: IPTC's Digital Source Type
(`trainedAlgorithmicMedia` for a model output, `compositeWithTrainedAlgorithmicMedia`
for an edit that combines AI output with other material, which is what a
timeline render is). PNG gets it as an XMP packet in an iTXt chunk; audio and
video get it as container metadata through a stream-copy remux, so no pixel or
sample is re-encoded.

Two limits, stated rather than hidden:
  * metadata is stripped by any re-encode or screenshot. The Art. 50(2)
    standard is "effective, interoperable, robust and reliable as far as
    technically feasible"; a watermark in the signal itself is the robust
    layer and is NOT done here (see docs/costu/release-approval-batch.md).
  * marking must NEVER cost a render. Every failure leaves the file as it was
    and returns False; the caller uploads it regardless.
"""
from __future__ import annotations

import os
import shutil
import struct
import subprocess
import tempfile
import zlib

IPTC = "http://cv.iptc.org/newscodes/digitalsourcetype/"
SOURCES = {
    "generated": "trainedAlgorithmicMedia",
    "composite": "compositeWithTrainedAlgorithmicMedia",
}
LABEL = "Made with AI (Qamba Studio)"

_PNG_SIG = b"\x89PNG\r\n\x1a\n"
_XMP_KEY = b"XML:com.adobe.xmp"
_AV_EXT = {".mp4", ".mov", ".m4v", ".m4a", ".webm", ".mkv", ".mp3", ".wav", ".flac", ".ogg", ".opus", ".aac"}


def source_url(kind: str) -> str:
    if kind not in SOURCES:
        raise ValueError(f"unknown AI marking kind {kind!r}")
    return IPTC + SOURCES[kind]


def comment(kind: str) -> str:
    return f"{LABEL}. digitalsourcetype={source_url(kind)}"


def xmp(kind: str) -> bytes:
    return (
        '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description rdf:about="" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"'
        ' xmlns:dc="http://purl.org/dc/elements/1.1/">'
        f"<Iptc4xmpExt:DigitalSourceType>{source_url(kind)}</Iptc4xmpExt:DigitalSourceType>"
        f'<dc:description><rdf:Alt><rdf:li xml:lang="x-default">{LABEL}</rdf:li></rdf:Alt></dc:description>'
        "</rdf:Description></rdf:RDF></x:xmpmeta>"
        '<?xpacket end="w"?>'
    ).encode("utf-8")


def _chunk(ctype: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", zlib.crc32(ctype + data) & 0xFFFFFFFF)


def mark_png_bytes(png: bytes, kind: str) -> bytes:
    """Insert the XMP packet right after IHDR. An existing XMP iTXt is replaced,
    so marking twice leaves one packet rather than two that may disagree."""
    if not png.startswith(_PNG_SIG):
        raise ValueError("not a PNG")
    out, i, inserted = [_PNG_SIG], len(_PNG_SIG), False
    itxt = _chunk(b"iTXt", _XMP_KEY + b"\x00\x00\x00\x00\x00" + xmp(kind))
    while i < len(png):
        (n,) = struct.unpack(">I", png[i:i + 4])
        ctype = png[i + 4:i + 8]
        end = i + 12 + n
        if end > len(png):
            raise ValueError("truncated PNG")
        body = png[i + 8:i + 8 + n]
        if not (ctype == b"iTXt" and body.startswith(_XMP_KEY + b"\x00")):
            out.append(png[i:end])
        if ctype == b"IHDR" and not inserted:
            out.append(itxt)
            inserted = True
        i = end
    if not inserted:
        raise ValueError("PNG has no IHDR")
    return b"".join(out)


def png_source_type(png: bytes) -> str | None:
    """Read the marking back (tests, and anyone checking a delivered file)."""
    i = len(_PNG_SIG)
    while i + 8 <= len(png):
        (n,) = struct.unpack(">I", png[i:i + 4])
        ctype, body = png[i + 4:i + 8], png[i + 8:i + 8 + n]
        if ctype == b"iTXt" and body.startswith(_XMP_KEY + b"\x00"):
            text = body.decode("utf-8", "replace")
            a = text.find("<Iptc4xmpExt:DigitalSourceType>")
            b = text.find("</Iptc4xmpExt:DigitalSourceType>")
            if a >= 0 and b > a:
                return text[a + len("<Iptc4xmpExt:DigitalSourceType>"):b]
        i += 12 + n
    return None


def _ffmpeg_tag(path: str, kind: str) -> None:
    ext = os.path.splitext(path)[1].lower()
    fd, tmp = tempfile.mkstemp(suffix=ext, dir=os.path.dirname(path) or None)
    os.close(fd)
    try:
        args = ["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", path, "-map", "0", "-c", "copy",
                "-map_metadata", "0", "-metadata", f"comment={comment(kind)}",
                "-metadata", f"description={LABEL}"]
        if ext in {".mp4", ".mov", ".m4v", ".m4a"}:
            args += ["-movflags", "+faststart"]
        subprocess.run(args + [tmp], check=True, capture_output=True, timeout=600)
        if os.path.getsize(tmp) <= 0:
            raise RuntimeError("empty remux")
        shutil.move(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def has_c2pa(path: str, window: int = 8 << 20) -> bool:
    """A provider's own C2PA manifest (OpenAI images carry one) is a stronger
    mark than ours and is hash-bound to the bytes: inserting a chunk or
    remuxing would invalidate it. The manifest store is a JUMBF box labelled
    `c2pa`; it sits near the start (PNG caBX, JPEG APP11) or in a top-level box
    of an MP4, so the first and last `window` bytes are searched."""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            head = f.read(window)
            tail = b""
            if size > window:
                f.seek(max(window, size - window))
                tail = f.read(window)
        return any(b"jumb" in buf and b"c2pa" in buf for buf in (head, tail))
    except OSError:
        return False


def mark_file(path: str, kind: str = "generated") -> bool:
    """Mark a generated file in place. True when marked; False (and the file
    untouched) when the format is not handled, the file already carries a
    provider C2PA manifest, or anything went wrong."""
    try:
        source_url(kind)
        if has_c2pa(path):
            print(f"[ai_marking] {os.path.basename(path)} carries a C2PA manifest; left as delivered", flush=True)
            return False
        ext = os.path.splitext(path)[1].lower()
        if ext == ".png":
            with open(path, "rb") as f:
                data = f.read()
            marked = mark_png_bytes(data, kind)
            tmp = path + ".aimark"
            with open(tmp, "wb") as f:
                f.write(marked)
            os.replace(tmp, path)
            return True
        if ext in _AV_EXT and shutil.which("ffmpeg"):
            _ffmpeg_tag(path, kind)
            return True
    except Exception as e:  # noqa: BLE001 — marking never fails a render
        print(f"[ai_marking] could not mark {os.path.basename(path)}: {e}", flush=True)
    return False
