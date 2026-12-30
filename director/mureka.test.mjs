/**
 * A Mureka song asked of the Director is a hosted `api_generate` job named by
 * its catalogue id, not a pod `music_gen` (twin of
 * worker/tests/test_director_mureka.py).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { configureTools, runTool } from "./tools.js";

const CTX = { projectId: "proj1", episodeId: "ep1", settings: {} };

async function run(input) {
  const writes = [];
  const db = {
    async get() { return []; },
    async ins(table, row) { writes.push([table, row]); return { ...row, id: "job-1" }; },
    async upd() { return []; },
    async updRows() { return []; },
    async del() { return []; },
  };
  configureTools({ db, lore: {} });
  const out = await runTool("generate_music", input, CTX);
  return { job: writes.find(([t]) => t === "jobs")[1], out };
}

test("lyrics make a sung song on the hosted lane", async () => {
  const { job } = await run({ prompt: "synth pop", lyrics: "[Verse]\nhello", model_key: "mureka-v9.6",
                              vocal_gender: "female", duration_ms: 150000, bpm: 100 });
  assert.deepEqual([job.kind, job.lane, job.model_id], ["api_generate", "api", "atlas-mureka-9.6"]);
  assert.equal(job.payload.instrumental, false);
  assert.match(job.payload.lyrics, /^\[Verse\]/);
  assert.equal(job.payload.vocal_gender, "female");
  assert.equal(job.payload.duration_ms, 150000);
  assert.ok(!("model_key" in job.payload) && !("bpm" in job.payload));
});

test("no lyrics is an instrumental, with no length asked for", async () => {
  const { job } = await run({ prompt: "strings", model_key: "mureka-v9.6",
                              duration_ms: 150000, vocal_gender: "male" });
  assert.equal(job.payload.instrumental, true);
  assert.ok(!("duration_ms" in job.payload) && !("lyrics" in job.payload) && !("vocal_gender" in job.payload));
});

test("instrumental:false with no lyrics asks Mureka for the words", async () => {
  const { job } = await run({ prompt: "folk", model_key: "mureka-v9.6", instrumental: false });
  assert.equal(job.payload.instrumental, false);
  assert.ok(!("lyrics" in job.payload));
});

test("the studio's own models still queue the pod's music job", async () => {
  const { job } = await run({ prompt: "strings", instrumental: true });
  assert.deepEqual([job.kind, job.lane, job.model_id], ["music_gen", "gpu", "minimax-music3-local"]);
});
