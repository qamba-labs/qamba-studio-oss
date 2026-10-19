// director/cue_patch.js against the fixtures the REAL worker writes
// (scripts/gen_cue_patch_golden.py): a cue edit, a theme edit and a render
// selection, each case for case. The browser reaches the same functions through
// src/lib/cueSheet.ts; the Director's cue tools reach them here.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { RENDER_JOB, applyCuePatch, renderCandidates, upsertTheme } from "./cue_patch.js";

const fixture = (name) => JSON.parse(fs.readFileSync(
  new URL(`../src/lib/__fixtures__/${name}`, import.meta.url), "utf8"));

test("applyCuePatch = apply_patch, every golden case (the director's edits included)", () => {
  const cases = fixture("cue_patch_golden.json");
  assert.ok(cases.some((g) => g.by === "director"));
  for (const g of cases) {
    const [out, errors] = applyCuePatch(structuredClone(g.cue), g.patch,
                                        { by: g.by ?? "user", now: "2026-09-23T00:00:00Z" });
    assert.deepEqual(errors, g.errors, g.name);
    assert.deepEqual(out, g.out, g.name);
  }
});

test("upsertTheme = upsert_theme, every golden case", () => {
  for (const g of fixture("cue_theme_golden.json")) {
    const [out, error] = upsertTheme(structuredClone(g.themes), g.theme, { by: g.by ?? "user" });
    assert.equal(error, g.error, g.name);
    assert.deepEqual(out, g.out, g.name);
  }
});

test("a theme with no tempo gets none — not the 30 BPM floor every cue would then render at", () => {
  const [out] = upsertTheme([], { id: "t2", name: "Second" });
  assert.equal(out[0].bpm, null);
});

test("renderCandidates = render_plan's selection, every golden case", () => {
  const { sheet, cases } = fixture("cue_render_golden.json");
  for (const g of cases) {
    const got = renderCandidates(structuredClone(sheet), g.cue_ids,
                                 { localOk: g.local_ok, retryFailed: g.retry_failed });
    assert.deepEqual(got.todo, g.todo, g.name);
    assert.deepEqual(got.skipped, g.skipped, g.name);
  }
});

test("the job each backend renders through is the worker's", () => {
  assert.deepEqual(RENDER_JOB, fixture("cue_render_golden.json").jobs);
});
