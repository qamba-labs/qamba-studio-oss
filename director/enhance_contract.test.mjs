// The rewrite contract (A11): the shared fixture, which worker/tests/
// test_enhance_contract.py runs through the Python twin with the same
// expectations, plus the JS-only halves (the contract block in the system
// prompt, the music repair, and the wiring of the route and the browser).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as C from "./enhance_contract.js";
import { dialogueMs } from "./speech_time.js";
import { dialogueMs as toolsDialogueMs } from "./tools.js";
import { enforceMusicRequest, enhanceSystem, guideFor } from "./prompt_guides.js";

const FIX = JSON.parse(readFileSync(new URL("./__fixtures__/enhance_contract.json", import.meta.url), "utf8"));
const optsOf = (o) => ({ mode: o.mode, alignment: o.alignment, writing: o.writing, durationMs: o.duration_ms });
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\r\n/g, "\n");

for (const c of FIX.cases) {
  test(`fixture: ${c.name}`, () => {
    const repaired = C.repairH3Rewrite(c.input, c.output, optsOf(c.opts));
    assert.equal(repaired, c.repaired ?? c.output);
    assert.deepEqual(C.checkH3Rewrite(c.input, repaired, optsOf(c.opts)), c.problems);
  });
}

test("fixture: the lines a prompt carries, and whether it asks for silence", () => {
  for (const l of FIX.lines) {
    assert.deepEqual(C.sourceLines(l.input), l.lines, l.input);
    assert.equal(C.asksForSilence(l.input), l.silent, l.input);
  }
});

test("fixture: a script the clip cannot hold is refused before any model is asked", () => {
  for (const t of FIX.too_long) assert.equal(C.scriptTooLong(t.input, t.duration_ms), t.warning, t.input);
});

test("the retry note and the warning read the same in both languages", () => {
  // pinned with the same literals in worker/tests/test_enhance_contract.py
  assert.equal(C.retryNote(["a", "b"]), "\n\nYour previous answer was rejected: a; b. "
    + "Return the complete prompt again, following the OUTPUT CONTRACT exactly.");
  assert.equal(C.fallbackWarning(["a", "b", "c", "d"]),
    "The rewrite failed its checks (a; b; c; +1 more); your prompt is unchanged.");
  assert.equal(C.fallbackWarning(["a"]), "The rewrite failed its checks (a); your prompt is unchanged.");
});

test("one speaking pace: the contract's refusal and the director's shot floor agree", () => {
  for (const n of [1, 7, 20]) {
    const lines = [{ line: Array(n).fill("word").join(" ") }];
    assert.equal(dialogueMs(lines), toolsDialogueMs(lines));
  }
});

const PIZZA = FIX.cases[0].input;

test("the contract lists the user's lines word for word, in order", () => {
  const block = C.contractBlock(PIZZA, { mode: "t2v", durationMs: 8000 });
  assert.match(block, /integrated_multimodal_description:, overall_soundscape:, non_diegetic_music:/);
  assert.ok(block.includes("- <d>[English] You put pineapple on the pizza again?</d>\n"
    + "- <d>[English] Sweet and salty is a classic, admit it.</d>"));
  assert.match(block, /Add no other dialogue\./);
  assert.match(block, /The last field is exactly: non_diegetic_music: N\/A$/);
});

test("the contract names six fields for r2v and the alignment line when there is one", () => {
  const r2v = C.contractBlock("", { mode: "r2v" });
  assert.match(r2v, /subject_definitions:, summary:, retention_analysis:, detailed_description:, overall_soundscape:, non_diegetic_music:/);
  assert.match(C.contractBlock("", { mode: "flf", alignment: "x" }), /after the alignment line/);
});

test("silence, faithful and creative each say what the check will hold them to", () => {
  assert.match(C.contractBlock("A keeper climbs the stairs. No dialogue.", { mode: "t2v" }),
    /asks for no dialogue\. Write no <d> tags and no speech\./);
  assert.match(C.contractBlock("Mara slides a box to Theo.", { mode: "t2v" }), /Add none: write no <d> tags\./);
  const creative = C.contractBlock("Mara and Theo argue about pizza.", { mode: "t2v", writing: "creative", durationMs: 6000 });
  // floor(6 x 2.0 x 0.8) = 9; a conversation aims for 85% of it
  assert.match(creative, /Aim for 8 spoken words in total across all speakers, never more than 9\./);
  assert.ok(!/Add none/.test(creative));
  assert.ok(!/non_diegetic_music: N\/A/.test(C.contractBlock("Mara hums a song.", { mode: "t2v", musicAsked: true })));
});

test("the contract goes into the H3 video system prompt, last, and nowhere else", () => {
  const h3 = guideFor({ family: "minimax-h3", kind: "video", mode: "t2v" });
  const sys = enhanceSystem({ guide: h3, kind: "video", mode: "t2v", source: PIZZA, durationMs: 8000 });
  assert.ok(sys.includes("OUTPUT CONTRACT."));
  assert.ok(sys.lastIndexOf("OUTPUT CONTRACT.") > sys.lastIndexOf("DO NOT INVENT A MUSICAL SCORE"));
  assert.ok(sys.includes("- <d>[English] You put pineapple on the pizza again?</d>"));
  const image = enhanceSystem({ guide: guideFor({ family: "krea2", kind: "image" }), kind: "image", source: PIZZA });
  assert.ok(!image.includes("OUTPUT CONTRACT"));
  const ltx = enhanceSystem({ guide: guideFor({ family: "ltx-2.5", kind: "video" }), kind: "video", source: PIZZA });
  assert.ok(!ltx.includes("OUTPUT CONTRACT"));
});

test("creative mode lifts the no-dialogue rule only for an H3 video rewrite", () => {
  const h3 = guideFor({ family: "minimax-h3", kind: "video", mode: "t2v" });
  const faithful = enhanceSystem({ guide: h3, kind: "video", mode: "t2v" });
  const creative = enhanceSystem({ guide: h3, kind: "video", mode: "t2v", writing: "creative" });
  assert.match(faithful, /Never write dialogue that was not asked for/);
  assert.ok(!/Never write dialogue that was not asked for/.test(creative));
  assert.match(creative, /You may\n {2}write supporting dialogue/);
  const image = enhanceSystem({ guide: guideFor({ family: "krea2", kind: "image" }), kind: "image", writing: "creative" });
  assert.match(image, /Never write dialogue that was not asked for/);
});

test("an invented score becomes N/A in the same repair pass", () => {
  const scored = FIX.cases[0].output.replace("non_diegetic_music:\nN/A", "non_diegetic_music:\nA playful pizzicato score.");
  const fixed = enforceMusicRequest(C.repairH3Rewrite(PIZZA, scored, { mode: "t2v" }), PIZZA);
  assert.match(fixed, /non_diegetic_music: N\/A$/);
  assert.deepEqual(C.checkH3Rewrite(PIZZA, fixed, { mode: "t2v", durationMs: 8000 }), []);
});

test("the browser checks every answer and retries on the machine that wrote it", () => {
  const ts = read("../src/lib/director.ts");
  // Every rewrite in this build runs on this machine, so the local answer is
  // the one that is checked.
  assert.match(ts, /return finishRewrite\(body, await queueLocalEnhance\(body, \{ signal: opts\.signal \}\)\);/);
  assert.match(ts, /scriptTooLong\(body\.prompt/);
  // BYOK and Ollama both retry with the fully loaded guide.
  assert.equal((ts.match(/await askWithRetry\(body,\s*loadSystem \? await loadSystem\(\) : system,/g) ?? []).length, 2);
});
