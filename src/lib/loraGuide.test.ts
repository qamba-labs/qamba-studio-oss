import { test } from "node:test";
import assert from "node:assert/strict";
import {
  authorExcerpt, authorWeights, importGuidance, pageText, startStrength, strayTriggers,
} from "./loraGuide.ts";

test("an author's HTML becomes plain text, markup and scripts dropped", () => {
  const t = pageText(`<p>Use at <b>0.7</b>&nbsp;weight.</p><script>alert(1)</script><ul><li>one</li><li>two &amp; three</li></ul>`);
  assert.equal(t, "Use at 0.7 weight.\none\ntwo & three");
  assert.equal(pageText(null), "");
});

test("the weight range is read in the ways authors write it", () => {
  assert.deepEqual(authorWeights("Recommended weight: 0.6-0.8 for most scenes.").range, { min: 0.6, max: 0.8 });
  assert.deepEqual(authorWeights("LoRA strength 0.5 to 0.9 works.").range, { min: 0.5, max: 0.9 });
  assert.deepEqual(authorWeights("Works best at 0.3 – 0.5 strength on turbo.").range, { min: 0.3, max: 0.5 });
  assert.deepEqual(authorWeights("weights ~ 1.2-2.0 on a turbo checkpoint").range, { min: 1.2, max: 2.0 });
});

test("a single stated weight is the default, and a decimal range is never read as one", () => {
  assert.equal(authorWeights("Use a strength of 0.75.").default, 0.75);
  const r = authorWeights("strength: 1.0-1.5");
  assert.deepEqual(r.range, { min: 1.0, max: 1.5 });
  assert.equal(r.default, undefined);
});

test("numbers next to 'weight' that are not weights are left alone", () => {
  assert.deepEqual(authorWeights("Weight the prompt; cfg 3.5-5, steps 20-30."), {});
  assert.deepEqual(authorWeights("strength shift 5-8 for the sampler"), {});
  assert.deepEqual(authorWeights("Trained for 10-12 epochs on 40 clips."), {});
  assert.deepEqual(authorWeights(""), {});
});

test("the sentence the numbers came from is kept to quote", () => {
  const r = authorWeights("A motion LoRA. Keep the weight around 0.4-0.6 or it smears. Enjoy!");
  assert.equal(r.quote, "Keep the weight around 0.4-0.6 or it smears.");
});

test("the Combat trap: the page names a V1 token this V2 version never learned", () => {
  const page = "Combat Base. Simply use prfight1 in your prompt, and prslow1 for slow motion. "
    + "Trigger words: prfight2, prfin1.";
  const stray = strayTriggers(page, ["prfight2", "prfin1"]);
  assert.ok(stray.includes("prfight1"), JSON.stringify(stray));
  assert.ok(!stray.includes("prfight2") && !stray.includes("prfin1"));
});

test("a page whose triggers match the trained words raises nothing", () => {
  assert.deepEqual(strayTriggers("Trigger word: hmmotion. Weight 1.0.", ["hmmotion"]), []);
  assert.deepEqual(strayTriggers("A lovely style LoRA, no trigger needed.", []), []);
});

test("the excerpt keeps the author's usage sentences, verbatim and bounded", () => {
  const e = authorExcerpt("Hello there. This is my first LoRA! Use it at 0.8 weight. "
    + "Trigger: gx. Thanks to my patrons.");
  assert.equal(e, "Use it at 0.8 weight. Trigger: gx.");
  assert.ok((authorExcerpt("Use it. ".repeat(200)) ?? "").length <= 500);
  assert.equal(authorExcerpt("Nothing useful here."), undefined);
});

test("a new pick starts at the author's weight, or just inside their range", () => {
  assert.equal(startStrength({ default: 0.7 }), 0.7);
  assert.equal(startStrength({ range: { min: 0.3, max: 0.5 } }), 0.5);
  assert.equal(startStrength({ range: { min: 1.2, max: 2.0 } }), 1.2);
  // 1.0 already inside the band: nothing to move
  assert.equal(startStrength({ range: { min: 0.6, max: 1.2 } }), undefined);
  assert.equal(startStrength({}), undefined);
});

test("an import reads the version's notes before the model page", () => {
  const model = "<p>Version 1: use prfight1 at weight 1.0.</p>";
  const version = "<p>V2. Recommended strength: 0.4-0.6.</p>";
  const g = importGuidance([version, model], ["prfight2", "prfin1"]);
  assert.deepEqual(g.range, { min: 0.4, max: 0.6 });
  assert.equal(g.strength, 0.6);
  assert.deepEqual(g.words, ["prfight2", "prfin1"]);
  assert.ok(g.guide?.stray?.includes("prfight1"), JSON.stringify(g));
  assert.equal(g.quote, "Recommended strength: 0.4-0.6.");
});

test("a page that says nothing usable adds nothing", () => {
  assert.deepEqual(importGuidance([null, "<p>Nice style.</p>"], []), {});
  assert.deepEqual(importGuidance([], ["tok"]), { words: ["tok"] });
});
