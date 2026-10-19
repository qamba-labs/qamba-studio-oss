// node --test src/lib/batchGen.test.ts
import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_IN_FLIGHT, MAX_OUTPUTS, applyJobs, batchSeeds, cancelRemaining, clampCount,
  markSendFailed, markSent, nextToSend, planBatch, prepareRetry, retryable, summarize,
  summaryLine, tagFor,
} from "./batchGen.ts";

const plan = (count: number, seed = 42) => planBatch({
  id: "b1", count, firstSeed: seed, prompt: "a lighthouse", modelId: "m", modelName: "M", now: 0,
});

test("count is bounded", () => {
  assert.equal(clampCount(0), 1);
  assert.equal(clampCount(3.9), 3);
  assert.equal(clampCount(999), MAX_OUTPUTS);
  assert.equal(clampCount(NaN), 1);
  assert.equal(plan(50).items.length, MAX_OUTPUTS);
});

test("seeds are distinct and output 1 keeps the pinned seed", () => {
  const s = batchSeeds(42, 8);
  assert.equal(s[0], 42);
  assert.equal(new Set(s).size, 8);
  assert.deepEqual(batchSeeds(42, 8), s, "deterministic");
});

test("dispatch respects the in-flight cap", () => {
  let b = plan(5);
  const first = nextToSend(b);
  assert.equal(first.length, MAX_IN_FLIGHT);
  for (const it of first) b = markSent(b, it.index, `j${it.index}`);
  assert.equal(nextToSend(b).length, 0, "nothing more while two are queued");
  b = applyJobs(b, [{ id: "j0", status: "done", output_asset_id: "a0" }]);
  assert.deepEqual(nextToSend(b).map((i) => i.index), [2]);
});

test("per-item status and partial completion", () => {
  let b = plan(3);
  b = markSent(b, 0, "j0"); b = markSent(b, 1, "j1"); b = markSent(b, 2, "j2");
  b = applyJobs(b, [
    { id: "j0", status: "done", output_asset_id: "a0" },
    { id: "j1", status: "error", error_msg: "OOM" },
    { id: "j2", status: "running" },
  ]);
  let s = summarize(b);
  assert.equal(s.finished, false);
  assert.equal(summaryLine(s), "1 of 3 done · 1 rendering · 1 failed");
  b = applyJobs(b, [{ id: "j2", status: "done", output_asset_id: "a2" }]);
  s = summarize(b);
  assert.equal(s.finished, true);
  assert.equal(s.partial, true);
  assert.equal(b.items[1].error, "OOM");
});

test("cancel drops unsent, cancels queued, leaves running and done", () => {
  let b = plan(5);
  b = markSent(b, 0, "j0"); b = markSent(b, 1, "j1");
  b = applyJobs(b, [{ id: "j0", status: "running" }]);
  const { batch, cancelJobIds } = cancelRemaining(b);
  assert.deepEqual(cancelJobIds, ["j1"]);
  assert.deepEqual(batch.items.map((i) => i.state),
    ["running", "canceled", "canceled", "canceled", "canceled"]);
});

test("retry re-sends failed and canceled only, at the same seed, never a done one", () => {
  let b = plan(3);
  b = markSent(b, 0, "j0"); b = markSent(b, 1, "j1");
  b = markSendFailed(b, 2, "network");
  b = applyJobs(b, [
    { id: "j0", status: "done", output_asset_id: "a0" },
    { id: "j1", status: "error", error_msg: "x" },
  ]);
  assert.deepEqual(retryable(b).map((i) => i.index), [1, 2]);
  const seedBefore = b.items[1].seed;
  b = prepareRetry(b);
  assert.equal(b.items[0].state, "done");
  assert.equal(b.items[0].jobId, "j0");
  assert.equal(b.items[1].state, "unsent");
  assert.equal(b.items[1].seed, seedBefore);
  assert.deepEqual(b.items[1].previousJobIds, ["j1"]);
  assert.deepEqual(b.items[2].previousJobIds, [], "a send that never queued has no job to remember");
});

test("a late echo of a replaced job cannot overwrite the retry", () => {
  let b = plan(1);
  b = markSent(b, 0, "old");
  b = applyJobs(b, [{ id: "old", status: "error" }]);
  b = prepareRetry(b);
  b = markSent(b, 0, "new");
  b = applyJobs(b, [{ id: "old", status: "error" }, { id: "new", status: "running" }]);
  assert.equal(b.items[0].state, "running");
});

test("applyJobs returns the same object when nothing changed", () => {
  let b = plan(1);
  b = markSent(b, 0, "j0");
  assert.equal(applyJobs(b, [{ id: "j0", status: "queued" }]), b);
});

test("tag names the batch, position and size", () => {
  const b = plan(3);
  assert.deepEqual(tagFor(b, b.items[2]), { id: "b1", index: 2, count: 3 });
});

import {
  MISS_LIMIT, markSending, parseBatch, resolveSend, retrySource, serializeBatch, storeKey,
  templateJobId, unresolvedSends,
} from "./batchGen.ts";

// ── The three races QA reproduced (hive qa/evidence/batchGen.race.test.ts) ──

