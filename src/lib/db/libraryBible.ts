// The global Bible. A project imports by copying: the entry, its identity
// line, its voice clip and every reference asset become rows that belong to
// that project. Later edits on either side do not cross back.
import { projectStore, projectStores } from "../projectAccess.ts";
import { uuid, type Row } from "../localStore.ts";
import {
  mediaPort, stampStudioMeta, studioFind, studioInsert, studioRows,
} from "../studioLibrary.ts";
import type { Asset, BibleAsset, BibleEntry, BibleKind, LibraryBibleEntry } from "./types";

export type { LibraryBibleEntry };

export interface ImportResult {
  entry: BibleEntry;
  /** library asset id -> the copy now living in the project */
  copies: { from: string; asset: Asset }[];
}

function asEntry(row: Row): LibraryBibleEntry {
  return {
    id: String(row.id),
    kind: row.kind as BibleKind,
    name: String(row.name ?? ""),
    summary: (row.summary ?? null) as string | null,
    doc: (row.doc ?? {}) as Record<string, unknown>,
    identity_line: (row.identity_line ?? null) as string | null,
    voice_ref_asset_id: (row.voice_ref_asset_id ?? null) as string | null,
    tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    source_project_id: (row.source_project_id ?? null) as string | null,
    source_entry_id: (row.source_entry_id ?? null) as string | null,
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
  };
}

