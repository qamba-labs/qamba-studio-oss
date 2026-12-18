import { test } from "node:test";
import assert from "node:assert/strict";
import { cutsFromScores, shotsFromCuts, type FrameScore } from "./sceneCuts.ts";

const series = (ds: number[], step = 0.25): FrameScore[] => ds.map((d, i) => ({ t: (i + 1) * step, d }));

test("a lone spike over a quiet shot is a cut", () => {
  const s = series([0.02, 0.03, 0.02, 0.02, 0.6, 0.02, 0.03, 0.02, 0.02, 0.02]);
  assert.deepEqual(cutsFromScores(s), [1.25]);
});

test("steady motion is not a cut, however busy", () => {
  const s = series(Array.from({ length: 40 }, (_, i) => 0.18 + (i % 3) * 0.02));
  assert.deepEqual(cutsFromScores(s), []);
});

test("a cut spread over two samples is one cut, at the larger", () => {
  const s = series([0.02, 0.02, 0.02, 0.4, 0.55, 0.02, 0.02, 0.02, 0.02]);
  assert.deepEqual(cutsFromScores(s), [1.25]);
});

test("two cuts closer than the shortest shot keep the first", () => {
  const s = series([0.02, 0.02, 0.02, 0.6, 0.02, 0.6, 0.02, 0.02, 0.02, 0.02]);
  assert.deepEqual(cutsFromScores(s, { minShotSec: 0.6 }), [1]);
});

test("a change below the absolute floor is never a cut", () => {
  const s = series([0.001, 0.001, 0.001, 0.15, 0.001, 0.001, 0.001]);
  assert.deepEqual(cutsFromScores(s), []);
});

test("shots cover the whole video and fold a short tail into the last shot", () => {
  assert.deepEqual(shotsFromCuts([2, 5], 8), [
    { inSec: 0, outSec: 2 }, { inSec: 2, outSec: 5 }, { inSec: 5, outSec: 8 },
  ]);
  assert.deepEqual(shotsFromCuts([2, 7.8], 8), [{ inSec: 0, outSec: 2 }, { inSec: 2, outSec: 8 }]);
  assert.deepEqual(shotsFromCuts([], 8), [{ inSec: 0, outSec: 8 }]);
});
