// The browser twin of worker/refmods.py, checked case by case against a
// fixture the REAL Python writes (scripts/gen_refmod_golden.py).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { FFMPEG_KINDS, LOCAL_PROJECT_KINDS, RENDER_KINDS } from "./desktopPlanner.ts";
import {
  REFMOD_PACK, REFMOD_VAE,
  activeModules, compatibility, defaultSources, missingHere, slug, tokensFor, validateSources, withModule,
} from "./refmods.ts";

const G = JSON.parse(fs.readFileSync(new URL("./__fixtures__/refmod_golden.json", import.meta.url), "utf8"));

test("token cost matches the Python for every shape and mode", () => {
  for (const c of G.tokens) {
    assert.equal(tokensFor(c.w, c.h, { mode: c.mode, refResolution: c.res, pool: c.pool }), c.out,
                 JSON.stringify(c));
  }
});

test("source validation refuses and warns exactly as the job does", () => {
  for (const c of G.validate) {
    const o = c.opts;
    const got = validateSources(c.assets, {
      projectId: "p1", mode: o.mode, refResolution: o.ref_resolution, pool: o.pool,
      allowSheets: o.allow_sheets, roles: o.roles,
    });
    assert.deepEqual(got, c.out, c.name);
  }
});

test("default sources, compatibility and names agree", () => {
  for (const c of G.defaults) assert.deepEqual(defaultSources(c.kind, c.rows).map((r) => r.asset_id), c.out);
  for (const c of G.compat) assert.deepEqual(compatibility(c.model, c.mode, { refine: c.refine }), c.out);
  for (const c of G.slug) assert.equal(slug(c.in), c.out);
});

/* ── a project on this computer ──────────────────────────────────────────── */

const READY = { installed: true, planner: true, models_linked: false,
                nodes: [REFMOD_PACK], nodes_broken: [], files: [REFMOD_VAE] };

test("a computer with the pack and H3's video VAE may build, and nothing else is asked for", () => {
  assert.equal(missingHere(READY), null);
  // a ComfyUI that was there before serves as well as ours
  assert.equal(missingHere({ ...READY, installed: false, models_linked: true }), null);
  // nobody has asked yet: the job checks again, so the button is not held back
  assert.equal(missingHere(null), null);
});

test("what is missing is named, each with the way to get it", () => {
  const why = (over: object) => missingHere({ ...READY, ...over }) ?? "";
  assert.match(why({ files: [] }), /video VAE.*Download MiniMax H3 in the engine window/);
  assert.match(why({ nodes: [] }), /ComfyUI-MiniMaxH3Mod.*Update the engine/);
  assert.match(why({ nodes: [], nodes_broken: [REFMOD_PACK] }), /would not install.*Reinstall/);
  // nothing here installs into the user's own ComfyUI, so it is not promised
  assert.match(why({ nodes: [], installed: false, models_linked: true }), /Your own ComfyUI.*Add it there/);
  assert.match(why({ planner: false }), /Utilities only/);
  assert.match(why({ installed: false }), /Install it in the engine window/);
});

test("the VAE and the pack asked for are the ones the job uses", () => {
  const read = (p: string) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
  const map = JSON.parse(read("infra/model_map.desktop.json"));
  assert.equal(map.desktop.models["minimax-h3"].vae, REFMOD_VAE);
  assert.ok(read("src-tauri/src/engine.rs").includes(`("${REFMOD_PACK}", REFMOD_NODE_URL`));
});

test("a build goes to this computer's lane for a local project, and to the cloud's as before", () => {
  assert.ok(LOCAL_PROJECT_KINDS.has("refmod_create"));
  assert.ok(RENDER_KINDS.has("refmod_create"), "the engine is asked before the job is claimed");
  assert.ok(!FFMPEG_KINDS.has("refmod_create"), "no ffmpeg: asking for it would refuse a computer that can build");
  const ui = fs.readFileSync(new URL("../components/modals/BibleRefMods.tsx", import.meta.url), "utf8");
  assert.match(ui, /kind: "refmod_create", lane: planeIsLocal\(\) \? "local" : "gpu"/);
  assert.match(ui, /missing = local \? missingHere\(engine\.status\) : null/, "a cloud project is never held back");
});

test("toggling a module keeps the rest of the doc and removal drops only it", () => {
  const doc = { identity_line: "x", refmods: [{ name: "a", b2_key: "k" }, { name: "b", b2_key: "k" }] };
  const on = withModule(doc, "a", { active: true });
  assert.equal(on.identity_line, "x");
  assert.deepEqual(activeModules(on).map((m) => m.name), ["a"]);
  assert.deepEqual((withModule(on, "a", null).refmods as { name: string }[]).map((m) => m.name), ["b"]);
});
