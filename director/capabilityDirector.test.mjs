/**
 * The Director's tools ask the video capability contract (COSTU-20) before
 * anything is queued: a re-render that switches a block to a model with a
 * shorter block ceiling is refused with the re-plan it needs, a shot added to
 * an LTX 2.5 episode is sized and gridded for LTX, and a standalone clip past
 * its model's single pass is refused rather than clamped.
 *
 * Twin cases: worker/tests/test_video_capabilities.py (Python Director).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { configureTools, runTool, resetToolCaches } from "./tools.js";
import { VIDEO_CAPABILITY_VERSION } from "./video_capabilities.js";

const CATALOG = [
  { id: "h3-local", kind: "video", provider: "local", enabled: true, display_name: "MiniMax H3",
    modes: ["i2v", "t2v", "flf", "r2v"], max_seconds: 15, fps: 24, frame_base: 17, frame_rem: 5 },
  { id: "ltx-25-local", kind: "video", provider: "local", enabled: true, display_name: "LTX 2.5",
    modes: ["t2v", "r2v"], max_seconds: 10, fps: 24, frame_base: 8, frame_rem: 1 },
];
const CTX = { projectId: "proj1", episodeId: "ep1", settings: {} };

function stub(blocks) {
  resetToolCaches();
  const writes = [];
  const db = {
    async get(q) {
      if (q.startsWith("model_catalog_visible?")) return CATALOG;
      if (q.startsWith("episodes?")) return [{ id: "ep1" }];
      if (q.startsWith("storyboards?")) return [{ id: "sb1" }];
      if (q.startsWith("projects?")) return [{ settings: {} }];
      if (q.startsWith("generation_blocks?")) {
        const idx = q.match(/[?&]idx=eq\.(\d+)/);
        const id = q.match(/[?&]id=eq\.([^&]+)/);
        return blocks.filter((b) => (!idx || b.idx === Number(idx[1])) && (!id || b.id === id[1]));
      }
      return [];
    },
    async ins(table, row) { writes.push([table, row]); return { ...row, id: `${table}-${writes.length}` }; },
    async upd() { return []; },
    async updRows() { return []; },
    async del() { return []; },
  };
  configureTools({ db, lore: {} });
  return { writes, jobs: () => writes.filter(([t]) => t === "jobs").map(([, r]) => r) };
}

const block = (over) => ({ id: "blk-1", storyboard_id: "sb1", idx: 0, t_start_ms: 0, t_end_ms: 14292,
  status: "generated", params: { model_key: "minimax-h3" }, scene_ids: [], beat_ids: [],
  chain_from_block_id: null, active_take_id: "take-1", ...over });

test("re-rendering a 14.3 s H3 block on LTX 2.5 is refused before any job is queued", async () => {
  const db = stub([block()]);
  const out = await runTool("rerender_block", { block: "b1", model_key: "ltx-25" }, CTX);
  assert.ok(out.error, "refused");
  assert.equal(out.needs_replan, true);
  assert.equal(out.max_ms, 9125);
  assert.equal(out.block_ms, 14292);
  assert.equal(db.jobs().length, 0, "nothing queued, so nothing quoted or held");
});

test("a block that fits the new model's ceiling still re-renders on it", async () => {
  const db = stub([block({ t_end_ms: 9000 })]);
  const out = await runTool("rerender_block", { block: "b1", model_key: "ltx-25" }, CTX);
  assert.ok(!out.error, out.error);
  assert.equal(db.jobs().length, 1);
  assert.equal(db.jobs()[0].payload.model_key, "ltx-25");
});

test("re-rendering on the block's own model is untouched by the guard", async () => {
  const db = stub([block()]);
  const out = await runTool("rerender_block", { block: "b1" }, CTX);
  assert.ok(!out.error, out.error);
  assert.equal(db.jobs().length, 1);
});

test("rerender_stale refuses the whole fan-out when any block no longer fits", async () => {
  const db = stub([block({ status: "stale" }), block({ id: "blk-2", idx: 1, t_start_ms: 14292,
    t_end_ms: 20000, status: "stale" })]);
  const out = await runTool("rerender_stale", { model_key: "ltx-25", confirm: true }, CTX);
  assert.ok(out.error);
  assert.equal(out.needs_replan, true);
  assert.equal(out.blocks.length, 1);
  assert.equal(db.jobs().length, 0, "no block of a refused fan-out is queued");
});

test("a shot added to an LTX 2.5 episode is sized and gridded for LTX", async () => {
  const db = stub([block({ t_end_ms: 8000, params: { model_key: "ltx-25" } })]);
  const out = await runTool("add_block", { action: "she runs", duration_ms: 14000, render: false }, CTX);
  assert.ok(!out.error, out.error);
  const row = db.writes.find(([t]) => t === "generation_blocks")[1];
  assert.equal(row.t_end_ms - row.t_start_ms, 9125, "capped at LTX's block ceiling, not H3's");
  assert.equal(row.frames, 241);
  assert.equal((row.frames - 1) % 8, 0, "on the 8n+1 grid");
  assert.equal(row.params.model_key, "ltx-25");
});

test("an H3 episode's added shot keeps the 14.292 s ceiling and the 17n+5 grid", async () => {
  const db = stub([block({ t_end_ms: 8000 })]);
  await runTool("add_block", { action: "she runs", duration_ms: 20000, render: false }, CTX);
  const row = db.writes.find(([t]) => t === "generation_blocks")[1];
  assert.equal(row.t_end_ms - row.t_start_ms, 14292);
  assert.equal((row.frames - 5) % 17, 0);
});

test("a standalone H3 clip one frame past its 362-frame pass is refused, not clamped", async () => {
  const db = stub([]);
  const over = await runTool("generate_clip", { prompt: "rain", model_key: "minimax-h3", duration_ms: 15084 }, CTX);
  assert.ok(over.error);
  assert.equal(over.needs_replan, true);
  assert.equal(over.max_ms, 15083);
  const ok = await runTool("generate_clip", { prompt: "rain", model_key: "minimax-h3", duration_ms: 15083 }, CTX);
  assert.ok(!ok.error, ok.error);
  assert.equal(db.jobs()[0].payload.capability_version, VIDEO_CAPABILITY_VERSION);
});

test("a prompt that names an unattached <Video_1> is refused, not sent as words", async () => {
  const db = stub([]);
  const out = await runTool("generate_clip", { prompt: "Continue from <Video_1> as she turns.",
    model_key: "minimax-h3", duration_ms: 5000 }, CTX);
  assert.match(out.error, /<Video_1>.*not attached/);
  assert.equal(db.jobs().length, 0);
});