test("QA race 1: Stop while an insert is in flight keeps the item canceled", () => {
  let b = plan(4);
  const inflight = nextToSend(b);
  for (const it of inflight) b = markSending(b, it.index, `id-${it.index}`);
  const { batch, cancelJobIds } = cancelRemaining(b); b = batch;
  assert.deepEqual(cancelJobIds, []);          // nothing on the server yet
  b = markSent(b, inflight[0].index, "id-0");  // the insert resolves AFTER Stop
  assert.equal(b.items[0].state, "canceled", "never resurrected to queued");
  assert.equal(b.items[0].jobId, "id-0", "the row is recorded so it can be canceled");
  // …and folding the server's echo in does not un-cancel it either
  b = applyJobs(b, [{ id: "id-0", status: "queued" }], ["id-0"]);
  assert.equal(b.items[0].state, "canceled");
});

test("QA race 2: a send that failed after the row was written retries with the SAME job id", () => {
  let b = plan(1);
  b = markSending(b, 0, "id-A");
  b = markSendFailed(b, 0, "network timeout");   // the insert may have landed
  assert.equal(b.items[0].uncertain, true);
  b = prepareRetry(b);
  assert.equal(b.items[0].state, "unsent");
  assert.equal(b.items[0].pendingJobId, "id-A", "the resend re-uses the id — the database refuses a second row");
});

test("QA race 3 (pure half): a restored batch sends nothing until resumed", () => {
  let b = plan(4);
  b = markSent(b, 0, "job-A");
  const tab1 = parseBatch(serializeBatch(b))!, tab2 = parseBatch(serializeBatch(b))!;
  assert.equal(tab1.paused, true);
  assert.deepEqual(nextToSend(tab1), []);
  assert.deepEqual(nextToSend(tab2), []);
  // the other half — only ONE tab can resume — is batchRunner.test.ts
});

test("a job row that stops coming back is marked lost, retryably, after MISS_LIMIT refreshes", () => {
  let b = plan(1);
  b = markSent(b, 0, "gone");
  for (let i = 0; i < MISS_LIMIT - 1; i++) b = applyJobs(b, [], ["gone"]);
  assert.equal(b.items[0].state, "queued", "a lagging read is not yet a loss");
  b = applyJobs(b, [], ["gone"]);
  assert.equal(b.items[0].state, "error");
  assert.match(b.items[0].error ?? "", /not found/);
  b = prepareRetry(b);
  assert.equal(b.items[0].pendingJobId, "gone", "retried under the same id: if it still exists, no second row");
  // a row not ASKED for is not counted missing
  let c = markSent(plan(1), 0, "j");
  c = applyJobs(c, [], []);
  assert.equal(c.items[0].missCount, 0);
});

test("a send whose outcome is unknown after a reload is looked up, not guessed", () => {
  let b = plan(2);
  b = markSending(b, 0, "id-0"); b = markSending(b, 1, "id-1");
  const back = parseBatch(serializeBatch(b))!;
  assert.deepEqual(unresolvedSends(back), [{ index: 0, jobId: "id-0" }, { index: 1, jobId: "id-1" }]);
  let r = resolveSend(back, 0, true);
  r = resolveSend(r, 1, false);
  assert.equal(r.items[0].state, "queued");
  assert.equal(r.items[0].jobId, "id-0");
  assert.equal(r.items[1].state, "unsent");
  assert.equal(r.items[1].pendingJobId, "id-1", "resent under the same id");
});

test("storage: round-trip (restored paused), per account and project, and refusal of junk", () => {
  let b = plan(3);
  b = markSent(b, 0, "j0");
  b = applyJobs(b, [{ id: "j0", status: "done", output_asset_id: "a0" }]);
  assert.deepEqual(parseBatch(serializeBatch(b)), { ...b, paused: true });
  assert.notEqual(storeKey("u1", "p1"), storeKey("u2", "p1"));
  assert.notEqual(storeKey("u1", "p1"), storeKey("u1", "p2"));
  assert.equal(storeKey("u1", null), "qamba.batch.u1.noproject");
  assert.equal(parseBatch(null), null);
  assert.equal(parseBatch("{"), null);
  assert.equal(parseBatch(JSON.stringify({ v: 1, batch: plan(1) })), null, "an older format is not trusted");
  const bad = plan(1) as unknown as { items: { state: string }[] };
  bad.items[0].state = "flying";
  assert.equal(parseBatch(JSON.stringify({ v: 2, batch: bad })), null);
  const huge = plan(1);
  huge.items = Array.from({ length: 20 }, (_, i) => ({ ...huge.items[0], index: i }));
  assert.equal(parseBatch(JSON.stringify({ v: 2, batch: huge })), null);
});

test("done outputs are never resubmitted; a retry copies its own last job", () => {
  let b = plan(4);
  b = markSent(b, 0, "j0"); b = markSent(b, 1, "j1");
  b = applyJobs(b, [
    { id: "j0", status: "done", output_asset_id: "a0" },
    { id: "j1", status: "error", error_msg: "x" },
  ]);
  const r = { ...prepareRetry(b), paused: false };
  assert.equal(r.items[0].state, "done");
  assert.equal(r.items[0].jobId, "j0");
  assert.deepEqual(nextToSend(r, 8).map((i) => i.index), [1, 2, 3]);
  assert.equal(retrySource(r.items[1]), "j1");
  assert.equal(templateJobId(r), "j0");
  assert.equal(templateJobId(plan(3)), null);
});
