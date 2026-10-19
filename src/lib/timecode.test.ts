// node --test src/lib/timecode.test.ts
//
// The editor stepped and labelled time at 24 fps whatever the timeline said,
// and wrote it in tenths of a second — which names no frame. These pin the
// rate, the SMPTE arithmetic at the boundaries where a floor goes wrong, and
// the ruler's zoom ladder.
import test from "node:test";
import assert from "node:assert/strict";
import { frameIndex, frameStepMs, quantizeMs, rulerStep, smpte, timelineFps } from "./timecode.ts";

test("the rate is the timeline's, with a sane default", () => {
  assert.equal(timelineFps({ fps: 30 }), 30);
  assert.equal(timelineFps({ fps: 0 }), 24);
  assert.equal(timelineFps({ fps: Number.NaN }), 24);
  assert.equal(timelineFps(null), 24);
  assert.equal(frameStepMs(25), 40);
});

test("SMPTE names the frame on screen", () => {
  assert.equal(smpte(0, 24), "00:00:00:00");
  assert.equal(smpte(1000, 24), "00:00:01:00");
  assert.equal(smpte(1041, 24), "00:00:01:00", "41ms is still frame 24 of the first second");
  assert.equal(smpte(1042, 24), "00:00:01:01");
  assert.equal(smpte(3723000 + 500, 24), "01:02:03:12");
  assert.equal(smpte(61000, 30), "00:01:01:00");
});

test("a frame boundary computed in ms is that frame, not the one before it", () => {
  // 239 frames at 24 fps = 9958.333…ms, which divides back to 238.99999999999997.
  const at = 239 * (1000 / 24);
  assert.equal(frameIndex(at, 24), 239);
  assert.equal(smpte(at, 24), "00:00:09:23");
});

test("a fractional rate counts real frames on its nominal base", () => {
  // 29.97: frame 30 is the first frame of 'second' 1 in non-drop timecode.
  assert.equal(smpte(30 * (1000 / 29.97), 29.97), "00:00:01:00");
});

test("the ruler form drops a zero hours field", () => {
  assert.equal(smpte(10000, 24, { short: true }), "00:10:00");
  assert.equal(smpte(3600000, 24, { short: true }), "01:00:00:00");
});

test("positions quantise to the nearest frame", () => {
  assert.equal(quantizeMs(1000, 24), 1000);
  assert.equal(Math.round(quantizeMs(1030, 24)), 1042);
  assert.equal(quantizeMs(-5, 24), 0);
});

test("the ruler rules in frames when zoomed in and in minutes when zoomed out", () => {
  // 3px per ms: a frame is 125px — label every frame.
  assert.deepEqual(rulerStep(3, 24), { major: 1000 / 24, minor: 1000 / 24 });
  // 0.06px per ms (60px a second): two-second labels.
  assert.equal(rulerStep(0.06, 24).major, 2000);
  // Very far out: the top of the ladder.
  assert.equal(rulerStep(1e-6, 24).major, 600000);
  // Unmeasured: the old fixed grid.
  assert.deepEqual(rulerStep(0, 24), { major: 10000, minor: 5000 });
});
