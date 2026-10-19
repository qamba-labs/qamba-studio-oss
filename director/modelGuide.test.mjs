// The Director's active-model guide: which vendor guide rides a chat turn,
// and the strings the pod must agree on byte for byte (worker/llm.py
// director_guide_block reproduces modelGuideBlock off its own checkout).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  activeVideoModel, boundGuideText, directorGuide, GUIDE_DOCS_CLOSE, GUIDE_DOCS_OPEN,
  GUIDE_TRUNCATED, MODEL_GUIDE_CAP, modelGuideBlock, loadModelGuideDocs,
} from "./modelGuide.js";
import { baseFor, buildPersona } from "./personas.js";
import { PROMPT_GUIDES } from "./prompt_guides.js";

const here = dirname(fileURLToPath(import.meta.url));
const llm = readFileSync(join(here, "../worker/llm.py"), "utf8").replace(/\r\n/g, "\n");

test("the pod uses the same delimiters and cap as the browser and the hosted routes", () => {
  assert.match(llm, new RegExp(`GUIDE_CAP = ${MODEL_GUIDE_CAP}\\b`));
  assert.ok(llm.includes(`GUIDE_DOCS_OPEN = "${GUIDE_DOCS_OPEN}"`), "open delimiter drifted");
  assert.ok(llm.includes(`GUIDE_DOCS_CLOSE = "${GUIDE_DOCS_CLOSE}"`), "close delimiter drifted");
  // The Python spells the ellipsis as an escape; compare the decoded string.
  const py = llm.match(/GUIDE_TRUNCATED = "([^"]+)"/)?.[1]
    ?.replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  assert.equal(py, GUIDE_TRUNCATED);
});

test("no pick is the studio default, and the persona stays byte-identical for it", () => {
  const vm = activeVideoModel(null);
  assert.equal(vm.family, "minimax-h3");
  assert.equal(baseFor(vm), baseFor(null));
  assert.equal(buildPersona({ videoModel: vm }), buildPersona({}));
});

// "…and they ship" is the closed build's half: the vendors' guides are not in
// this repository (director/knowledge/README.md), so here the test pins only
// that each family still NAMES its docs, which is what lets a guide dropped
// into director/knowledge be picked up.
test("each hosted family selects its own vendor docs", () => {
  for (const [family, label] of [
    ["seedance-2", "Seedance 2.0 Mini"], ["seedance-2.5", "Seedance 2.5"],
    ["wan3", "Wan 3.0"], ["gemini-omni", "Gemini Omni 1.1 Flash"], ["veo-3.1", "Veo 3.1"],
  ]) {
    const g = directorGuide(activeVideoModel({ id: `x-${family}`, family, display_name: label, max_seconds: 15 }));
    assert.ok(g.guide.exact, `${family} has a guide`);
    assert.ok(g.docs.length > 0, `${family} names docs`);
    assert.match(g.head, new RegExp(label.replace(/[.]/g, "\\.")));
  }
});

test("a 30-second model changes the pass length the persona plans for", () => {
  const vm = activeVideoModel({ id: "wan3", family: "wan3", display_name: "Wan 3.0", max_seconds: 30 });
  const p = buildPersona({ videoModel: vm });
  assert.match(p, /Wan 3\.0 — a video model that generates up to 30-second passes/);
  assert.doesNotMatch(p, /MiniMax H3 — a video model/);
});

test("an unknown family never claims a guide it does not have", () => {
  const g = directorGuide(activeVideoModel({ id: "z", family: "not-a-family", display_name: "Z", max_seconds: 8 }));
  assert.equal(g.docs.length, 0);
  assert.match(g.head, /No vendor guide ships for Z/);
});

