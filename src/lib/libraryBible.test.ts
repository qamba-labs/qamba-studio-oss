import assert from "node:assert/strict";
import test from "node:test";

import { importLibraryEntry, saveEntryToLibrary } from "./db/libraryBible.ts";
import { bindProjectAccess } from "./projectAccess.ts";
import { LocalStore } from "./localStore.ts";
import { __resetStudioPlane } from "./studioPlane.ts";
import { studioRows } from "./studioLibrary.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

test("import copies the entry and leaves the library unchanged when the copy is edited", async () => {
  __resetStudioPlane();
  const held = new Map<string, LocalStore>();
  bindProjectAccess(() => [...held.values()], (id) => held.get(id) ?? null);
  const source = new LocalStore(PID, "owner");
  source.insert("projects", [{ id: PID, title: "Source", medium: "film" }]);
  source.insert("assets", [
    { id: "face-1", project_id: PID, kind: "image", b2_key: "images/face.png", origin: "uploaded", meta: {}, tags: [] },
    { id: "voice-1", project_id: PID, kind: "audio", b2_key: "audio/line.mp3", origin: "uploaded", meta: {}, tags: [] },
  ]);
  source.insert("bible_entries", [{
    id: "entry-1", project_id: PID, kind: "character", name: "Rei",
    summary: "a guide", identity_line: "short black hair, grey coat",
    voice_ref_asset_id: "voice-1", status: "confirmed",
    doc: { refmods: [{ name: "rei", b2_key: "mods/rei.safetensors" }], voice_clone_id: "clone-1", note: "keep" },
  }]);
  source.insert("bible_assets", [
    { entry_id: "entry-1", asset_id: "face-1", role: "face", slot: 0 },
  ]);
  source.insert("voice_clones", [{ id: "clone-1", project_id: PID, name: "Rei", provider: "breeze", status: "ready" }]);
  held.set(PID, source);

  const target = new LocalStore(OTHER, "owner");
  target.insert("projects", [{ id: OTHER, title: "Target", medium: "film" }]);
  held.set(OTHER, target);

  const saved = await saveEntryToLibrary("entry-1", { tags: ["lead"] });
  assert.equal(saved.name, "Rei");
  assert.equal(saved.identity_line, "short black hair, grey coat");
  assert.equal(saved.tags[0], "lead");
  assert.equal((saved.doc as { note?: string }).note, "keep");
  assert.equal((saved.doc as { refmods?: unknown }).refmods, undefined);
  assert.equal((saved.doc as { voice_clone_id?: unknown }).voice_clone_id, undefined);
  assert.ok(saved.voice_ref_asset_id);
  assert.notEqual(saved.voice_ref_asset_id, "voice-1");
  const links = studioRows("library_bible_assets");
  assert.equal(links.length, 1);
  assert.equal(links[0].role, "face");
  assert.equal(links[0].slot, 0);

  const imported = await importLibraryEntry(saved.id, OTHER);
  assert.equal(imported.library_entry_id, saved.id);
  assert.equal(imported.identity_line, "short black hair, grey coat");
  assert.notEqual(imported.id, "entry-1");
  assert.equal(imported.project_id, OTHER);
  const copiedLinks = target.rows("bible_assets");
  assert.equal(copiedLinks.length, 1);
  assert.equal(copiedLinks[0].role, "face");
  assert.notEqual(copiedLinks[0].asset_id, "face-1");
  const voice = target.find("assets", imported.voice_ref_asset_id!);
  assert.equal(voice?.kind, "audio");
  assert.equal(voice?.project_id, OTHER);

  await assert.rejects(() => importLibraryEntry(saved.id, OTHER), /already in this project/);
  const skipped = await importLibraryEntry(saved.id, OTHER, { onConflict: "skip" });
  assert.equal(skipped.id, imported.id);

  target.update("bible_entries", [target.find("bible_entries", imported.id)!], { name: "Renamed", identity_line: "changed" });
  const libraryAfter = studioRows("library_bible_entries")[0];
  assert.equal(libraryAfter.name, "Rei");
  assert.equal(libraryAfter.identity_line, "short black hair, grey coat");
});
