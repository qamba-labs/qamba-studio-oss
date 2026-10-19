// Machine-readable AI-output marking for PNG, the JS twin of worker/ai_marking.py
// (EU AI Act Art. 50(2); see that module for the sources and the limits).
// Used where generated images never pass through the worker: the `hosted`
// edge function and the desktop's local and BYOK renders. Video and audio are
// marked by the worker's ffmpeg remux only; a browser cannot remux.
// Byte-identical to the Python output: pinned by director/aiMarking.test.mjs.

const IPTC = 'http://cv.iptc.org/newscodes/digitalsourcetype/';
const SOURCES = {generated: 'trainedAlgorithmicMedia', composite: 'compositeWithTrainedAlgorithmicMedia'};
export const AI_LABEL = 'Made with AI (Qamba Studio)';
const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const XMP_KEY = new TextEncoder().encode('XML:com.adobe.xmp');

export function sourceUrl(kind) {
  if (!(kind in SOURCES)) throw new Error(`unknown AI marking kind ${kind}`);
  return IPTC + SOURCES[kind];
}

export function xmp(kind) {
  return '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>'
    + '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description rdf:about="" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"'
    + ' xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + `<Iptc4xmpExt:DigitalSourceType>${sourceUrl(kind)}</Iptc4xmpExt:DigitalSourceType>`
    + `<dc:description><rdf:Alt><rdf:li xml:lang="x-default">${AI_LABEL}</rdf:li></rdf:Alt></dc:description>`
    + '</rdf:Description></rdf:RDF></x:xmpmeta>'
    + '<?xpacket end="w"?>';
}

let TABLE = null;
function crc32(bytes) {
  if (!TABLE) {
    TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const u32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));
function startsWith(b, i, prefix) {
  for (let k = 0; k < prefix.length; k++) if (b[i + k] !== prefix[k]) return false;
  return true;
}

function chunk(type, data) {
  const t = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out.set(t, 4);
  out.set(data, 8);
  const td = new Uint8Array(4 + data.length);
  td.set(t, 0); td.set(data, 4);
  v.setUint32(8 + data.length, crc32(td));
  return out;
}

const isXmp = (b, i) => ascii(b, i + 4, 4) === 'iTXt' && startsWith(b, i + 8, XMP_KEY) && b[i + 8 + XMP_KEY.length] === 0;

/** A provider C2PA manifest (JUMBF labelled `c2pa`) is hash-bound to the
 *  bytes; rewriting the file would invalidate it, so it is left alone. */
export function hasC2pa(bytes) {
  const s = ascii(bytes, 0, Math.min(bytes.length, 8 << 20));
  return s.includes('jumb') && s.includes('c2pa');
}

export function markPngBytes(png, kind = 'generated') {
  if (!SIG.every((x, i) => png[i] === x)) throw new Error('not a PNG');
  const body = new TextEncoder().encode(xmp(kind));
  const data = new Uint8Array(XMP_KEY.length + 5 + body.length);
  data.set(XMP_KEY, 0); data.set(body, XMP_KEY.length + 5);
  const itxt = chunk('iTXt', data);
  const parts = [png.subarray(0, 8)];
  let i = 8, inserted = false;
  while (i < png.length) {
    const n = u32(png, i), end = i + 12 + n;
    if (end > png.length) throw new Error('truncated PNG');
    if (!isXmp(png, i)) parts.push(png.subarray(i, end));
    if (ascii(png, i + 4, 4) === 'IHDR' && !inserted) { parts.push(itxt); inserted = true; }
    i = end;
  }
  if (!inserted) throw new Error('PNG has no IHDR');
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function pngSourceType(png) {
  let i = 8;
  while (i + 8 <= png.length) {
    const n = u32(png, i);
    if (isXmp(png, i)) {
      const t = new TextDecoder().decode(png.subarray(i + 8, i + 8 + n));
      const m = /<Iptc4xmpExt:DigitalSourceType>([^<]+)</.exec(t);
      if (m) return m[1];
    }
    i += 12 + n;
  }
  return null;
}

/** Never throws and never fails a render: an unmarkable file goes up as it was. */
export function markGeneratedImage(bytes, contentType, kind = 'generated') {
  try {
    if (!/^image\/png\b/i.test(contentType || '') || hasC2pa(bytes)) return bytes;
    return markPngBytes(bytes, kind);
  } catch {
    return bytes;
  }
}
