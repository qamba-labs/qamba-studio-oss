// The split pass's tail factor exists twice: the worker applies it to every
// adapter no pick gave a tail strength of its own, and the picker shows it as
// where each tail slider starts. If the two drift, the slider starts somewhere
// the render would not have been — a control describing a different render.
// The picker lives in a .tsx that `node --test` cannot import, so both sides
// are read as source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the picker's tail factor is the worker's recipe", () => {
  const picker = read("../components/ui/ImageModelPicker.tsx");
  const ui = Number(/export const SPLIT_TAIL_SCALE = ([\d.]+);/.exec(picker)?.[1]);
  const resolve = read("../../worker/resolve.py");
  const block = /SPLIT_PASS_DEFAULTS = \{([\s\S]*?)\n\}/.exec(resolve)?.[1] ?? "";
  const worker = Number(/"lora_scale":\s*([\d.]+)/.exec(block)?.[1]);
  assert.ok(ui > 0 && worker > 0, `${ui} / ${worker}`);
  assert.equal(ui, worker);
  // …and no model overrides it, or "auto" would mean a different number there
  const map = JSON.parse(read("../../infra/model_map.full.json")) as
    { full: { models: Record<string, { split_pass?: { lora_scale?: number } }> } };
  for (const [k, m] of Object.entries(map.full.models)) {
    if (m.split_pass?.lora_scale !== undefined) assert.equal(m.split_pass.lora_scale, ui, k);
  }
});

test("the composer only sends split_pass where the model declares it, and never with refine", () => {
  const c = read("../components/shell/GenComposer.tsx");
  assert.match(c, /const splitOn = splitOk && split && !\(refineOk && refine\);/);
  assert.match(c, /\.\.\.\(splitOn \? \{ split_pass: true \} : \{\}\)/);
  // the tail sliders appear only when the render will actually split
  assert.match(c, /tail=\{splitOn && !local\}/);
});
