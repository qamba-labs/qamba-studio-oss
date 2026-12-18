// The studio document: prompt presets, the global Bible, and the media rows
// those own. It is not a project. A project being open does not hide it, and
// a project being deleted does not take it with it.
//
// The shape matches `studio.json` (see src-tauri/src/studio_store.rs). Writes
// in the desktop app go through the locked Rust save, which is what bumps
// `revision`. Tests keep the same object with no disk behind it.
import { currentBucket, stampAssetMeta } from "./assetStorage.ts";
import { invoke, invokeStrict, isDesktop } from "./desktop.ts";
import { uuid, type Row } from "./localStore.ts";

/** Query-builder names. `studio_assets` is `assets` inside the file, so it
 *  does not collide with a project's own `assets` table. */
export const STUDIO_TABLES = [
  "prompt_presets",
  "prompt_preset_samples",
  "library_bible_entries",
  "library_bible_assets",
  "studio_assets",
] as const;

export type StudioTable = (typeof STUDIO_TABLES)[number];
export const STUDIO_TABLE_SET: ReadonlySet<string> = new Set(STUDIO_TABLES);

/** Keys of `studio.json`, in the order both sides pin. */
export const STUDIO_JSON_KEYS = [
  "revision",
  "prompt_presets",
  "prompt_preset_samples",
  "library_bible_entries",
  "library_bible_assets",
  "assets",
] as const;

const FILE_KEY: Record<StudioTable, string> = {
  prompt_presets: "prompt_presets",
  prompt_preset_samples: "prompt_preset_samples",
  library_bible_entries: "library_bible_entries",
  library_bible_assets: "library_bible_assets",
  studio_assets: "assets",
};

/** Column defaults the Rust side also starts from. A test pins the keys. */
export const STUDIO_ROW_DEFAULTS: Record<string, Record<string, unknown>> = {
  prompt_presets: {
    project_id: null,
    negative: null,
    kind: "video",
    tags: [],
    recipe: {},
    source_asset_id: null,
    source_job_id: null,
    source: "manual",
    notes: null,
  },
  prompt_preset_samples: {
    role: "sample",
    origin: "uploaded",
    caption: null,
    idx: 0,
  },
  library_bible_entries: {
    summary: null,
    doc: {},
    identity_line: null,
    voice_ref_asset_id: null,
    tags: [],
    source_project_id: null,
    source_entry_id: null,
  },
  library_bible_assets: {
    role: "ref",
    slot: 0,
  },
  studio_assets: {
    project_id: null,
    content_type: null,
    bytes: null,
    width: null,
    height: null,
    duration_ms: null,
    fps: null,
    origin: "derived",
    source_job_id: null,
    meta: {},
    tags: [],
    hidden: false,
  },
};

export interface StudioDoc {
  revision: number;
  prompt_presets: Row[];
  prompt_preset_samples: Row[];
  library_bible_entries: Row[];
  library_bible_assets: Row[];
  assets: Row[];
}

