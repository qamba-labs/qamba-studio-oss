"""EU AI Act Art. 50(2) metadata marking (worker/ai_marking.py)."""
import os
import shutil
import struct
import subprocess
import zlib

import pytest

import ai_marking as M


def _png(w=2, h=2):
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\x00\x00\x00" * w for _ in range(h))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def test_png_is_marked_with_the_iptc_source_type():
    out = M.mark_png_bytes(_png(), "generated")
    assert M.png_source_type(out) == "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"
    assert out.startswith(b"\x89PNG") and out.endswith(_png()[-12:])


def test_marking_twice_leaves_one_packet_and_the_latest_kind():
    twice = M.mark_png_bytes(M.mark_png_bytes(_png(), "generated"), "composite")
    assert twice.count(b"XML:com.adobe.xmp") == 1
    assert M.png_source_type(twice).endswith("compositeWithTrainedAlgorithmicMedia")


def test_every_chunk_crc_is_valid_after_marking():
    data = M.mark_png_bytes(_png(), "generated")
    i = 8
    while i < len(data):
        (n,) = struct.unpack(">I", data[i:i + 4])
        t, d = data[i + 4:i + 8], data[i + 8:i + 8 + n]
        (crc,) = struct.unpack(">I", data[i + 8 + n:i + 12 + n])
        assert crc == zlib.crc32(t + d) & 0xFFFFFFFF
        i += 12 + n


def test_unknown_kind_is_refused_and_a_file_is_never_broken(tmp_path):
    with pytest.raises(ValueError):
        M.source_url("human")
    p = tmp_path / "x.png"
    p.write_bytes(b"not a png")
    assert M.mark_file(str(p)) is False
    assert p.read_bytes() == b"not a png"


def test_a_provider_c2pa_manifest_is_left_alone(tmp_path):
    p = tmp_path / "x.png"
    body = _png()
    p.write_bytes(body[:33] + b"\x00\x00\x00\x08caBXjumbc2pa" + body[33:])
    before = p.read_bytes()
    assert M.mark_file(str(p)) is False
    assert p.read_bytes() == before


def test_mark_file_writes_png_in_place(tmp_path):
    p = tmp_path / "x.png"
    p.write_bytes(_png())
    assert M.mark_file(str(p), "generated") is True
    assert M.png_source_type(p.read_bytes()).endswith("trainedAlgorithmicMedia")


def test_b2_put_marks_only_when_asked(tmp_path, monkeypatch):
    import media
    root = tmp_path / "media"
    monkeypatch.setenv("QAMBA_MEDIA_ROOT", str(root))
    a, b = tmp_path / "a.png", tmp_path / "b.png"
    a.write_bytes(_png()); b.write_bytes(_png())
    media.b2_put(str(a), "images/a.png", content_type="image/png", ai="generated")
    media.b2_put(str(b), "frames/b.png", content_type="image/png")
    assert M.png_source_type((root / "images/a.png").read_bytes())
    assert M.png_source_type((root / "frames/b.png").read_bytes()) is None


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="ffmpeg not installed")
def test_video_gets_container_metadata_without_reencoding(tmp_path):
    p = tmp_path / "x.mp4"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=1",
                    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-shortest",
                    "-c:v", "libx264", "-c:a", "aac", str(p)], check=True)
    def vhash():
        return subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", str(p), "-map", "0:v", "-c", "copy",
                               "-f", "md5", "-"], check=True, capture_output=True, text=True).stdout
    before = vhash()
    assert M.mark_file(str(p), "composite") is True
    tags = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format_tags", "-of", "json", str(p)],
                          check=True, capture_output=True, text=True).stdout
    assert "compositeWithTrainedAlgorithmicMedia" in tags
    assert vhash() == before


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_a_video_ffmpeg_cannot_read_is_left_exactly_as_it_was(tmp_path, capsys):
    p = tmp_path / "broken.mp4"
    p.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"garbage" * 50)
    before = p.read_bytes()
    assert M.mark_file(str(p), "generated") is False
    assert p.read_bytes() == before
    assert "could not mark" in capsys.readouterr().out
    assert not [x for x in tmp_path.iterdir() if x.name != "broken.mp4"], "no temp file is left behind"


def test_formats_it_does_not_handle_are_reported_unmarked(tmp_path):
    p = tmp_path / "x.jpg"
    p.write_bytes(b"\xff\xd8\xff\xe0" + b"\x00" * 20)
    assert M.mark_file(str(p)) is False
    assert p.read_bytes().startswith(b"\xff\xd8")
