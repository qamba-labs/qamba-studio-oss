// node --test src/lib/waveform.test.ts
//
// An audio clip's waveform is drawn from the window of the file it PLAYS. The
// failure this replaces drew the file's first seconds under every clip, so
// every case below is one where the old display showed the wrong sound and
// nothing about the picture said so.
import test from "node:test";
import assert from "node:assert/strict";
import { clipPeaks, peakBucketMs, waveColumns, wavePath, PEAK_BUCKETS } from "./waveform.ts";
import type { ClipOp } from "./db/types";

/** A file of `n` buckets that is silent except for `loud` (index -> level). */
function peaksWith(loud: Record<number, number>, n = PEAK_BUCKETS): number[] {
  const p = new Array<number>(n).fill(0.01);
  for (const [i, v] of Object.entries(loud)) p[Number(i)] = v;
  return p;
}

const clip = (in_ms: number, duration_ms: number, ops: ClipOp[] = []) =>
  ({ in_ms, duration_ms, ops }) as { in_ms: number; duration_ms: number; ops: ClipOp[] };

test("a stored bucket length wins over any derivation", () => {
  assert.equal(peakBucketMs(1600, 10300, 6.4), 6.4);
  assert.equal(peakBucketMs(1600, 10300, 0), 6.375, "a zero is not a length");
  assert.equal(peakBucketMs(1600, 10300, "6.4"), 6.375, "a string is not a length");
});

// The SAME cases as worker/tests/test_waveform_ffmpeg.py.
test("the fallback matches the worker's arithmetic", () => {
  const cases: [number, number][] = [
    [10000, 6.25], [10300, 6.375], [174880, 109.25], [180000, 112.5], [150, 0.125],
  ];
  for (const [ms, want] of cases) assert.equal(peakBucketMs(1600, ms), want, `${ms}ms`);
});

test("nothing to map onto is null, never a guess", () => {
  assert.equal(peakBucketMs(0, 10000), null);
  assert.equal(peakBucketMs(1600, null), null);
  assert.equal(peakBucketMs(1600, 0), null);
  assert.equal(peakBucketMs(1600, Number.NaN), null);
});

test("a clip cut from the middle draws the middle, not the head of the file", () => {
  // 10s file at 6.25ms/bucket. A loud event at 7.0s = bucket 1120.
  const peaks = peaksWith({ 1120: 0.9, 3: 0.8 });
  // The clip plays 6.5s..7.5s of the file.
  const bars = clipPeaks(peaks, 6.25, clip(6500, 1000), 10);
  assert.equal(bars.length, 10);
  // 7.0s is halfway through the clip: column 5.
  assert.equal(bars.indexOf(Math.max(...bars)), 5);
  assert.equal(bars[5], 0.9);
  // The loud bucket at the head of the FILE is nowhere in this clip.
  assert.ok(!bars.includes(0.8));
});

test("max-pooling keeps a one-bucket transient when zoomed out", () => {
  const peaks = peaksWith({ 800: 0.95 });
  // The whole file into 8 columns: 200 buckets a column.
  const bars = clipPeaks(peaks, 6.25, clip(0, 10000), 8);
  assert.equal(bars[4], 0.95, "an averaged transient is the one that vanishes");
  assert.equal(bars[0], 0.01);
});

test("a reversed clip draws its window backwards", () => {
  const peaks = peaksWith({ 1120: 0.9 });
  const fwd = clipPeaks(peaks, 6.25, clip(6000, 2000), 20);
  const rev = clipPeaks(peaks, 6.25, clip(6000, 2000, [{ op: "reverse" } as ClipOp]), 20);
  assert.deepEqual(rev, [...fwd].reverse());
  // 7.0s is half-way into 6.0..8.0: forward column 10, reversed column 9.
  assert.equal(fwd.indexOf(0.9), 10);
  assert.equal(rev.indexOf(0.9), 9);
});

test("a retimed clip covers duration x rate of source", () => {
  const peaks = peaksWith({ 1270: 0.9 }); // 7.94s
  // 2x from 6.0s for 1.0s of timeline plays 6.0..8.0s of source.
  const bars = clipPeaks(peaks, 6.25, clip(6000, 1000, [{ op: "speed", rate: 2 } as ClipOp]), 10);
  assert.equal(bars[9], 0.9, "the last column reaches 7.94s");
  const plain = clipPeaks(peaks, 6.25, clip(6000, 1000), 10);
  assert.ok(!plain.includes(0.9), "at 1x the same width stops at 7.0s");
});

test("past the end of the file is silence, not the last peak smeared", () => {
  const peaks = peaksWith({}, 100); // 100 buckets = 625ms of file
  const bars = clipPeaks(peaks, 6.25, clip(500, 500), 10);
  assert.ok(bars.slice(0, 2).every((b) => b > 0));
  assert.ok(bars.slice(3).every((b) => b === 0));
});

test("zoomed further in than the ingest measured draws a staircase", () => {
  const peaks = peaksWith({ 10: 0.5, 11: 0.7 });
  // 12.5ms of clip (two buckets) across 8 columns.
  const bars = clipPeaks(peaks, 6.25, clip(62.5, 12.5), 8);
  assert.deepEqual(bars, [0.5, 0.5, 0.5, 0.5, 0.7, 0.7, 0.7, 0.7]);
});

test("no peaks, no length or no bucket length draws nothing", () => {
  assert.deepEqual(clipPeaks([], 6.25, clip(0, 1000), 10), []);
  assert.deepEqual(clipPeaks([0.5], null, clip(0, 1000), 10), []);
  assert.deepEqual(clipPeaks([0.5], 6.25, clip(0, 0), 10), []);
});

test("columns follow the clip's pixel width, bounded", () => {
  assert.equal(waveColumns(0), 60);
  assert.equal(waveColumns(12), 8);
  assert.equal(waveColumns(300), 100);
  assert.equal(waveColumns(1e6), 600);
});

test("the path draws one bar per audible column and nothing for silence", () => {
  const d = wavePath([0, 0.5, 1]);
  assert.equal((d.match(/M/g) ?? []).length, 2);
  assert.ok(d.startsWith("M1.15 24V13H1.85V24Z"));
  assert.ok(d.includes("M2.15 24V2"), "full scale reaches the top margin");
});
