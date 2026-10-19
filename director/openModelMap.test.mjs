// What the OPEN build's model map must not carry (STU-491 decision 6).
//
// These are shared tests that only bite on `oss`. The closed build carries
// both things on purpose. Its own H3 rows list fal's "Realism People" adapter,
// and its engine catalogue may download a GGUF from wherever the studio
// chooses. The open build's map and catalogue are its own files (the 09-14
// strip rewrote them), and git carries main's later changes onto them, so a
// merge can bring either back without a conflict. The sync and the publisher
// refuse those exact strings by content (`.oss-forbid`, which is stripped).
// This test asks the STRUCTURAL question in the open build's own gate, so a
// hand edit on `oss` that reintroduces one fails `npm test` too. It lives in
// director/ rather than src/lib/ so a change to it does not start the desktop
// capture build on the Mac (that workflow fires on src/**).
//
// It names nothing `.oss-forbid` lists, on purpose: it ships to the public
// repository, and a test that spelled out the strings it keeps out would trip
// the guard it backs up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { FAMILIES } from "../src/lib/engineCatalog.ts";

// The open build carries the derived map and not the closed one. Neither
// file's presence alone is enough: `oss` once held both, briefly, mid-strip.
const OPEN = existsSync("infra/model_map.full.json") && !existsSync("infra/model_map.aws.json");
const skip = OPEN ? false : "the closed build carries these on purpose; this is the open build's rule";

/** Every H3 entry of a model map, by key. */
function h3Entries(map, tier) {
  const models = map[tier]?.models ?? {};
  return Object.entries(models).filter(([k]) => k.startsWith("minimax-h3"));
}

/** Every `url` string anywhere under a value. The engine catalogue nests files
 *  under variants, shared sets and add-ons, and a walk cannot forget a level. */
function urls(v, out = []) {
  if (Array.isArray(v)) for (const x of v) urls(x, out);
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (k === "url" && typeof x === "string") out.push(x);
      else urls(x, out);
    }
  }
  return out;
}

test("no H3 entry in the open model maps declares the realism adapter", { skip }, () => {
  for (const [file, tier] of [["infra/model_map.full.json", "full"], ["infra/model_map.desktop.json", "desktop"]]) {
    const map = JSON.parse(readFileSync(file, "utf8"));
    const h3 = h3Entries(map, tier);
    assert.ok(h3.length > 0, `${file} has no H3 entries, so this test is checking nothing`);
    for (const [key, entry] of h3) {
      for (const table of ["style_loras", "lora_defaults", "lora_triggers"]) {
        assert.ok(!(table in entry && "realism" in (entry[table] ?? {})),
          `${file}: ${key}.${table} carries "realism". STU-491 keeps the H3 Realism People LoRA out of the open build; ` +
          "derive the map with scripts/oss_model_map.py on main and regenerate the desktop map");
      }
    }
  }
});

test("the open catalogue offers no realism adapter on an H3 row", { skip }, async () => {
  const { default: catalog } = await import("../src/lib/modelCatalog.gen.ts");
  const h3 = catalog.filter((r) => String(r.family ?? "").startsWith("minimax-h3"));
  assert.ok(h3.length > 0, "the catalogue has no H3 rows, so this test is checking nothing");
  for (const row of h3) {
    const picks = row.capabilities?.styleLoras ?? [];
    const keys = picks.map((p) => (typeof p === "string" ? p : p?.key));
    assert.ok(!keys.includes("realism"),
      `${row.id} offers "realism". Take the row out of scripts/gen_model_catalog.py and regenerate`);
  }
});

test("the engine catalogue downloads nothing from a repository named for being uncensored", { skip }, () => {
  const all = urls(FAMILIES);
  assert.ok(all.length > 20, "the engine catalogue yielded almost no urls, so the walk is broken");
  const bad = all.filter((u) => /uncensored/i.test(u));
  assert.deepEqual(bad, [],
    "STU-491: the open build points a download at a neutrally named or official source, " +
    "never at a repository named for being uncensored, whatever commit it is pinned to");
});

test("the engine catalogue offers no realism add-on on H3", { skip }, () => {
  const h3 = FAMILIES.find((f) => f.id === "minimax-h3");
  assert.ok(h3, "the engine catalogue has no minimax-h3 family");
  const ids = (h3.addons ?? []).map((a) => a.id);
  assert.ok(!ids.some((id) => /realism/i.test(id)), `the H3 family offers a realism add-on: ${ids.join(", ")}`);
});
