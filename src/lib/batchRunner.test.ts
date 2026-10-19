// node --test src/lib/batchRunner.test.ts
//
// The batch controller driven end to end against a fake job table and fake
// tabs: what it SENDS, what it re-sends, and what it refuses. Every assertion
// is about job rows written, canceled or not written.
import assert from "node:assert/strict";
import test from "node:test";

import {
  BatchRunner, UNSUPPORTED_NOTICE, cloneFor, cloneRefusal, memoryLocks, memoryStore,
  type JobTemplate, type NewJob, type RunnerDeps,
} from "./batchRunner.ts";
import { groupByBatch, outputContext, parseSelection, planBatch, storeKey, toggleSelection } from "./batchGen.ts";

type Row = JobTemplate & { id: string; status: string; output_asset_id: string | null; error_msg: string | null };

/** A fake `jobs` table + a fake browser (storage and locks) shared by the
 *  runners — "tabs" — built from it. */
function studio(opts: { lane?: string } = {}) {
  const rows = new Map<string, Row>();
  const inserts: NewJob[] = [];
  const cancels: string[] = [];
  const store = memoryStore();
  const locks = memoryLocks();
  let jobSeq = 0, batchSeq = 0;
  /** Inserts asked for but not answered yet (for race tests). */
  let hold: ((release: () => void) => void) | null = null;
  const insert = (j: NewJob): { id: string } => {
    if (rows.has(j.id)) {
      throw Object.assign(new Error(`duplicate key value violates unique constraint "jobs_pkey"`), { code: "23505" });
    }
    inserts.push(j);
    rows.set(j.id, { id: j.id, kind: j.kind, lane: j.lane, priority: j.priority, project_id: j.project_id ?? null,
      episode_id: j.episode_id ?? null, model_id: j.model_id ?? null, payload: j.payload,
      status: "queued", output_asset_id: null, error_msg: null });
    return { id: j.id };
  };
  const gate = <T,>(f: () => T): Promise<T> => new Promise((res, rej) => {
    const go = () => { try { res(f()); } catch (e) { rej(e); } };
    if (hold) hold(go); else go();
  });
  const deps: RunnerDeps = {
    loadJobs: async (ids) => ids.map((id) => rows.get(id)!).filter(Boolean),
    loadTemplate: async (id) => rows.get(id) ?? null,
    enqueue: (j) => gate(() => insert(j)),
    cancelJob: async (id) => { cancels.push(id); const r = rows.get(id); if (r) r.status = "canceled"; },
    store,
    claim: locks,
    newId: () => `B${++batchSeq}`,
    newJobId: () => `job-${++jobSeq}`,
  };
  /** The composer's own send: writes a local job exactly like a single Generate. */
  const composerSend = (seed: number, tag: { id: string; index: number; count: number }, id: string) =>
    deps.enqueue({
      id, kind: "image_gen", lane: opts.lane ?? "local", priority: 10, model_id: "local:sdxl/base",
      payload: { prompt: "a lighthouse", seed, batch: tag, label: `SDXL · a lighthouse · #${tag.index + 1}/${tag.count}` },
    });
  const finish = (id: string, status = "done") => {
    const r = rows.get(id)!;
    r.status = status;
    if (status === "done") r.output_asset_id = `asset-${id}`;
    if (status === "error") r.error_msg = "engine unreachable";
  };
  const tab = (account = "u1", project: string | null = "p1") => new BatchRunner(deps, account, project);
  return {
    deps, rows, inserts, cancels, store, locks, composerSend, finish, tab,
    holdInserts() {
      const q: (() => void)[] = [];
      hold = (r) => q.push(r);
      return () => { hold = null; q.splice(0).forEach((r) => r()); };
    },
  };
}

const START = (send: unknown, count = 4) => ({
  count, firstSeed: 7, prompt: "a lighthouse", modelId: "local:sdxl/base", modelName: "SDXL",
  send: send as never,
});
const idx = (j: NewJob) => (j.payload.batch as { index: number }).index;
const tick = () => new Promise((r) => setTimeout(r, 0));