test("the vendor text is bounded at a line break and says so", () => {
  const long = Array.from({ length: 5000 }, (_, i) => `line ${i} of the guide`).join("\n");
  const cut = boundGuideText(long, 1000);
  assert.ok(cut.length <= 1000 + GUIDE_TRUNCATED.length + 1);
  assert.ok(cut.endsWith(GUIDE_TRUNCATED));
  const block = modelGuideBlock({ head: "H", docText: "body" });
  assert.equal(block, `${GUIDE_DOCS_OPEN}\nbody\n${GUIDE_DOCS_CLOSE}\n\nH`);
  assert.match(modelGuideBlock({ head: "H", absent: true }), /not loaded on this machine/);
  assert.equal(modelGuideBlock({ head: "H" }), "H");
});

// The vendor's H3 guide is not in this repository (director/knowledge/README.md):
// this runs only where somebody has put it back.
const H3_GUIDE_HERE = existsSync(join(here, "knowledge", "h3_official_base_modes.md"));
test("browser loading supplies the actual H3 grammar, not just its summary", { skip: !H3_GUIDE_HERE }, async () => {
  const g = directorGuide(activeVideoModel(null));
  const readers = Object.fromEntries(g.docs.map(d => [d, async () => readFileSync(join(here, "knowledge", d), "utf8")]));
  const block = modelGuideBlock({ head: g.head, docText: await loadModelGuideDocs(g.docs, readers) });
  for (const grammar of ["integrated_multimodal_description:", "overall_soundscape:", "non_diegetic_music:", "<d>[English]", "(S1)"]) {
    assert.ok(block.includes(grammar), `missing vendor grammar ${grammar}`);
  }
  assert.doesNotMatch(block, /full guide is not loaded/);
});

test("a missing, empty or failed vendor document refuses before a turn", async () => {
  await assert.rejects(loadModelGuideDocs(["../CLAUDE.md"], {}), /unavailable/);
  await assert.rejects(loadModelGuideDocs(["h3_official_base_modes.md"], {}), /unavailable/);
  await assert.rejects(loadModelGuideDocs(["h3_official_base_modes.md"], { "h3_official_base_modes.md": async () => "" }), /could not load/);
  await assert.rejects(loadModelGuideDocs(["h3_official_base_modes.md"], { "h3_official_base_modes.md": async () => { throw Error("private failure detail"); } }), /could not load/);
  assert.equal(await loadModelGuideDocs([], {}), "");
});

test("mode-specific guide loads retain their order and all public guides are bundled", async () => {
  const manifest = readFileSync(join(here, "../src/lib/directorGuideDocs.ts"), "utf8");
  const names = [...new Set(Object.values(PROMPT_GUIDES).flatMap(g => Object.values(g.docs ?? {}).flat()))];
  const shipped = [...manifest.matchAll(/"\.\.\/\.\.\/director\/knowledge\/([a-z0-9_]+\.md)"/g)].map(m => m[1]);
  assert.deepEqual(shipped.slice().sort(), names.slice().sort());
  const order = [];
  const text = await loadModelGuideDocs(["h3_official_ref_mode.md", "h3_official_base_modes.md"], {
    "h3_official_ref_mode.md": async () => { order.push("ref"); return "reference text"; },
    "h3_official_base_modes.md": async () => { order.push("base"); return "base text"; },
  });
  assert.deepEqual(order, ["ref", "base"]);
  assert.equal(text, "reference text\n\nbase text");
});

test("chat carries per-pass length targets and model-specific prompt constraints", () => {
  for (const [family, words] of [["seedance-2", 170], ["seedance-2.5", 230], ["wan3", 220], ["gemini-omni", 160]]) {
    const g = directorGuide(activeVideoModel({ family, max_seconds: 30 }));
    assert.ok(g.head.includes(`writing budget of ${words} words`));
    assert.match(g.head, /inside the prompt itself/);
    assert.match(g.head, /Do not invent or promise output resolution/);
  }
  assert.match(directorGuide(activeVideoModel({ family: "wan3" })).head, /2–5 second/);
  assert.match(directorGuide(activeVideoModel({ family: "gemini-omni" })).head, /No scene cuts/);
  assert.doesNotMatch(directorGuide(activeVideoModel({ family: "minimax-h3" })).head, /writing budget of \d+ words/);
});
