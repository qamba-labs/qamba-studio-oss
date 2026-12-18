import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEPARTMENTS, DRAFT_PHASES, deptStates, draftedIn, draftSummary, readDraft } from "./planDraft.ts";

const payload = {
  brief: { logline: "x" },
  draft: {
    v: 1, phase: "dialogue", at_ms: 48_200, parallel: 4, title: "Night Counter",
    characters: ["Leon", "Mara"], places: ["Bar", "Roof"],
    scenes: [
      { slug: "A", purpose: "they meet", type: "dialogue", environment: "Bar", cast: ["Leon", "Mara"],
        duration_ms: 12000, beats: 2, lines: 3, shots: null, first_line: "Leon: You came back.",
        beat_labels: ["opening", "turn"] },
      { slug: "B", purpose: null, type: "action", environment: "Roof", cast: [], duration_ms: null,
        beats: 3, lines: 0, shots: null, first_line: null, beat_labels: [] },
      { nonsense: true },
    ],
  },
};

test("reads the worker's draft and drops what it cannot read", () => {
  const d = readDraft(payload)!;
  assert.equal(d.phase, "dialogue");
  assert.equal(d.title, "Night Counter");
  assert.deepEqual(d.scenes.map((s) => s.slug), ["A", "B"]);
  assert.equal(d.scenes[0].shots, null);
  assert.equal(readDraft({}), null);
  assert.equal(readDraft(null), null);
  assert.equal(readDraft({ draft: { v: 2, scenes: [] } }), null);
  assert.equal(readDraft({ draft: { ...payload.draft, phase: "bogus" } })!.phase, "story");
});

test("departments: done up to the published phase, the next one working", () => {
  assert.deepEqual(deptStates(null), ["on", "wait", "wait", "wait", "wait", "wait"]);
  assert.deepEqual(deptStates("story"), ["done", "on", "wait", "wait", "wait", "wait"]);
  assert.deepEqual(deptStates("dialogue"), ["done", "done", "done", "on", "wait", "wait"]);
  // the last phase leaves production working: only the job finishing ends it
  assert.deepEqual(deptStates("planned"), ["done", "done", "done", "done", "done", "on"]);
  assert.equal(DEPARTMENTS.length, DRAFT_PHASES.length + 1);
});

test("summary counts beats until there are shots", () => {
  const d = readDraft(payload)!;
  assert.equal(draftSummary(d), "2 scenes · 5 beats · 3 lines · 2 characters · 2 places");
  const shot = { ...d, scenes: d.scenes.map((s) => ({ ...s, shots: 4 })) };
  assert.equal(draftSummary(shot), "2 scenes · 8 shots · 3 lines · 2 characters · 2 places");
});

test("drafted-in reads like a clock", () => {
  assert.equal(draftedIn(48_200), "48s");
  assert.equal(draftedIn(125_000), "2m 05s");
  assert.equal(draftedIn(null), null);
});

test("the phase list is the worker's", () => {
  const py = readFileSync(new URL("../../worker/storyplan.py", import.meta.url), "utf8");
  const m = py.match(/DRAFT_PHASES = \(([^)]*)\)/);
  assert.ok(m, "storyplan.DRAFT_PHASES not found");
  const worker = [...m![1].matchAll(/"([a-z]+)"/g)].map((x) => x[1]);
  assert.deepEqual(worker, [...DRAFT_PHASES]);
});
