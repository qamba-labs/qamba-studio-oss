import { test } from "node:test";
import assert from "node:assert/strict";
import { createWizardLaunchGate } from "./wizardLaunch.ts";

test("rapid second submit cannot claim another launch", () => {
  const gate = createWizardLaunchGate();
  assert.equal(gate.start(), true);
  assert.equal(gate.start(), false);
  // A successful queue keeps the claim for the lifetime of the modal.
  assert.equal(gate.start(), false);
});

test("failed enqueue can be retried once after releasing its claim", () => {
  const gate = createWizardLaunchGate();
  assert.equal(gate.start(), true);
  gate.release();
  assert.equal(gate.start(), true);
  assert.equal(gate.start(), false);
});
