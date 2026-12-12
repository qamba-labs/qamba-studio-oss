// The naming half of the ComfyUI round trip.
//
import assert from "node:assert/strict";
import test from "node:test";

import { comfyImportName, comfySourceUrl, saveGap } from "./comfyImport.ts";

test("an imported name drops our staging prefix, not the workflow's own name", () => {
  assert.equal(comfyImportName("Qamba - minimax_h3_flf.json"), "minimax_h3_flf");
  // A graph the user made in ComfyUI keeps its name exactly.
  assert.equal(comfyImportName("My own graph.json"), "My own graph");
  // …including one that merely mentions us.
  assert.equal(comfyImportName("Qamba experiments.json"), "Qamba experiments");
  assert.equal(comfyImportName(".json"), "Untitled workflow");
});

test("the source url is the key a second save updates through", () => {
  assert.equal(comfySourceUrl("Qamba - a.json"), "comfyui:Qamba - a.json");
  // Two different files never collide, which is what stops one import
  // overwriting another's row.
  assert.notEqual(comfySourceUrl("a.json"), comfySourceUrl("b.json"));
});

// The two slot maps below are the ones a real save produced (2026-11-24): a
// built-in template, and a Civitai graph built on subgraphs and "Anything
// Everywhere", which converts with no prompt and no save node tagged.
test("a saved graph the composer cannot render says why", () => {
  const template = {
    prompt: { node: "6", input: "prompt", class_type: "MiniMaxH3ImageToVideo" },
    output: [{ node: "15", class_type: "SaveVideo" }],
    seed: { node: "10", input: "noise_seed", class_type: "RandomNoise" },
  };
  assert.equal(saveGap(template), null);

  const civitai = { seed: { node: "1", class_type: "SeedNode" }, model: [{ node: "2" }] };
  assert.match(saveGap(civitai) ?? "", /prompt/);

  // A prompt with nothing to save is a render that writes no file.
  assert.match(saveGap({ ...template, output: [] }) ?? "", /save node/);
  assert.match(saveGap({ prompt: template.prompt }) ?? "", /save node/);

  // No slot map at all is the prompt case, never "fine".
  assert.match(saveGap(null) ?? "", /prompt/);
  assert.match(saveGap(undefined) ?? "", /prompt/);
});
