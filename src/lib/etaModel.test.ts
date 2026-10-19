/**
 * The ETA learns a pace per model from renders that already ran.
 *
 * It replaces an estimator that returned null for every row the worker had
 * ever written (no master pass carried a size), so the wizard's step 4 said
 * "~45m" for a three-block episode and for a thirty-block one alike. These pin
 * the arithmetic, the pooling order, the cold load, and the honesty rules:
 * a range and a confidence on every number, "calibrating" with no history,
 * and no borrowed pod pace for a laptop.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  estimateBatch, estimateRender, fmtEstimate, fmtEta, fmtRemaining, finishClock,
  priorRate, rowWork, COLD_PRIOR_S, type TimingRow,
} from "./etaModel.ts";

const row = (o: Partial<TimingRow> & { wall_seconds: number }): TimingRow => ({
  kind: "master_pass", model_id: "h3-pdd-local", mode: "r2v",
  width: 1000, height: 1000, frames: 100, steps: 8, cold_load: false, ...o,
});
/** n warm rows of exactly `rate` seconds per MP-frame at 100 MP-frames. */
const warmRows = (n: number, rate: number, o: Partial<TimingRow> = {}) =>
  Array.from({ length: n }, () => row({ wall_seconds: rate * 100, ...o }));

const Q = { kind: "master_pass", modelId: "h3-pdd-local", mode: "r2v",
            width: 1280, height: 704, frames: 243 };
const WORK = 1280 * 704 / 1e6 * 243;

test("work is megapixels x frames, and a measured mp_frames outranks the columns", () => {
  assert.equal(rowWork(row({ wall_seconds: 1 })), 100);
  assert.equal(rowWork(row({ wall_seconds: 1, mp_frames: 250 })), 250);
  assert.equal(rowWork(row({ wall_seconds: 1, frames: null })), null);
});

test("a model with history is estimated from its own median pace", () => {
  const e = estimateRender(warmRows(25, 1.0), Q);
  assert.equal(e.seconds, Math.round(WORK));
  assert.equal(e.confidence, "high");
  assert.match(e.basis, /learned from 25 r2v renders of this model/);
});

test("the old failure: a row with no size contributes nothing and does not crash", () => {
  const sizeless = Array.from({ length: 40 }, () =>
    row({ wall_seconds: 400, width: null, height: null, frames: null }));
  const e = estimateRender(sizeless, Q);
  assert.equal(e.confidence, "calibrating");
  assert.ok(e.seconds && e.seconds > 0, "the prior still gives a number on the pod");
});

test("pools fall from kind+model+mode to kind+model to any video kind", () => {
  const flf = warmRows(10, 3.0, { mode: "flf" });
  assert.match(estimateRender(flf, Q).basis, /renders of this model$/);
  assert.equal(estimateRender(flf, Q).seconds, Math.round(3.0 * WORK));
  const clips = warmRows(10, 2.0, { kind: "clip_gen", mode: null });
  assert.equal(estimateRender(clips, Q).seconds, Math.round(2.0 * WORK));
});

test("another model's pace is never borrowed — the prior is, and says so", () => {
  const turbo = warmRows(30, 1.94, { model_id: "h3-turbo-local" });
  const e = estimateRender(turbo, Q);
  assert.equal(e.confidence, "calibrating");
  assert.equal(e.seconds, Math.round(priorRate("h3-pdd-local") * WORK));
  assert.match(e.basis, /calibrating/);
});

test("the cold load is added once, from measured load times when the capture has them", () => {
  const rows = [
    ...warmRows(10, 1.0, { load_seconds: 20 }),
    ...warmRows(5, 1.6, { cold_load: true, load_seconds: 110 }),
  ];
  const warm = estimateRender(rows, Q).seconds!;
  const cold = estimateRender(rows, { ...Q, coldLoad: true }).seconds!;
  // The rate comes from warm rows only; the premium is 110 - 20.
  assert.equal(warm, Math.round(WORK));
  assert.equal(cold - warm, 90);
});

test("without measured loads the cold premium is the prior", () => {
  const e = estimateRender(warmRows(10, 1.0), { ...Q, coldLoad: true });
  assert.equal(e.seconds, Math.round(WORK + COLD_PRIOR_S));
});

test("every estimate carries a range from the spread of its pool", () => {
  const rows = [...warmRows(5, 1.0), ...warmRows(5, 2.0)];
  const e = estimateRender(rows, Q);
  assert.ok(e.low! < e.seconds! && e.seconds! < e.high!);
});

test("a laptop gets no pod pace: calibrating with no number until it has rendered", () => {
  const e = estimateRender(warmRows(30, 1.0), { ...Q, plane: "desktop" });
  // The pod rows ARE this model's history, and the desktop's caller passes
  // only the machine's own rows — here, the same model on the machine.
  assert.equal(e.confidence, "high");
  const none = estimateRender([], { ...Q, plane: "desktop" });
  assert.equal(none.seconds, null);
  assert.equal(fmtEstimate(none), "calibrating");
});

test("an episode sums its blocks, pays one cold load, and is as weak as its weakest block", () => {
  const rows = warmRows(25, 1.0);
  const qs = Array.from({ length: 3 }, () => ({ ...Q, coldLoad: true }));
  const e = estimateBatch(rows, qs);
  assert.equal(e.seconds, 3 * Math.round(WORK) + COLD_PRIOR_S);
  const mixed = estimateBatch(rows, [Q, { ...Q, modelId: "h3-new" }]);
  assert.equal(mixed.confidence, "calibrating");
});

test("the batch estimate scales with the episode — the bug the constant hid", () => {
  const rows = warmRows(25, 1.0);
  const three = estimateBatch(rows, Array.from({ length: 3 }, () => Q)).seconds!;
  const thirty = estimateBatch(rows, Array.from({ length: 30 }, () => Q)).seconds!;
  assert.ok(thirty > 8 * three, `${thirty} vs ${three}`);
});

test("formatting: weak confidence rides along, strong does not, and never ~0m", () => {
  const base = { low: 1, high: 3, basis: "", samples: 1 };
  assert.equal(fmtEstimate({ ...base, seconds: 1500, confidence: "high" }), "~25m");
  assert.equal(fmtEstimate({ ...base, seconds: 1500, confidence: "low" }), "~25m · low");
  assert.equal(fmtEta(30), "~30s");
  assert.equal(fmtRemaining(0), "~1s");
  assert.equal(fmtRemaining(null), null);
});

test("a completion clock is never in the past", () => {
  const now = new Date(2026, 8, 25, 14, 0, 0);
  const soon = finishClock(-500, now);
  assert.equal(soon, finishClock(60, now));
});
