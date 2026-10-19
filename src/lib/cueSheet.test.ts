import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { applyCuePatch, upsertTheme, withCue } from "./cueSheet.ts";

const GOLDEN = JSON.parse(fs.readFileSync(
  new URL("./__fixtures__/cue_patch_golden.json", import.meta.url), "utf8"));
const THEMES = JSON.parse(fs.readFileSync(
  new URL("./__fixtures__/cue_theme_golden.json", import.meta.url), "utf8"));

test("applyCuePatch reproduces the worker's apply_patch on every golden case", () => {
  assert.ok(GOLDEN.length >= 10);
  for (const g of GOLDEN) {
    const [out, errors] = applyCuePatch(structuredClone(g.cue), g.patch,
                                        { by: g.by ?? "user", now: "2026-09-23T00:00:00Z" });
    assert.deepEqual(errors, g.errors, g.name);
    assert.deepEqual(out, g.out, g.name);
  }
});

test("withCue replaces by id without touching the rest", () => {
  const sheet = { cues: [{ id: "a", kind: "music" }, { id: "b", kind: "sfx" }], mix: {} };
  const next = withCue(sheet, { id: "b", kind: "ambience" });
  assert.equal(next.cues![1].kind, "ambience");
  assert.equal(sheet.cues[1].kind, "sfx");
});

test("upsertTheme reproduces the worker's upsert_theme on every golden case", () => {
  assert.ok(THEMES.length >= 8);
  for (const g of THEMES) {
    const [out, error] = upsertTheme(structuredClone(g.themes), g.theme, { by: g.by ?? "user" });
    assert.equal(error, g.error, g.name);
    // on an error the ORIGINAL list comes back, exactly like the Python
    assert.deepEqual(out, g.out, g.name);
  }
});