export function emptyStudioDoc(): StudioDoc {
  return {
    revision: 0,
    prompt_presets: [],
    prompt_preset_samples: [],
    library_bible_entries: [],
    library_bible_assets: [],
    assets: [],
  };
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function pk(table: string, row: Row): string {
  if (table === "prompt_preset_samples") return `${row.preset_id}\0${row.asset_id}`;
  if (table === "library_bible_assets") return `${row.entry_id}\0${row.asset_id}`;
  return String(row.id ?? "");
}

function hasId(table: string): boolean {
  return table !== "prompt_preset_samples" && table !== "library_bible_assets";
}

function fill(table: string, raw: Row, now: string): Row {
  const defaults = STUDIO_ROW_DEFAULTS[table] ?? {};
  const row: Row = { ...clone(defaults), ...clone(raw) };
  if (hasId(table) && !row.id) row.id = uuid();
  if (table === "prompt_presets" || table === "library_bible_entries" || table === "studio_assets") {
    if (!row.created_at) row.created_at = now;
    row.updated_at = now;
  }
  if (row.tags && !Array.isArray(row.tags)) row.tags = [];
  return row;
}

function fileRows(doc: StudioDoc, table: string): Row[] {
  const key = FILE_KEY[table as StudioTable];
  return (doc as unknown as Record<string, Row[]>)[key] ?? [];
}

type Listener = (tables: string[]) => void;

class Library {
  doc: StudioDoc = emptyStudioDoc();
  /** Revision last read from or written to disk. */
  base = 0;
  dirty = false;
  private listener: Listener | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();

  setListener(fn: Listener | null): void {
    this.listener = fn;
  }

  notify(tables: string[]): void {
    this.listener?.(tables);
  }

  rows(table: string): Row[] {
    return fileRows(this.doc, table);
  }

  find(table: string, id: string): Row | undefined {
    return this.rows(table).find((r) => String(r.id ?? "") === id || pk(table, r) === id);
  }

  insert(table: string, input: Row[]): Row[] {
    const rows = this.rows(table);
    const now = new Date().toISOString();
    const out: Row[] = [];
    for (const raw of input) {
      const row = fill(table, raw, now);
      this.demoteCover(table, rows, row);
      const key = pk(table, row);
      const at = rows.findIndex((r) => pk(table, r) === key);
      if (at >= 0) rows[at] = { ...rows[at], ...row };
      else rows.push(row);
      out.push(rows[at >= 0 ? at : rows.length - 1]);
    }
    this.touch([table]);
    return out.map(clone);
  }

  update(table: string, targets: Row[], patch: Row): Row[] {
    const rows = this.rows(table);
    const now = new Date().toISOString();
    const next = clone(patch);
    for (const t of targets) {
      const row = rows.find((r) => r === t || pk(table, r) === pk(table, t));
      if (!row) continue;
      Object.assign(row, next);
      if ("updated_at" in row) row.updated_at = now;
      this.demoteCover(table, rows, row);
    }
    this.touch([table]);
    return targets;
  }

  remove(table: string, targets: Row[]): Row[] {
    const rows = this.rows(table);
    const drop = new Set(targets.map((t) => pk(table, t)));
    const kept = rows.filter((r) => !drop.has(pk(table, r)));
    rows.splice(0, rows.length, ...kept);
    this.touch([table]);
    return targets;
  }

  /** A cover is unique per preset. Setting one demotes the previous cover. */
  private demoteCover(table: string, rows: Row[], row: Row): void {
    if (table !== "prompt_preset_samples" || row.role !== "cover") return;
    for (const s of rows) {
      if (s !== row && s.preset_id === row.preset_id && s.role === "cover") s.role = "sample";
    }
  }

  replace(doc: StudioDoc): void {
    const next = emptyStudioDoc();
    next.revision = Number(doc?.revision ?? 0) || 0;
    for (const table of STUDIO_TABLES) {
      const incoming = fileRows(doc ?? emptyStudioDoc(), table);
      const dest = fileRows(next, table);
      dest.push(...incoming.map(clone));
    }
    this.doc = next;
    this.base = next.revision;
    this.dirty = false;
  }

  /** Keep rows from both sides. A newer `updated_at` wins; a row only one
   *  side has is kept. Used when qamba-mcp wrote the file while the app had
   *  unsaved edits. */
  mergeDisk(disk: StudioDoc): void {
    for (const table of STUDIO_TABLES) {
      const mem = fileRows(this.doc, table);
      const ext = fileRows(disk, table);
      const by = new Map<string, Row>();
      for (const r of ext) by.set(pk(table, r), clone(r));
      for (const r of mem) {
        const key = pk(table, r);
        const other = by.get(key);
        if (!other) { by.set(key, clone(r)); continue; }
        const ta = String(r.updated_at ?? r.created_at ?? "");
        const tb = String(other.updated_at ?? other.created_at ?? "");
        if (ta >= tb) by.set(key, clone(r));
      }
      mem.splice(0, mem.length, ...by.values());
    }
    this.base = Number(disk.revision ?? 0) || 0;
    this.doc.revision = this.base;
    this.dirty = true;
  }

  private touch(tables: string[]): void {
    this.dirty = true;
    this.listener?.(tables);
    this.schedule();
  }

  private schedule(): void {
    if (!isDesktop()) return;
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 200);
  }

  noteDirty(): void {
    this.dirty = true;
    this.schedule();
  }

  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!isDesktop() || !this.dirty) return Promise.resolve();
    this.saving = this.saving.then(() => this.persist());
    return this.saving;
  }

  private async persist(): Promise<void> {
    if (!this.dirty) return;
    const base = this.base;
    const payload = clone(this.doc);
    payload.revision = base;
    try {
      const saved = await invokeStrict<StudioDoc>("studio_store_save", { baseRevision: base, doc: payload });
      this.base = saved.revision;
      this.doc.revision = saved.revision;
      this.dirty = false;
    } catch (err) {
      const msg = String((err as Error).message ?? err);
      if (!msg.includes("revision-conflict")) {
        console.error("[studio] could not save", err);
        return;
      }
      const disk = await invoke<StudioDoc>("studio_store_load");
      if (!disk) return;
      this.mergeDisk(disk);
      console.warn("[studio] the library changed outside the app and was merged");
      await this.persist();
    }
  }
}

const library = new Library();

export function studioRows(table: string): Row[] {
  return library.rows(table);
}
export function studioFind(table: string, id: string): Row | undefined {
  return library.find(table, id);
}
export function studioInsert(table: string, input: Row[]): Row[] {
  return library.insert(table, input);
}
export function studioUpdate(table: string, targets: Row[], patch: Row): Row[] {
  return library.update(table, targets, patch);
}
export function studioRemove(table: string, targets: Row[]): Row[] {
  return library.remove(table, targets);
}
export function onStudioChange(fn: Listener | null): void {
  library.setListener(fn);
}
export function studioDocument(): StudioDoc {
  return library.doc;
}
export function replaceStudioDocument(doc: StudioDoc): void {
  library.replace(doc);
}
export async function flushStudio(): Promise<void> {
  await library.flush();
}

