// The composer's outputs picker (COSTU-23 follow-up). It was a wrapping row of
// micro buttons: the selected "1" stretched across the menu (`.ws-microbtn.accent`
// is `flex: 1`), 2–8 sat disabled beside it for every paid model, and a
// paragraph under them explained why. GenComposer reaches the database and so
// cannot be imported by `node --test`; these read its source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("../components/shell/GenComposer.tsx", import.meta.url), "utf8")
  .replace(/\r\n/g, "\n");

test("the outputs picker is offered only where the model can batch", () => {
  // The negative-prompt rule: a control appears only where it can change the
  // render. A paid model cannot be batched until quotes exist (COSTU-35), so
  // the control is withheld rather than shown with seven dead options.
  assert.match(SRC, /\{canBatch && \(\s*<Ctl icon=\{<Layers/);
  assert.match(SRC, /const nOut = canBatch \? clampCount\(outputs\) : 1;/);
  assert.doesNotMatch(SRC, /disabled=\{n > 1/, "2–8 are disabled again instead of the control being withheld");
});

test("it is a row of equal cells, and picking one closes the menu", () => {
  assert.match(SRC, /className="gd-count"/);
  assert.match(SRC, /onClick=\{\(\) => \{ setOutputs\(n\); close\(\); \}\}/);
});

test("no paragraph explains the refusal", () => {
  assert.doesNotMatch(SRC, /Several outputs at once/);
});