test("sends two at a time and the rest as earlier ones finish, each at its own seed", async () => {
  const s = studio();
  const r = s.tab();
  await r.start(START(s.composerSend));
  await r.settle();
  assert.equal(s.inserts.length, 2);
  s.finish("job-1");
  await r.refresh(); await r.settle();
  assert.deepEqual(s.inserts.map(idx), [0, 1, 2]);
  assert.equal(new Set(s.inserts.map((j) => j.payload.seed)).size, 3);
});

test("QA race 1: Stop while an insert is in flight cancels that row when it lands", async () => {
  const s = studio();
  const r = s.tab();
  const release = s.holdInserts();
  await r.start(START(s.composerSend));
  const res = await r.cancel();              // both inserts still unanswered
  assert.deepEqual(res, { running: 0 });
  release(); await r.settle();
  assert.equal(s.inserts.length, 2, "the two inserts landed");
  assert.ok(["job-1", "job-2"].every((id) => s.cancels.includes(id)), "…and were canceled on the server");
  assert.ok(r.state.batch!.items.every((i) => i.state === "canceled"), "nothing came back as queued");
  await r.refresh();
  assert.ok(r.state.batch!.items.every((i) => i.state === "canceled"));
  assert.equal(s.inserts.length, 2, "nothing further was sent");
});

test("Stop says what it could not stop", async () => {
  const s = studio();
  const r = s.tab();
  await r.start(START(s.composerSend)); await r.settle();
  s.rows.get("job-1")!.status = "running";
  await r.refresh();
  assert.deepEqual(await r.cancel(), { running: 1 });
  assert.match(r.state.notice ?? "", /1 output is already rendering and will finish/);
  assert.deepEqual(s.cancels, ["job-2"]);
});

test("QA race 2: a response lost after the row was written — retry adopts the row, no second render", async () => {
  const s = studio();
  const r = s.tab();
  let first = true;
  const lossy = (seed: number, tag: never, id: string) =>
    s.composerSend(seed, tag, id).then((v) => { if (first) { first = false; throw new Error("network timeout"); } return v; });
  await r.start(START(lossy, 1)); await r.settle();
  assert.equal(r.state.batch!.items[0].state, "error");
  assert.equal(s.inserts.length, 1);
  await r.retry(); await r.settle();
  assert.equal(s.inserts.length, 1, "the resend hit the same job id and was refused as a duplicate");
  assert.equal(r.state.batch!.items[0].state, "queued");
  assert.equal(r.state.batch!.items[0].jobId, "job-1");
});

test("a job row that disappears ends as a retryable error, not a spinner", async () => {
  const s = studio();
  const r = s.tab();
  await r.start(START(s.composerSend, 1)); await r.settle();
  s.rows.delete("job-1");
  for (let i = 0; i < 3; i++) await r.refresh();
  const it = r.state.batch!.items[0];
  assert.equal(it.state, "error");
  assert.match(it.error ?? "", /not found/);
  await r.retry(); await r.settle();
  assert.equal(s.inserts.length, 2);
  assert.equal(s.inserts[1].id, "job-1", "re-sent under the same id: had it still existed, no duplicate");
});

test("QA race 3: two tabs restoring one batch — neither sends on load, only one can resume", async () => {
  const s = studio();
  const t0 = s.tab();
  await t0.start(START(s.composerSend)); await t0.settle();
  s.finish("job-1");
  t0.dispose(); await tick();                               // the tab that started it closes
  const before = s.inserts.length;

  const tab1 = s.tab(), tab2 = s.tab();
  tab1.dispatch(); tab2.dispatch();
  await tab1.settle(); await tab2.settle();
  assert.equal(s.inserts.length, before, "a page load sends nothing");
  assert.equal(tab1.state.batch!.paused, true);

  assert.equal(await tab1.resume(), true);
  assert.equal(await tab2.resume(), false, "the second tab is refused");
  assert.match(tab2.state.notice ?? "", /another tab/);
  await tab1.settle(); await tab2.settle();
  await tab1.refresh(); await tab1.settle();
  const sent = s.inserts.slice(before).map(idx);
  assert.equal(new Set(sent).size, sent.length, "no output sent twice");
  assert.deepEqual(sent, [2], "one slot free (job-2 still queued): output 3 only");
});

