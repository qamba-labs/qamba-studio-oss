// The layer geometry, pinned to the Python twin that is itself measured
// against ffmpeg. The numbers come from `scripts/gen_layer_golden.py` running
// the REAL `worker/layer_geometry.py`; nothing here is transcribed by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fitDecrease, place, rotated, scaled, stageScale } from "./layerGeometry.ts";

const gold = JSON.parse(readFileSync(new URL("./__fixtures__/layer_geometry.json", import.meta.url), "utf8"));

test("the aspect fit of a crop window is ffmpeg's, case for case", () => {
  assert.ok(gold.fit_decrease.length > 20);
  for (const { in: [cw, ch, W, H], out: [w, h] } of gold.fit_decrease) {
    assert.deepEqual(fitDecrease(cw, ch, W, H), { w, h }, `${cw}x${ch} in ${W}x${H}`);
  }
});

test("a scaled layer rounds the way `-2` does", () => {
  for (const { in: [w, h, s], out: [sw, sh] } of gold.scaled) {
    assert.deepEqual(scaled(w, h, s), { w: sw, h: sh }, `${w}x${h} * ${s}`);
  }
});

test("a rotated layer's canvas is rotw/roth rounded half-up", () => {
  for (const { in: [w, h, a], out: [bw, bh] } of gold.rotated) {
    assert.deepEqual(rotated(w, h, a), { w: bw, h: bh }, `${w}x${h} @ ${a}°`);
  }
});

test("a placed layer lands where the compositor overlays it", () => {
  assert.ok(gold.place.length > 100);
  for (const { in: [W, H, lw, lh, s, a, tx, ty], out } of gold.place) {
    assert.deepEqual(place(W, H, lw, lh, { scale: s, rotate: a, tx, ty }), out,
      `${lw}x${lh} on ${W}x${H} s=${s} r=${a} t=${tx},${ty}`);
  }
});

test("the stage scale is the frame contained in the stage, 1 when unmeasured", () => {
  assert.equal(stageScale({ w: 1280, h: 720 }, { w: 640, h: 360 }), 0.5);
  // a 16:9 stage showing a vertical cut is limited by its height
  assert.equal(stageScale({ w: 1080, h: 1920 }, { w: 800, h: 450 }), 450 / 1920);
  assert.equal(stageScale(null, { w: 640, h: 360 }), 1);
  assert.equal(stageScale({ w: 1280, h: 720 }, { w: 0, h: 0 }), 1);
});
