import { test } from "node:test";
import assert from "node:assert/strict";
import { groupBeatsByBlock, stageCounts } from "./storyboardStages.ts";

test("images, video and accepted takes are counted separately", () => {
  const c = stageCounts(
    [{ meta: { panel_asset_id: "p" } }, { meta: { still_asset_id: "s" } }, { meta: {} }, {}],
    [{ status: "generated", active_take_id: "t" }, { status: "generated" },
     { status: "generating" }, { status: "planned" }],
  );
  assert.deepEqual(c, { shots: 4, drawn: 2, blocks: 4, rendering: 1, rendered: 2, accepted: 1 });
});

test("a stale block with a take still counts as rendered and accepted", () => {
  const c = stageCounts([], [{ status: "stale", active_take_id: "t" }]);
  assert.equal(c.rendered, 1);
  assert.equal(c.accepted, 1);
});

test("panels group with the block that names their beat, not by position (7 shots, 6 blocks)", () => {
  const beats = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ id: `s${n}` }));
  const blocks = [
    { id: "b1", beat_ids: ["s1"] }, { id: "b2", beat_ids: ["s2", "s3"] },
    { id: "b3", beat_ids: ["s4"] }, { id: "b4", beat_ids: ["s5"] },
    { id: "b5", beat_ids: ["s6"] }, { id: "b6", beat_ids: ["s7"] },
  ];
  const g = groupBeatsByBlock(beats, blocks);
  assert.equal(g.length, 6);
  assert.deepEqual(g[1].items.map((b) => b.id), ["s2", "s3"]);
  assert.equal(g[5].block?.id, "b6");
});

test("a beat no block names stays visible as its own unplanned group", () => {
  const g = groupBeatsByBlock([{ id: "a" }, { id: "x" }, { id: "b" }],
    [{ id: "B", beat_ids: ["a", "b"] }]);
  assert.deepEqual(g.map((x) => [x.block?.id ?? null, x.items.map((i) => i.id)]),
    [["B", ["a", "b"]], [null, ["x"]]]);
});

test("QA J1: a beat inserted mid-block does not render the block twice; keys are unique", () => {
  const beats = [{ id: "a" }, { id: "new" }, { id: "b" }];
  const g = groupBeatsByBlock(beats, [{ id: "X", beat_ids: ["a", "b"] }]);
  assert.deepEqual(g.map((x) => x.key), ["b:X", "u:new"]);
  assert.deepEqual(g[0].items.map((i) => i.id), ["a", "b"]);
  assert.equal(g[1].after?.id, "a");
  assert.equal(new Set(g.map((x) => x.key)).size, g.length);
});

test("consecutive unplanned beats share one group; separate runs get separate keys", () => {
  const beats = [{ id: "u1" }, { id: "u2" }, { id: "a" }, { id: "u3" }];
  const g = groupBeatsByBlock(beats, [{ id: "X", beat_ids: ["a"] }]);
  assert.deepEqual(g.map((x) => [x.key, x.items.map((i) => i.id)]),
    [["u:u1", ["u1", "u2"]], ["b:X", ["a"]], ["u:u3", ["u3"]]]);
  assert.equal(g[0].after, null);
});
