// Studio collections are not project tables. They have to answer on /library
// with no project open, and they have to keep answering after one is.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { localFrom } from "./localQuery.ts";
import { LOCAL_TABLE_SET } from "./localSchema.ts";
import { LocalStore } from "./localStore.ts";
import { installPlane, planeFrom } from "./planeRouter.ts";
import { __resetStudioPlane, studioFrom } from "./studioPlane.ts";
import { STUDIO_JSON_KEYS, STUDIO_ROW_DEFAULTS, STUDIO_TABLE_SET, emptyStudioDoc } from "./studioLibrary.ts";

test("an empty studio document pins the same keys the Rust file starts with", () => {
  assert.deepEqual(Object.keys(emptyStudioDoc()), [...STUDIO_JSON_KEYS]);
  assert.deepEqual(Object.keys(STUDIO_ROW_DEFAULTS).sort(), [
    "library_bible_assets", "library_bible_entries", "prompt_preset_samples",
    "prompt_presets", "studio_assets",
  ]);
  assert.equal(STUDIO_ROW_DEFAULTS.prompt_presets.kind, "video");
  assert.deepEqual(STUDIO_ROW_DEFAULTS.prompt_presets.tags, []);
  assert.equal(STUDIO_ROW_DEFAULTS.prompt_preset_samples.role, "sample");
  assert.equal(STUDIO_ROW_DEFAULTS.library_bible_assets.role, "ref");
});

test("the project router sends studio tables to the studio store first", () => {
  const src = fs.readFileSync(new URL("./localPlane.ts", import.meta.url), "utf8");
  const studio = src.indexOf("STUDIO_TABLE_SET.has(table)");
  const local = src.indexOf("LOCAL_TABLE_SET.has(table)");
  assert.ok(studio > 0 && local > studio, "studio tables are routed before the project table check");
});

test("studio collections are readable and writable with and without a project open", async () => {
  __resetStudioPlane();
  installPlane(null);

  const created = await studioFrom("prompt_presets").insert({ name: "Rain", prompt: "wet glass" }).select("*").single();
  assert.equal(created.error, null);
  assert.equal(created.data.name, "Rain");
  assert.equal(created.data.kind, "video");
  assert.equal(created.data.project_id, null);
  assert.deepEqual(created.data.tags, []);

  const store = new LocalStore("11111111-1111-4111-8111-111111111111", "owner");
  store.insert("projects", [{ id: store.projectId, title: "A", medium: "film" }]);
  store.insert("assets", [{
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    b2_key: "images/a.png", kind: "image", project_id: store.projectId,
  }]);
  installPlane({
    from(table: string) {
      if (STUDIO_TABLE_SET.has(table)) return studioFrom(table);
      if (!LOCAL_TABLE_SET.has(table)) return null;
      return localFrom(store, table);
    },
    mediaUrl: () => null,
    ownerId: () => "owner",
    rpc: () => null,
  });

  const still = await planeFrom("prompt_presets").select("*");
  assert.equal(still.error, null);
  assert.equal(still.data.length, 1);
  assert.equal(still.data[0].name, "Rain");

  const projectAssets = await planeFrom("assets").select("id");
  assert.ok((projectAssets.data as { id: string }[]).some((a) => a.id.startsWith("aaaaaaaa")));
  const studioAssets = await planeFrom("studio_assets").select("*");
  assert.equal(studioAssets.data.length, 0);

  installPlane(null);
  __resetStudioPlane();
});