/** Stamp or clear the bucket on studio-owned asset rows. */
export function retargetStudioAssets(bucket: string | null): number {
  let n = 0;
  for (const row of library.rows("studio_assets")) {
    const key = row.b2_key as string | undefined;
    if (!key || /^https?:\/\//.test(key)) continue;
    const meta = stampAssetMeta((row.meta ?? {}) as Record<string, unknown>, bucket, "_studio", key);
    Object.assign(row, { meta, updated_at: new Date().toISOString() });
    n += 1;
  }
  if (n) library.noteDirty();
  return n;
}

export function stampStudioMeta(meta: Record<string, unknown> | null | undefined, key: string): Record<string, unknown> {
  return stampAssetMeta(meta, currentBucket(), "_studio", key);
}

let watching = false;

export async function bootStudioLibrary(): Promise<void> {
  if (!isDesktop()) return;
  const doc = await invoke<StudioDoc>("studio_store_load");
  if (doc) library.replace(doc);
  if (watching) return;
  watching = true;
  setInterval(() => { void watchOnce(); }, 2000);
}

async function watchOnce(): Promise<void> {
  await invoke("studio_heartbeat");
  const stat = await invoke<{ revision: number }>("studio_store_stat");
  if (!stat || stat.revision === library.base) return;
  const disk = await invoke<StudioDoc>("studio_store_load");
  if (!disk || disk.revision === library.base) return;
  const tables = [...STUDIO_TABLES];
  if (library.dirty) {
    library.mergeDisk(disk);
    console.warn("[studio] the library changed outside the app and was merged");
    await library.flush();
  } else {
    library.replace(disk);
  }
  library.notify(tables);
}

export function __resetStudioLibrary(): void {
  library.doc = emptyStudioDoc();
  library.base = 0;
  library.dirty = false;
  if (library["timer"]) clearTimeout(library["timer"]);
  (library as unknown as { timer: null }).timer = null;
}

/** Where a studio (or project) media object will be copied. In-memory under
 *  `node --test`; the desktop command otherwise. */
export interface MediaPort {
  copy(from: string, to: string, key: string, newKey: string): Promise<void>;
  writeBytes(owner: string, key: string, bytes: Uint8Array): Promise<void>;
  remove(owner: string, keys: string[]): Promise<void>;
}

const memoryMedia = new Map<string, Uint8Array>();

const memoryPort: MediaPort = {
  async copy(from, to, key, newKey) {
    memoryMedia.set(`${to}/${newKey}`, memoryMedia.get(`${from}/${key}`) ?? new Uint8Array());
  },
  async writeBytes(owner, key, bytes) {
    memoryMedia.set(`${owner}/${key}`, bytes);
  },
  async remove(owner, keys) {
    for (const key of keys) memoryMedia.delete(`${owner}/${key}`);
  },
};

function b64(bytes: Uint8Array): string {
  let s = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    s += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(s);
}

const desktopPort: MediaPort = {
  async copy(from, to, key, newKey) {
    await invokeStrict("studio_media_copy", { from, to, key, newKey });
  },
  async writeBytes(owner, key, bytes) {
    const chunk = 3 * 1024 * 1024;
    if (owner === "_studio") {
      for (let i = 0; i < bytes.length || bytes.length === 0; i += chunk) {
        const slice = bytes.subarray(i, i + chunk);
        const done = i + chunk >= bytes.length;
        await invokeStrict("studio_media_write", { key, data: b64(slice), append: i > 0, done });
        if (bytes.length === 0) break;
      }
      return;
    }
    for (let i = 0; i < bytes.length || bytes.length === 0; i += chunk) {
      const slice = bytes.subarray(i, i + chunk);
      const done = i + chunk >= bytes.length;
      await invokeStrict("local_media_write", {
        projectId: owner, key, data: b64(slice), append: i > 0, done,
      });
      if (bytes.length === 0) break;
    }
  },
  async remove(owner, keys) {
    if (!keys.length) return;
    if (owner === "_studio") await invokeStrict("studio_media_delete", { keys });
    else await invokeStrict("local_media_delete", { projectId: owner, keys });
  },
};

let portOverride: MediaPort | null = null;

export function mediaPort(): MediaPort {
  if (portOverride) return portOverride;
  return isDesktop() ? desktopPort : memoryPort;
}

export function __setMediaPort(port: MediaPort | null): void {
  portOverride = port;
}

export function __memoryMedia(): Map<string, Uint8Array> {
  return memoryMedia;
}
