// The dialogue mode is chosen in the browser and resolved in the worker, and
// the two must agree mode for mode: the wizard sends the flags its table maps
// to, and a launch that names none (the director, the storyboard page) gets
// the worker's. A disagreement is an episode rendered on a dialogue path the
// picker never showed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DIALOGUE_MODES, DIALOGUE_MODE_DEFAULT, dialogueModeParams, normalizeDialogueMode,
} from "./dialogueMode.ts";

const PY = readFileSync("worker/dialogue_mode.py", "utf8").replace(/\r\n/g, "\n");

function pyModes(): [string, Record<string, string>][] {
  const block = PY.match(/\nMODES = \{\n([\s\S]*?)\n\}/);
  assert.ok(block, "could not find MODES in worker/dialogue_mode.py");
  return [...block[1].matchAll(/"([a-z_]+)":\s*(\{[^}]*\})/g)]
    .map((m) => [m[1], JSON.parse(m[2]) as Record<string, string>]);
}

test("every mode maps to the same block flags, in the same order, on both sides", () => {
  const py = pyModes();
  assert.equal(py.length, 4, "the parser should see four modes");
  assert.deepEqual(DIALOGUE_MODES.map((d) => d.id), py.map(([id]) => id));
  for (const [id, params] of py) {
    assert.deepEqual(dialogueModeParams(id), params, `mode ${id}`);
  }
});

test("the default is the same on both sides — locked recording + effects bed", () => {
  const m = PY.match(/\nDEFAULT = "([a-z_]+)"/);
  assert.ok(m, "could not find DEFAULT");
  assert.equal(m[1], DIALOGUE_MODE_DEFAULT);
  assert.equal(DIALOGUE_MODE_DEFAULT, "locked_fx");
  assert.deepEqual(dialogueModeParams(DIALOGUE_MODE_DEFAULT),
                   { dialogue_audio: "locked", dialogue_bed: "mmaudio" });
});

test("an unknown or missing mode reads as the default, never as a guess", () => {
  for (const v of [undefined, null, "", "LOCKED-FX", "native", 7]) {
    assert.equal(normalizeDialogueMode(v), DIALOGUE_MODE_DEFAULT, String(v));
  }
  assert.equal(normalizeDialogueMode(" Track "), "track");
});

test("the flags a mode stamps are real block flags the worker lifts", () => {
  const src = readFileSync("worker/handlers/blocks.py", "utf8").replace(/\r\n/g, "\n");
  const m = src.match(/_BLOCK_FLAGS = \(([\s\S]*?)\)/);
  assert.ok(m, "could not find _BLOCK_FLAGS");
  const flags = new Set([...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]));
  for (const d of DIALOGUE_MODES) {
    for (const k of Object.keys(d.params)) assert.ok(flags.has(k), `${d.id}: ${k}`);
  }
});

test("a mode's params are a fresh object — spreading one cannot edit the table", () => {
  const p = dialogueModeParams("locked_fx");
  p.dialogue_bed = "off";
  assert.equal(dialogueModeParams("locked_fx").dialogue_bed, "mmaudio");
});

test("the wizard session whitelists exactly these mode ids", async () => {
  const { DIALOGUE_MODE_IDS, wizardStateFrom, wizardStateTo } =
    await import("../../director/wizard_session.js");
  assert.deepEqual(DIALOGUE_MODE_IDS, DIALOGUE_MODES.map((d) => d.id));
  assert.equal(wizardStateFrom({ wizard: { dialogue_mode: "track" } }).dialogueMode, "track");
  assert.equal(wizardStateFrom({ wizard: { dialogue_mode: "bogus" } }).dialogueMode, null);
  assert.equal(wizardStateFrom({ wizard: {} }).dialogueMode, null);
  assert.equal(wizardStateTo({ dialogueMode: "locked" }).dialogue_mode, "locked");
  assert.equal(wizardStateTo({ dialogueMode: "nope" }).dialogue_mode, null);
});

test("the chosen dialogue card fills its dot", () => {
  // The cards' radios are spans, and a span is never `:checked`: the ring of
  // the chosen one stayed empty. The rule hangs on the card's own `on`.
  const picker = readFileSync("src/components/ui/DialogueModePicker.tsx", "utf8").replace(/\r\n/g, "\n");
  assert.match(picker, /className=\{"wz-card" \+ \(sel \? " on" : ""\)/);
  assert.match(picker, /\}\}>\n\s*<span className="wz-radio" \/>/, "the dot is the card's direct child");
  const css = readFileSync("src/styles/workspace.css", "utf8");
  const rule = css.match(/\.wz-card\.on > span\.wz-radio \{([^}]*)\}/);
  assert.ok(rule, "the chosen card has no dot of its own");
  assert.match(rule[1], /background: radial-gradient\(circle, var\(--acc-t\) 0 3px/);
});