test("a tab that closes mid-insert: the next owner looks the id up instead of re-sending blindly", async () => {
  const s = studio();
  const t0 = s.tab();
  await t0.start(START(s.composerSend, 2)); await t0.settle();
  t0.dispose(); await tick();
  // Rewind storage to what a page that died mid-insert leaves: both "sending".
  const key = storeKey("u1", "p1");
  const raw = JSON.parse(s.store.get(key)!);
  raw.batch.items.forEach((it: Record<string, unknown>) => {
    it.state = "sending"; it.pendingJobId = it.jobId; it.jobId = null;
  });
  s.store.set(key, JSON.stringify(raw));
  s.rows.delete("job-2");                                   // job-2's insert never landed
  s.inserts.splice(1);

  const t1 = s.tab();
  await t1.resume(); await t1.settle();
  const items = t1.state.batch!.items;
  assert.equal(items[0].jobId, "job-1", "found and adopted");
  assert.equal(items[1].jobId, "job-2", "not found, re-sent under its own id");
  assert.equal(s.inserts.filter((j) => j.id === "job-1").length, 1, "job-1 was never inserted twice");
  assert.equal(s.inserts.filter((j) => j.id === "job-2").length, 1);
});

test("the copy gate checks the row, not just the lane", () => {
  const base: JobTemplate = { kind: "image_gen", lane: "local", priority: 10, project_id: null, episode_id: null,
    model_id: "local:sdxl/base", payload: { prompt: "p", batch: { id: "B", index: 0, count: 2 } } };
  assert.equal(cloneRefusal(base, "B"), null);
  assert.ok(cloneRefusal({ ...base, lane: "gpu" }, "B"), "a pod job");
  assert.ok(cloneRefusal({ ...base, kind: "byok_gen" }, "B"), "your own paid key, on the local lane");
  assert.ok(cloneRefusal({ ...base, payload: { ...base.payload, model_key: "gpt-image-2" } }, "B"),
    "a studio-hosted render, on the local lane");
  assert.ok(cloneRefusal({ ...base, payload: { ...base.payload, byok_model: {} } }, "B"));
  assert.ok(cloneRefusal(base, "OTHER"), "a job of another batch");
  assert.ok(cloneRefusal({ ...base, payload: { prompt: "p" } }, "B"), "an untagged job");
  assert.throws(() => cloneFor({ ...base, lane: "api" }, 1, { id: "B", index: 1, count: 2 }, "x"));
});

test("a restored batch whose template is a paid row sends nothing and says why", async () => {
  const s = studio({ lane: "gpu" });
  const t0 = s.tab();
  await t0.start(START(s.composerSend)); await t0.settle();
  s.finish("job-1"); s.finish("job-2");
  t0.dispose(); await tick();
  const t1 = s.tab();
  await t1.resume(); await t1.settle();
  await t1.refresh(); await t1.settle();
  assert.equal(s.inserts.length, 2);
  assert.match(t1.state.batch!.items[2].error ?? "", /only local renders/);
});

test("accounts and projects never share a batch; a composer with no project is its own", async () => {
  const s = studio();
  const a = s.tab("u1", "p1");
  await a.start(START(s.composerSend)); await a.settle();
  assert.equal(s.tab("u2", "p1").state.batch, null, "another account on this browser");
  assert.equal(s.tab("u1", "p2").state.batch, null, "another project");
  assert.equal(s.tab("u1", null).state.batch, null, "the project-less composer");
});

test("switching project mid-insert does not orphan the job: it is recorded under its own project", async () => {
  const s = studio();
  const r = s.tab("u1", "p1");
  const release = s.holdInserts();
  await r.start(START(s.composerSend, 1));
  r.dispose();                                              // the composer moved to another project
  release(); await r.settle(); await tick();
  const back = s.tab("u1", "p1");
  assert.equal(back.state.batch!.items[0].jobId, "job-1", "still tracked, and so still cancelable");
  assert.equal(s.locks.held.size, 0, "the lock was handed back after the insert settled");
});

