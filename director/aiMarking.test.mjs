import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {markPngBytes, pngSourceType, markGeneratedImage, hasC2pa} from './aiMarking.js';

// Emitted by the REAL worker/ai_marking.py (see the generator in the commit
// that added it); the two languages must write the same bytes.
const fx = JSON.parse(readFileSync(new URL('../src/lib/__fixtures__/ai_marking_png.json', import.meta.url)));
const hex = (s) => Uint8Array.from(s.match(/../g), (h) => parseInt(h, 16));
const toHex = (b) => Buffer.from(b).toString('hex');

test('the JS twin writes exactly what the Python writes', () => {
  assert.equal(toHex(markPngBytes(hex(fx.source), 'generated')), fx.generated);
  assert.equal(toHex(markPngBytes(hex(fx.source), 'composite')), fx.composite);
});

test('marking is idempotent and readable', () => {
  const once = markPngBytes(hex(fx.source), 'generated');
  assert.equal(toHex(markPngBytes(once, 'generated')), fx.generated);
  assert.match(pngSourceType(once), /trainedAlgorithmicMedia$/);
});

test('a non-PNG, a broken PNG or a C2PA-carrying PNG goes up unchanged', () => {
  const jpg = new Uint8Array([0xff, 0xd8, 0xff]);
  assert.equal(markGeneratedImage(jpg, 'image/jpeg'), jpg);
  const broken = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  assert.equal(markGeneratedImage(broken, 'image/png'), broken);
  const src = hex(fx.source);
  const withC2pa = new Uint8Array([...src.subarray(0, 33), ...new TextEncoder().encode('\0\0\0\x08caBXjumbc2pa'), ...src.subarray(33)]);
  assert.ok(hasC2pa(withC2pa));
  assert.equal(markGeneratedImage(withC2pa, 'image/png'), withC2pa);
});
