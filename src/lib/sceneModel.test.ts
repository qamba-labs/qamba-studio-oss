import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blockCapMs, blockLengthNote, maxBlockMs, pickReceipt, restampScene, scenePick, withScenePick,
} from "./sceneModel.ts";

const ROWS = [
  { id: "h3-pdd-local", display_name: "PDD", provider: "local", max_seconds: 15, fps: 24, frame_base: 17, frame_rem: 5 },
  { id: "ltx-25-local", display_name: "LTX", provider: "local", max_seconds: 10, fps: 24, frame_base: 8, frame_rem: 1 },
];
const blk = (idx: number, secs: number, params = {}, scene_ids = ["s1"]) =>
  ({ id: `b${idx}`, idx, scene_ids, beat_ids: ["x"], params, t_start_ms: 0, t_end_ms: secs * 1000 });
const S = { id: "s1", meta: { palette: ["#fff"], video_model: "ltx-25-local" } };

test("the pick lives on the scene, beside whatever else is there", () => {
  assert.equal(scenePick(S), "ltx-25-local");
  assert.equal(scenePick({ id: "s1", meta: {} }), null);
  assert.deepEqual(withScenePick(S, null), { palette: ["#fff"] });
  assert.deepEqual(withScenePick(S, "h3-pdd-local"), { palette: ["#fff"], video_model: "h3-pdd-local" });
});

test("a model's pass length is read, off its own frame grid", () => {
  const ltx = maxBlockMs("ltx-25-local", ROWS)!;
  assert.ok(ltx > 8000 && ltx <= 10000, String(ltx));
  const h3 = maxBlockMs("h3-pdd-local", ROWS)!;
  assert.ok(h3 > 14000 && h3 <= 15000, String(h3));
  assert.equal(maxBlockMs("something-else", ROWS), null);
  assert.match(blockLengthNote("h3-pdd-local", ROWS) ?? "", /^blocks up to 14\.\d s$/);
  assert.equal(blockCapMs({ params: { model_key: "ltx-25" } }, ROWS), ltx);
  assert.equal(blockCapMs({ params: { model_key: "minimax-h3-pdd" } }, ROWS), h3);
});

test("a pick moves the scene's own blocks and keeps the rest of their settings", () => {
  const r = restampScene(S, [blk(1, 8, { model_key: "minimax-h3-pdd", width: 864, fight: true })], "ltx-25-local", ROWS, true);
  assert.deepEqual(r, { waiting: [], patches: [{ id: "b1",
    params: { model_key: "ltx-25", model_id: "ltx-25-local", width: 864, fight: true, model_from: "scene" } }] });
});

test("a block shared with another scene, or too long for the model, waits for the next launch", () => {
  const r = restampScene(S, [
    blk(1, 12, { model_key: "ltx-25" }, ["s1", "s2"]),
    blk(2, 44, { model_key: "ltx-25" }),
    blk(3, 12, { model_key: "ltx-25" }),
    blk(4, 12, { model_key: "ltx-25" }, ["s2"]),
  ], "h3-pdd-local", ROWS, true);
  assert.deepEqual(r.patches.map((p) => p.id), ["b3"]);
  assert.deepEqual(r.waiting, [{ idx: 1, why: "shared" }, { idx: 2, why: "long" }]);
  const said = pickReceipt("PDD", r, 3, (i) => `b${i + 1}`);
  assert.match(said, /1 block moved to PDD/);
  assert.match(said, /b2 also covers another scene/);
  assert.match(said, /b3 is longer than one pass of PDD/);
});

test("going back to the episode's model drops the scene's mark", () => {
  const on = blk(1, 8, { model_key: "ltx-25", model_id: "ltx-25-local", model_from: "scene" });
  const [p] = restampScene(S, [on], "h3-pdd-local", ROWS, false).patches;
  assert.equal(p.params.model_key, "minimax-h3-pdd");
  assert.equal("model_from" in p.params, false);
  assert.deepEqual(restampScene(S, [on], "ltx-25-local", ROWS, true).patches, [], "already there: nothing is written");
});

test("a timeline clip block keeps its own recipe", () => {
  assert.deepEqual(restampScene(S, [{ ...blk(1, 5), beat_ids: [] }], "ltx-25-local", ROWS, true).patches, []);
});
