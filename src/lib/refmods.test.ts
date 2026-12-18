// The browser twin of worker/refmods.py, checked case by case against a
// fixture the REAL Python writes (scripts/gen_refmod_golden.py).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  activeModules, compatibility, defaultSources, slug, tokensFor, validateSources, withModule,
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

test("a global asset is allowed and another project's asset is not", () => {
  const picture = { id: "a", kind: "image" as const, b2_key: "images/a.png", width: 512, height: 512, project_id: null, deleted_at: null };
  const globalOk = validateSources([picture], { projectId: "p1" });
  assert.equal(globalOk.ok, true);
  const other = validateSources([{ ...picture, project_id: "other" }], { projectId: "p1" });
  assert.equal(other.ok, false);
  assert.ok(other.problems.some((p) => p.includes("another project")));
});

test("toggling a module keeps the rest of the doc and removal drops only it", () => {
  const doc = { identity_line: "x", refmods: [{ name: "a", b2_key: "k" }, { name: "b", b2_key: "k" }] };
  const on = withModule(doc, "a", { active: true });
  assert.equal(on.identity_line, "x");
  assert.deepEqual(activeModules(on).map((m) => m.name), ["a"]);
  assert.deepEqual((withModule(on, "a", null).refmods as { name: string }[]).map((m) => m.name), ["b"]);
});
