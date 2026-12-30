// "needs sheets" said that something was missing and not what, or where to get
// it. The line beside it names both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { castRefHint, missingPictureHint } from "./plateHint.ts";

const read = (p: string) =>
  readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("a cast entry names the plate it is missing", () => {
  assert.equal(castRefHint(["face"]), "Open the picture and generate a full body");
  assert.equal(castRefHint(["full_body"]), "Open the picture and generate a face");
  assert.equal(castRefHint([]), "Open the picture and generate a face and a full body");
});

test("a turnaround stands in for the full body", () => {
  assert.equal(castRefHint(["turnaround"]), "Open the picture and generate a face");
});

test("a location draws in its own entry, a prop from the bar", () => {
  // A prop's entry has no Generate, so sending someone there is a dead end.
  assert.equal(missingPictureHint("environment"), "Open the picture and generate a plate");
  assert.equal(missingPictureHint("prop"), "Generate its picture from the bar above");
});

// Parsed: both screens reach Supabase at import, which `node --test` cannot load.
test("the wizard shows the hint only while an entry needs sheets", () => {
  const wizard = read("../components/modals/WizardModal.tsx");
  assert.match(wizard, /const refHint = ready \|\| inflight \? null\s*: isChar \? castRefHint\(refs\.map\(\(l\) => l\.role\)\) : missingPictureHint\(e\.kind\);/);
  assert.match(wizard, /\{refHint && \(/);
});

test("a failed plate says where to retry it", () => {
  const entry = read("../components/modals/BibleEntryModal.tsx");
  assert.match(entry, /j\.status === "error" && \(\s*<span[^>]*>\s*retry it from the queue/);
});
