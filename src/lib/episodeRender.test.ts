import { test } from "node:test";
import assert from "node:assert/strict";
import { blockRenderRows, renderSummary, summaryLine } from "./episodeRender.ts";
import type { GenerationBlock, Job } from "./db/types";

const blk = (id: string, idx: number, status: string, take: string | null = null) =>
  ({ id, idx, status, active_take_id: take }) as unknown as GenerationBlock;
const job = (block_id: string, status: string, extra: Partial<Job> = {}) =>
  ({ id: `j-${block_id}-${status}`, kind: "master_pass", status, progress: 0, cancel_requested: false,
     error_msg: null, created_at: "2026-12-16T20:00:00Z", payload: { block_id }, ...extra }) as unknown as Job;

test("the job decides while there is one, in block order", () => {
  const rows = blockRenderRows(
    [blk("b", 1, "queued"), blk("a", 0, "generating")],
    [job("a", "running", { progress: 0.263 }), job("b", "queued")]);
  assert.deepEqual(rows.map((r) => [r.block.id, r.state, r.pct, r.cancellable]),
    [["a", "running", 26, true], ["b", "queued", 0, true]]);
});

test("a canceled master pass leaves the block reading queued; the row says canceled", () => {
  const [r] = blockRenderRows([blk("a", 0, "queued")], [job("a", "canceled")]);
  assert.equal(r.state, "canceled");
  assert.equal(r.cancellable, false);
});

test("failed carries the error; a failed retake over a take reads done with the error", () => {
  const [f] = blockRenderRows([blk("a", 0, "failed")], [job("a", "error", { error_msg: "OOM" })]);
  assert.equal(f.state, "failed"); assert.equal(f.error, "OOM");
  const [d] = blockRenderRows([blk("a", 0, "generated", "t1")], [job("a", "error", { error_msg: "OOM" })]);
  assert.equal(d.state, "done"); assert.equal(d.error, "OOM");
});

test("the newest job for a block wins", () => {
  const old = job("a", "error", { created_at: "2026-12-16T19:00:00Z", id: "old" });
  const nu = job("a", "running", { created_at: "2026-12-16T21:00:00Z", id: "new" });
  assert.equal(blockRenderRows([blk("a", 0, "failed")], [nu, old])[0].job?.id, "new");
});

test("no job: the block status fills in, stale-with-take is done", () => {
  const rows = blockRenderRows([blk("a", 0, "planned"), blk("b", 1, "stale", "t")], []);
  assert.deepEqual(rows.map((r) => r.state), ["planned", "done"]);
});

test("a cancel already asked for is not offered again", () => {
  const [r] = blockRenderRows([blk("a", 0, "generating")], [job("a", "running", { cancel_requested: true })]);
  assert.equal(r.cancellable, false);
});

test("summary", () => {
  const s = renderSummary(blockRenderRows(
    [blk("a", 0, "generated", "t"), blk("b", 1, "generating"), blk("c", 2, "queued"), blk("d", 3, "failed")],
    [job("b", "running"), job("c", "queued"), job("d", "error")]));
  assert.deepEqual(s, { total: 4, done: 1, running: 1, queued: 1, failed: 1, active: true });
  assert.equal(summaryLine(s), "1 of 4 done · 1 rendering · 1 waiting · 1 failed");
});

test("groupRowsByScene: a block goes under the scene its first beat is in, runs stay together", async () => {
  const { groupRowsByScene } = await import("./episodeRender.ts");
  const row = (idx: number, beat_ids: string[]) =>
    ({ block: { id: `b${idx}`, idx, beat_ids }, state: "done" } as never);
  const scenes = [{ id: "s1", idx: 0, slug: "TORII" }, { id: "s2", idx: 1, slug: "SHRINE" }];
  const beatScene = new Map([["x1", "s1"], ["x2", "s1"], ["y1", "s2"], ["y2", "s2"]]);
  const g = groupRowsByScene(
    [row(0, ["x1"]), row(1, ["x2", "y1"]), row(2, ["y2"]), row(3, ["gone"])], beatScene, scenes);
  assert.deepEqual(g.map((x) => [x.scene?.id ?? null, x.rows.map((r) => (r.block as { idx: number }).idx)]),
    [["s1", [0, 1]], ["s2", [2]], [null, [3]]]);
});
