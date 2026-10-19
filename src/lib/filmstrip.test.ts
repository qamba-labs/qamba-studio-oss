// node --test src/lib/filmstrip.test.ts
//
// A clip's filmstrip shows the frames the clip PLAYS. The failure this guards
// is a sheet stretched across the clip whatever its trim — frames it never
// plays — and it is invisible in code review, since any tile looks plausible.
import test from "node:test";
import assert from "node:assert/strict";
import { asFilmstrip, filmstripTiles, slotCount, tileStyle } from "./filmstrip.ts";
import type { ClipOp } from "./db/types";

const strip = { count: 12, interval_ms: 1000 };   // a 12s take, one tile a second
const clip = (in_ms: number, duration_ms: number, ops: ClipOp[] = []) => ({ in_ms, duration_ms, ops });

test("a clip trimmed to 6s..9s shows tiles 6, 7 and 8 — not 0..11 squeezed", () => {
  assert.deepEqual(filmstripTiles(clip(6000, 3000), strip, 3), [6, 7, 8]);
});

test("a reversed clip shows its window backwards", () => {
  assert.deepEqual(filmstripTiles(clip(6000, 3000, [{ op: "reverse" }]), strip, 3), [8, 7, 6]);
});

test("a reversed slot centred on a tile boundary lands on that tile, not one early", () => {
  // Measured in /ws-demo: (1 - 5/6) x 6000 = 999.9999999999998, which a bare
  // floor turned into tile 0 — the last slot of a reversed 6s clip one second
  // off, and nothing about the picture says so.
  const six = { count: 6, interval_ms: 1000 };
  assert.deepEqual(filmstripTiles(clip(0, 6000, [{ op: "reverse" }]), six, 3), [5, 3, 1]);
  assert.deepEqual(filmstripTiles(clip(0, 6000), six, 3), [1, 3, 5]);
});

test("a 2x clip covers twice its length of source", () => {
  assert.deepEqual(filmstripTiles(clip(0, 3000, [{ op: "speed", rate: 2 }]), strip, 3), [1, 3, 5]);
});

test("tiles are clamped to the sprite past the end of the take", () => {
  assert.deepEqual(filmstripTiles(clip(11000, 3000), strip, 3), [11, 11, 11]);
});

test("slot count follows the clip's width, at least one", () => {
  assert.equal(slotCount(300, 100), 3);
  assert.equal(slotCount(20, 100), 1);
  assert.equal(slotCount(0, 100), 1);
});

test("percentage positioning puts tile i in the box", () => {
  assert.deepEqual(tileStyle(0, 12), { backgroundSize: "1200% 100%", backgroundPosition: "0% 0" });
  assert.deepEqual(tileStyle(11, 12), { backgroundSize: "1200% 100%", backgroundPosition: "100% 0" });
  assert.equal(tileStyle(0, 1).backgroundPosition, "0% 0");
});

test("a malformed or absent strip is null", () => {
  assert.equal(asFilmstrip({}), null);
  assert.equal(asFilmstrip({ filmstrip: { key: "k", count: 0, interval_ms: 1000 } }), null);
  assert.deepEqual(asFilmstrip({ filmstrip: { key: "k", count: 5, interval_ms: 1000, w: 160 } }),
                   { key: "k", count: 5, interval_ms: 1000 });
});

// The sprite's geometry is the worker's: pinned to its source so the two
// cannot drift (tile i = frame at i x interval_ms, one row).
import { readFileSync } from "node:fs";
test("the worker still writes one row of 160x90 tiles about a second apart", () => {
  const py = readFileSync(new URL("../../worker/media.py", import.meta.url), "utf8");
  assert.match(py, /FILMSTRIP_TILE_W, FILMSTRIP_TILE_H = 160, 90/);
  assert.match(py, /count = max\(1, min\(int\(max_frames\), math\.ceil\(duration_ms \/ 1000\)\)\)/);
  assert.match(py, /tile=\{count\}x1/);
});
