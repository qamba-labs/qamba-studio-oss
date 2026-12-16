import { test } from "node:test";
import assert from "node:assert/strict";
import { formatBlockRefs, pilotBlocks, type PilotBlock } from "./renderScope.ts";

const b = (id: string, idx: number, scenes: string[], chain: string | null = null): PilotBlock =>
  ({ id, idx, scene_ids: scenes, chain_from_block_id: chain });

const ROWS = [
  b("b0", 0, ["s1"]),
  b("b1", 1, ["s1", "s2"], "b0"),
  b("b2", 2, ["s2"], "b1"),
  b("b3", 3, ["s3"]),
];

test("a scene queues every block that touches it, including one shared with the next", () => {
  const { queued, opensCold } = pilotBlocks(ROWS, new Set(["s1"]));
  assert.deepEqual(queued.map((r) => r.id), ["b0", "b1"]);
  assert.deepEqual(opensCold, []);
});

test("a block that continues from outside the selection is named", () => {
  const { queued, opensCold } = pilotBlocks(ROWS, new Set(["s2"]));
  assert.deepEqual(queued.map((r) => r.id), ["b1", "b2"]);
  assert.deepEqual(opensCold, [1]);
});

test("nothing checked queues nothing", () => {
  const { queued, opensCold } = pilotBlocks(ROWS, new Set());
  assert.deepEqual(queued, []);
  assert.deepEqual(opensCold, []);
});

test("block refs read the way the storyboard numbers them", () => {
  assert.equal(formatBlockRefs([]), "");
  assert.equal(formatBlockRefs([0]), "b1");
  assert.equal(formatBlockRefs([2, 5]), "b3 and b6");
  assert.equal(formatBlockRefs([0, 1, 4]), "b1, b2 and b5");
});