export async function loadLibraryBible(opts: {
  kind?: BibleKind;
  search?: string;
  tags?: string[];
} = {}): Promise<LibraryBibleEntry[]> {
  let rows = studioRows("library_bible_entries").map(asEntry);
  if (opts.kind) rows = rows.filter((e) => e.kind === opts.kind);
  if (opts.search) {
    const q = opts.search.toLowerCase();
    rows = rows.filter((e) => e.name.toLowerCase().includes(q)
      || (e.summary ?? "").toLowerCase().includes(q)
      || (e.identity_line ?? "").toLowerCase().includes(q));
  }
  if (opts.tags?.length) {
    const want = opts.tags.map((t) => t.toLowerCase());
    rows = rows.filter((e) => want.every((t) => e.tags.some((x) => x.toLowerCase() === t)));
  }
  return rows.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

export function libraryDoc(doc: Record<string, unknown> | null | undefined, dropClone: boolean): Record<string, unknown> {
  const next = { ...(doc ?? {}) };
  // H3 reference modules are project files. The imported entry rebuilds them.
  delete next.refmods;
  delete next.draft_session;
  if (dropClone) delete next.voice_clone_id;
  return next;
}

function findProjectEntry(entryId: string): { storeId: string; entry: Row; store: NonNullable<ReturnType<typeof projectStore>> } | null {
  for (const store of projectStores()) {
    const entry = store.find("bible_entries", entryId);
    if (entry) return { storeId: store.projectId, entry, store };
  }
  return null;
}

async function copyAsset(asset: Row, from: string, to: string): Promise<Asset> {
  const ext = String(asset.b2_key ?? "bin").split(".").pop() || "bin";
  const kind = String(asset.kind ?? "image");
  const folder = kind === "video" || kind === "render" ? "videos" : kind === "audio" ? "audio" : "images";
  const id = uuid();
  const key = `${folder}/${id}.${ext}`;
  await mediaPort().copy(from, to, String(asset.b2_key), key);
  const row: Row = {
    ...asset,
    id,
    project_id: to === "_studio" ? null : to,
    b2_key: key,
    origin: "derived",
    source_job_id: null,
    meta: to === "_studio"
      ? stampStudioMeta({ ...(asset.meta as object ?? {}), copied_from: asset.id }, key)
      : { ...(asset.meta as object ?? {}), copied_from: asset.id },
  };
  return row as Asset;
}

export async function saveEntryToLibrary(entryId: string, opts: { tags?: string[] } = {}): Promise<LibraryBibleEntry> {
  const found = findProjectEntry(entryId);
  if (!found) throw new Error("that bible entry is not in a project on this machine");
  const { store, storeId, entry } = found;
  const links = store.rows("bible_assets").filter((l) => l.entry_id === entryId) as BibleAsset[];
  const copies: { link: BibleAsset; asset: Asset }[] = [];
  for (const link of links) {
    const asset = store.find("assets", link.asset_id);
    if (!asset?.b2_key) continue;
    const copied = await copyAsset(asset, storeId, "_studio");
    studioInsert("studio_assets", [copied]);
    copies.push({ link, asset: copied });
  }
  let voiceId: string | null = null;
  if (entry.voice_ref_asset_id) {
    const clip = store.find("assets", String(entry.voice_ref_asset_id));
    if (clip?.b2_key) {
      const copied = await copyAsset(clip, storeId, "_studio");
      studioInsert("studio_assets", [copied]);
      voiceId = copied.id;
    }
  }
  const doc = (entry.doc ?? {}) as Record<string, unknown>;
  let dropClone = false;
  const cloneId = doc.voice_clone_id;
  if (typeof cloneId === "string") {
    const clone = store.find("voice_clones", cloneId);
    dropClone = !clone || !!clone.project_id;
  }
  const id = uuid();
  const [row] = studioInsert("library_bible_entries", [{
    id,
    kind: entry.kind,
    name: entry.name,
    summary: entry.summary ?? null,
    doc: libraryDoc(doc, dropClone),
    identity_line: entry.identity_line ?? null,
    voice_ref_asset_id: voiceId,
    tags: opts.tags ?? [],
    source_project_id: storeId,
    source_entry_id: entryId,
  }]);
  for (const c of copies) {
    studioInsert("library_bible_assets", [{
      entry_id: id,
      asset_id: c.asset.id,
      role: c.link.role,
      slot: c.link.slot ?? 0,
    }]);
  }
  return asEntry(row);
}

export async function importLibraryEntry(
  libraryEntryId: string,
  targetProjectId: string,
  opts: { name?: string; onConflict?: "rename" | "replace" | "skip" } = {},
): Promise<BibleEntry> {
  const detailed = await importLibraryEntryDetailed(libraryEntryId, targetProjectId, opts);
  return detailed.entry;
}

export async function importLibraryEntryDetailed(
  libraryEntryId: string,
  targetProjectId: string,
  opts: { name?: string; onConflict?: "rename" | "replace" | "skip" } = {},
): Promise<ImportResult> {
  const lib = studioFind("library_bible_entries", libraryEntryId);
  if (!lib) throw new Error("that library entry is gone");
  const store = projectStore(targetProjectId);
  if (!store) throw new Error("that project is not on this machine");
  const kind = String(lib.kind);
  let name = (opts.name ?? String(lib.name)).trim();
  const existing = store.rows("bible_entries").find((e) => e.kind === kind && e.name === name);
  if (existing) {
    const how = opts.onConflict;
    if (how === "skip" || !how) {
      if (how === "skip") return { entry: existing as BibleEntry, copies: [] };
      throw new Error(`a ${kind} named "${name}" is already in this project`);
    }
    if (how === "rename") {
      const base = name;
      let n = 2;
      while (store.rows("bible_entries").some((e) => e.kind === kind && e.name === name)) {
        name = `${base} (${n++})`;
      }
    }
  }
  const links = studioRows("library_bible_assets").filter((l) => l.entry_id === libraryEntryId);
  const copies: { from: string; asset: Asset }[] = [];
  for (const link of links) {
    const asset = studioFind("studio_assets", String(link.asset_id));
    if (!asset?.b2_key) continue;
    const copied = await copyAsset(asset, "_studio", targetProjectId);
    store.insert("assets", [copied]);
    copies.push({ from: String(link.asset_id), asset: copied });
  }
  let voice: string | null = null;
  if (lib.voice_ref_asset_id) {
    const clip = studioFind("studio_assets", String(lib.voice_ref_asset_id));
    if (clip?.b2_key) {
      const copied = await copyAsset(clip, "_studio", targetProjectId);
      store.insert("assets", [copied]);
      voice = copied.id;
      copies.push({ from: String(lib.voice_ref_asset_id), asset: copied });
    }
  }
  const replacing = existing && opts.onConflict === "replace";
  const entryId = replacing ? String(existing.id) : uuid();
  const row: Row = {
    id: entryId,
    project_id: targetProjectId,
    kind,
    name,
    summary: lib.summary ?? null,
    doc: lib.doc ?? {},
    identity_line: lib.identity_line ?? null,
    voice_ref_asset_id: voice,
    library_entry_id: libraryEntryId,
    status: "confirmed",
    version: replacing ? Number(existing.version ?? 1) : 1,
  };
  if (replacing) {
    store.update("bible_entries", [existing], row);
    const oldLinks = store.rows("bible_assets").filter((l) => l.entry_id === entryId);
    if (oldLinks.length) store.remove("bible_assets", oldLinks);
  } else {
    store.insert("bible_entries", [row]);
  }
  for (const link of links) {
    const copy = copies.find((c) => c.from === link.asset_id);
    if (!copy) continue;
    store.insert("bible_assets", [{
      entry_id: entryId,
      asset_id: copy.asset.id,
      role: link.role ?? "ref",
      slot: link.slot ?? 0,
    }]);
  }
  const saved = store.find("bible_entries", entryId) as BibleEntry;
  return { entry: saved, copies };
}
