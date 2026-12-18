import { test } from "node:test";
import assert from "node:assert/strict";
import {
  manualHits, planManualAdoptions, refreshSummary,
  type KnownAsset, type LinkedTake, type PlanBlock,
} from "./manualMedia.ts";

const block = (over: Partial<PlanBlock> = {}): PlanBlock => ({
  id: "blk",
  idx: 7,
  active_take_id: null,
  t_start_ms: 0,
  t_end_ms: 14800,
  ...over,
});

test("a manual file is addressed the way the CLI prompt prints it", () => {
  assert.deepEqual(manualHits([
    "images/a.png",
    "manual/b8-take-1.mp4",
    "manual/b8-take-1.mp4",
    "manual/b0-take-1.mp4",
    "manual/b2-take-0.mp4",
    "manual/notes.txt",
    "manual/b2-take-3.mp4",
  ]), [
    { blockIdx: 1, take: 3, key: "manual/b2-take-3.mp4" },
    { blockIdx: 7, take: 1, key: "manual/b8-take-1.mp4" },
  ]);
});

test("a landed file with no row becomes the block's take", () => {
  const plan = planManualAdoptions(
    [block()],
    [{ blockIdx: 7, take: 1, key: "manual/b8-take-1.mp4" }],
    [],
    [],
  );
  assert.deepEqual(plan.steps, [
    { kind: "register", blockId: "blk", key: "manual/b8-take-1.mp4", durationMs: 14800 },
    { kind: "take", blockId: "blk", assetId: "", key: "manual/b8-take-1.mp4", activate: true },
  ]);
  assert.equal(plan.unmatched, 0);
  assert.equal(plan.already, 0);
});

test("the highest take plays, and a take the block already has stays", () => {
  const plan = planManualAdoptions(
    [block({ active_take_id: "kept" })],
    [
      { blockIdx: 7, take: 1, key: "manual/b8-take-1.mp4" },
      { blockIdx: 7, take: 2, key: "manual/b8-take-2.mp4" },
    ],
    [{ id: "asset-1", key: "manual/b8-take-1.mp4", duration_ms: 1000 }],
    [{ id: "kept", blockId: "blk", key: "manual/b8-take-1.mp4" }],
  );
  assert.deepEqual(plan.steps, [
    { kind: "register", blockId: "blk", key: "manual/b8-take-2.mp4", durationMs: 14800 },
    { kind: "take", blockId: "blk", assetId: "", key: "manual/b8-take-2.mp4", activate: false },
  ]);
  assert.equal(plan.already, 1);
});

test("a file that is already the asset, but not the take, is linked and plays", () => {
  const assets: KnownAsset[] = [
    { id: "asset-1", key: "manual/b8-take-1.mp4", duration_ms: null },
  ];
  const plan = planManualAdoptions(
    [block()],
    [{ blockIdx: 7, take: 1, key: "manual/b8-take-1.mp4" }],
    assets,
    [],
  );
  assert.deepEqual(plan.steps, [
    { kind: "duration", assetId: "asset-1", durationMs: 14800 },
    { kind: "take", blockId: "blk", assetId: "asset-1", key: "manual/b8-take-1.mp4", activate: true },
  ]);
});

test("a take that exists and is not active becomes the one that plays", () => {
  const linked: LinkedTake[] = [{ id: "t1", blockId: "blk", key: "manual/b8-take-1.mp4" }];
  const plan = planManualAdoptions(
    [block()],
    [{ blockIdx: 7, take: 1, key: "manual/b8-take-1.mp4" }],
    [{ id: "asset-1", key: "manual/b8-take-1.mp4", duration_ms: 14800 }],
    linked,
  );
  assert.deepEqual(plan.steps, [{ kind: "activate", blockId: "blk", takeId: "t1" }]);
});

test("a file already playing is left alone, and a stranger name matches nothing", () => {
  const plan = planManualAdoptions(
    [block({ active_take_id: "t1" })],
    [
      { blockIdx: 7, take: 1, key: "manual/b8-take-1.mp4" },
      { blockIdx: 9, take: 1, key: "manual/b10-take-1.mp4" },
    ],
    [{ id: "asset-1", key: "manual/b8-take-1.mp4", duration_ms: 14800 }],
    [{ id: "t1", blockId: "blk", key: "manual/b8-take-1.mp4" }],
  );
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.already, 1);
  assert.equal(plan.unmatched, 1);
});

test("the button says what the scan found", () => {
  assert.equal(refreshSummary({ scanned: false, pickedUp: 0, unmatched: 0, already: 0 }).label, "Can't read");
  assert.equal(refreshSummary({ scanned: true, pickedUp: 1, unmatched: 0, already: 0 }).label, "1 ready");
  assert.equal(refreshSummary({ scanned: true, pickedUp: 2, unmatched: 0, already: 0 }).label, "2 ready");
  assert.equal(refreshSummary({ scanned: true, pickedUp: 0, unmatched: 0, already: 1 }).label, "On block");
  assert.equal(refreshSummary({ scanned: true, pickedUp: 0, unmatched: 1, already: 0 }).label, "No match");
  assert.equal(refreshSummary({ scanned: true, pickedUp: 0, unmatched: 0, already: 0 }).label, "None yet");
});
