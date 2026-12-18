import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GUIDE_STEPS, TAB_ORDER, chatTabHref, guideHref, guideStatus, guideTabHref, stepAt, stepFromParam,
  stepNumber,
} from "./guide.ts";

test("steps, numbers and params round-trip", () => {
  for (const s of GUIDE_STEPS) {
    assert.equal(stepAt(stepNumber(s)), s);
    assert.equal(stepFromParam(s), s);
  }
  assert.equal(stepFromParam("bible"), null);
  assert.equal(stepFromParam(undefined), null);
  assert.equal(stepAt(9), "render");
  assert.equal(stepAt(0), "brief");
});

test("the guide's routes", () => {
  assert.equal(guideHref("p", "e", "cast"), "/project/p/ep/e/guide/cast");
  assert.equal(guideHref("p", null), "/project/p/guide");
  assert.equal(guideTabHref("p", "e", "storyboard"), "/project/p/ep/e/guide/storyboard");
  assert.equal(guideTabHref("p", "e", "watch"), "/project/p/ep/e/watch");
  assert.equal(guideTabHref("p", null, "library"), "/project/p");
});

test("Chat mode's tabs: brief and render are the guide's, the rest are pages", () => {
  const base = "/project/p/ep/e";
  assert.equal(chatTabHref(base, "p", "e", "brief"), "/project/p/ep/e/guide/brief");
  // Render's progress is a Chat mode page; queueing stays the guide's step.
  assert.equal(chatTabHref(base, "p", "e", "render"), "/project/p/ep/e/render");
  assert.equal(chatTabHref(base, "p", "e", "cast"), "/project/p/ep/e/bible");
  assert.equal(chatTabHref(base, "p", "e", "storyboard"), "/project/p/ep/e/storyboard");
  assert.equal(chatTabHref(base, "p", "e", "watch"), "/project/p/ep/e/watch");
  assert.deepEqual(TAB_ORDER.slice(0, 4), [...GUIDE_STEPS]);
});

test("the strip says whose move it is", () => {
  assert.equal(guideStatus({ step: "brief", plan: "none" }).label, "Step 1 of 4 · needs you");
  assert.equal(guideStatus({ step: "brief", plan: "none", briefReady: true }).label, "Step 1 of 4 · ready");
  assert.equal(guideStatus({ step: "brief", plan: "running" }).tone, "working");
  assert.equal(guideStatus({ step: "storyboard", plan: "done" }).label, "Step 3 of 4 · needs you");
  assert.equal(guideStatus({ step: "storyboard", plan: "done", replanning: true }).tone, "working");
  assert.equal(guideStatus({ step: "render", plan: "done", queued: true }).tone, "done");
  assert.equal(guideStatus({ step: "cast", plan: "stopped" }).tone, "blocked");
});

test("the shell routes the guide", () => {
  const main = readFileSync(new URL("../main.tsx", import.meta.url), "utf8");
  assert.match(main, /\/project\/:pid\/ep\/:eid\/guide\/:step\?/);
  assert.match(main, /\/project\/:pid\/guide\/:step\?/);
});
