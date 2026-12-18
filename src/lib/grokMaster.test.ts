import { test } from "node:test";
import assert from "node:assert/strict";
import {
  grokBlockPrompt, grokBlockRefs, grokBlockSeconds, isGrokEpisodeModel, isGrokVideoModel,
} from "./grokMaster.ts";

test("a Grok episode model is the two Imagine video ids", () => {
  assert.equal(isGrokVideoModel("grok-imagine-video-1.5"), true);
  assert.equal(isGrokVideoModel("grok-imagine-video-1.5-lite"), true);
  assert.equal(isGrokVideoModel("grok-cli-video"), false);
  assert.equal(isGrokEpisodeModel("grok-cli-video"), true);
  assert.equal(isGrokEpisodeModel("grok-imagine-video-1.5"), true);
  assert.equal(isGrokVideoModel("h3-pdd-local"), false);
  assert.equal(isGrokVideoModel(null), false);
});

test("the prompt is the shots, and an empty block stays empty", () => {
  assert.equal(grokBlockPrompt([
    { camera: "wide", action: "she crosses the room", dialogue: [{ line: "Wait." }] },
    { camera: "close", action: "he turns" },
  ]), "wide. she crosses the room. Wait.\n\nclose. he turns");
  assert.equal(grokBlockPrompt([{ camera: "  ", action: "", dialogue: [] }]), "");
});

test("references are pictures, capped, and Lite takes none", () => {
  const plan = [
    { purpose: "character", asset_id: "face" },
    { purpose: "voice", asset_id: "clip" },
    { purpose: "environment", asset_id: "room" },
    { purpose: "look", asset_id: "face" },
  ];
  assert.deepEqual(grokBlockRefs(plan, "grok-imagine-video-1.5"), ["face", "room"]);
  assert.deepEqual(grokBlockRefs(plan, "grok-imagine-video-1.5-lite"), []);
  assert.deepEqual(grokBlockRefs(plan, "grok-cli-video"), ["face", "room"]);
  assert.deepEqual(grokBlockRefs(null, "grok-imagine-video-1.5"), []);
});

test("a block's length is clamped to the clip the API will make", () => {
  assert.equal(grokBlockSeconds(0, 8200), 8);
  assert.equal(grokBlockSeconds(0, 20000), 15);
  assert.equal(grokBlockSeconds(0, 400), 1);
  assert.equal(grokBlockSeconds(null, null), 8);
});