test("a new batch cannot replace one that still has outputs to send", async () => {
  const s = studio();
  const r = s.tab();
  await r.start(START(s.composerSend)); await r.settle();
  assert.equal(await r.start(START(s.composerSend)), null);
  assert.match(r.state.notice ?? "", /still has outputs to send/);
  assert.equal(s.inserts.length, 2);
});

test("finished outputs group by their own meta, in batch order, with their context", () => {
  const asset = (id: string, index: number, extra: Record<string, unknown> = {}) => ({
    id, kind: "image", b2_key: `images/${id}.png`,
    meta: { prompt: "a lighthouse", seed: 100 + index, family: "sdxl", variant: "base",
      batch: { id: "B", index, count: 4 }, ...extra },
  });
  const groups = groupByBatch([
    asset("c", 2), asset("a", 0),
    { id: "solo", kind: "image", b2_key: "x.png", meta: { prompt: "other" } },
    asset("d", 3, { prompt: "a lighthouse, edited" }),
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].outputs.map((o) => o.id), ["a", "c", "d"]);
  assert.equal(groups[0].count, 4);
  const ctx = outputContext(groups[0].outputs[2]);
  assert.deepEqual([ctx.seed, ctx.model, ctx.prompt], [103, "sdxl/base", "a lighthouse, edited"]);
});

test("a comparison selection survives a reload and drops outputs that are gone", () => {
  let sel: string[] = [];
  sel = toggleSelection(sel, "a"); sel = toggleSelection(sel, "c"); sel = toggleSelection(sel, "a");
  assert.deepEqual(sel, ["c"]);
  sel = toggleSelection(sel, "d");
  const stored = JSON.stringify(sel);
  assert.deepEqual(parseSelection(stored, ["a", "c", "d"]), ["c", "d"]);
  assert.deepEqual(parseSelection(stored, ["a", "c"]), ["c"]);
  assert.deepEqual(parseSelection("{", ["a"]), []);
});

test("cloud comparison reads the registered Atlas recipe rather than reporting an unknown model", () => {
  const context = outputContext({id:"34e7c163-850b-4daa-9c05-68f13a434dcb",kind:"video",b2_key:"api/atlas/fixture.mp4",
    meta:{model_id:"atlas-seedance2-mini",api_model:"bytedance/seedance-2.0-mini/text-to-video",provider:"atlas",
      seed:379641775,prompt:"A still, wide shot",batch:{id:"21bbc482-5ce1-4416-a496-4e3d83d078f8",index:0,count:2}}});
  assert.equal(context.model,"atlas-seedance2-mini");
  assert.equal(context.endpoint,"bytedance/seedance-2.0-mini/text-to-video");
  assert.equal(context.provider,"atlas");
  assert.equal(context.seed,379641775);
  assert.equal(outputContext({id:"legacy-api",kind:"video",b2_key:"x",meta:{api_model:"vendor/model"}}).model,"vendor/model");
  assert.equal(outputContext({id:"unknown",kind:"video",b2_key:"x",meta:{model_id:123}}).model,"");
});

test("without a cross-tab lock a batch is refused and nothing is sent", async () => {
  const s = studio();
  s.deps.claim = async () => "unsupported";
  const r = s.tab();
  assert.equal(await r.start(START(s.composerSend)), null);
  assert.equal(r.state.notice, UNSUPPORTED_NOTICE);
  // a batch restored from storage cannot be resumed either
  s.store.set(storeKey("u1", "p1"), JSON.stringify({ v: 2, batch: { ...planBatch({ id: "X", count: 2,
    firstSeed: 1, prompt: "p", modelId: "m", modelName: "M" }) } }));
  const t = s.tab();
  assert.equal(await t.resume(), false);
  assert.equal(await t.retry(), false);
  await t.settle();
  assert.equal(s.inserts.length, 0);
});
