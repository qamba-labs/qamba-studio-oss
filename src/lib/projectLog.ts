// The project.json panel's list. The file is one document of tables; the panel
// used to draw that document as text, which is a wall of JSON in a 288px
// column. This turns each row into one short item. It never copies a payload,
// a prompt spec, or an error body — a real project.json is megabytes, and the
// thing that locked the webview was drawing it.

export interface LogItem {
  key: string;
  title: string;
  detail: string;
  when: string | null;
  tone: "ok" | "bad" | "live" | "neutral";
}

export interface LogSection {
  id: string;
  label: string;
  total: number;
  items: LogItem[];
}

export interface ProjectLog {
  readable: boolean;
  sections: LogSection[];
}

/** Per section. A project can hold thousands of rows; the list shows the
 *  head of each table and says how many it left out. */
const CAP = 80;

const SECTION_ORDER = [
  "jobs", "cost_ledger", "chat_messages", "chat_threads",
  "projects", "episodes", "storyboards", "scenes", "beats",
  "generation_blocks", "block_takes", "assets", "bible_entries",
  "bible_assets", "bible_revisions", "timelines", "tracks", "clips",
  "timeline_markers", "collections", "voice_clones", "rag_documents",
  "custom_workflows", "take_assemblies", "take_reviews",
];

/** These read as a log: newest first. Story tables stay in file order. */
const NEWEST_FIRST = new Set([
  "jobs", "cost_ledger", "chat_messages", "chat_threads",
  "bible_revisions", "take_reviews",
]);

const TABLE_LABEL: Record<string, string> = {
  jobs: "Jobs",
  cost_ledger: "Costs",
  chat_messages: "Messages",
  chat_threads: "Threads",
  projects: "Project",
  episodes: "Episodes",
  storyboards: "Storyboards",
  scenes: "Scenes",
  beats: "Beats",
  generation_blocks: "Blocks",
  block_takes: "Takes",
  assets: "Assets",
  bible_entries: "Bible",
  bible_assets: "Bible links",
  bible_revisions: "Bible revisions",
  timelines: "Timelines",
  tracks: "Tracks",
  clips: "Clips",
  timeline_markers: "Markers",
  collections: "Collections",
  collection_assets: "Collection links",
  voice_clones: "Voices",
  rag_documents: "Lore",
  rag_chunks: "Lore passages",
  custom_workflows: "Workflows",
  take_assemblies: "Assemblies",
  take_reviews: "Reviews",
  pending: "Waiting to sync",
};

const KIND_LABEL: Record<string, string> = {
  video: "Video",
  image: "Still",
  image_gen: "Image",
  orbit_sheet: "Sheet",
  audio: "Dialogue",
  compose: "Episode render",
  asset_ingest: "Ingest",
  master_pass: "Master",
  llm_task: "Director task",
  api_generate: "API generation",
  embed: "Embedding",
  tl_render: "Timeline render",
  animatic_render: "Animatic",
  clip_render: "Clip render",
};

type Row = Record<string, unknown>;

function asRow(v: unknown): Row | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Row : null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function clip(s: string, n = 140): string {
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  return `${t.slice(0, n - 1).trimEnd()}…`;
}

function labelOf(table: string): string {
  return TABLE_LABEL[table] ?? table.replace(/_/g, " ");
}

function toneOf(status: string): LogItem["tone"] {
  const s = status.toLowerCase();
  if (s === "error" || s === "failed" || s === "cancelled" || s === "canceled") return "bad";
  if (s === "done" || s === "generated" || s === "kept" || s === "confirmed") return "ok";
  if (s === "running" || s === "queued" || s === "generating") return "live";
  return "neutral";
}

function whenOf(row: Row): string | null {
  for (const k of ["occurred_at", "updated_at", "created_at"]) {
    const s = str(row[k]);
    if (s) return s;
  }
  return null;
}

/** A provider error often arrives as `anthropic 404: {"error":{"message":…}}`.
 *  The message is the event; the envelope is not. */
function messageIn(v: unknown): string {
  const row = asRow(v);
  if (!row) return "";
  const direct = str(row.message);
  if (direct) return direct;
  if (row.error) return messageIn(row.error) || str(row.error);
  return "";
}

export function readableError(raw: unknown): string {
  const s = str(raw);
  if (!s) return "";
  const i = s.indexOf("{");
  if (i >= 0) {
    try {
      const msg = messageIn(JSON.parse(s.slice(i)));
      if (msg) {
        const prefix = s.slice(0, i).replace(/[:\s-]+$/, "").trim();
        return clip(prefix ? `${prefix}: ${msg}` : msg);
      }
    } catch { /* the brace was prose, not a body */ }
  }
  return clip(s);
}

function fileName(key: string): string {
  const parts = key.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function prose(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => {
    const row = asRow(b);
    if (!row) return "";
    if (str(row.text)) return str(row.text);
    if (row.type === "tool_use" && str(row.name)) return str(row.name);
    return "";
  }).filter(Boolean).join(" ");
}

function join(parts: string[]): string {
  return parts.filter(Boolean).join(" · ");
}

function ordinal(row: Row, word: string): string {
  return typeof row.idx === "number" ? `${word} ${row.idx + 1}` : word;
}

function jobItem(row: Row, i: number): LogItem {
  const kind = str(row.kind) || "job";
  const status = str(row.status);
  const name = KIND_LABEL[kind] ?? kind.replace(/_/g, " ");
  const payload = asRow(row.payload);
  const detail = readableError(row.error_msg)
    || clip(str(row.progress_note))
    || (payload ? clip(str(payload.label) || str(payload.task) || str(payload.prompt)) : "");
  return {
    key: `jobs:${str(row.id) || i}`,
    title: status ? `${name} · ${status}` : name,
    detail,
    when: whenOf(row),
    tone: toneOf(status),
  };
}

function itemFor(table: string, row: Row, i: number): LogItem {
  const id = str(row.id) || `${i}`;
  const when = whenOf(row);
  const status = str(row.status);
  const base = { key: `${table}:${id}`, when, tone: toneOf(status) };

  if (table === "jobs") return jobItem(row, i);
  if (table === "assets") {
    const file = fileName(str(row.b2_key));
    const kind = str(row.kind) || "file";
    return { ...base, title: file || kind, detail: join([str(row.origin), file ? kind : ""]) };
  }
  if (table === "beats") {
    return { ...base, title: ordinal(row, "Beat"), detail: clip(str(row.action) || str(row.camera)) };
  }
  if (table === "scenes") {
    const slug = str(row.slug).replace(/_/g, " ");
    return {
      ...base,
      title: slug || ordinal(row, "Scene"),
      detail: clip(str(row.scene_prompt) || status),
    };
  }
  if (table === "bible_entries") {
    return {
      ...base,
      title: str(row.name) || "Entry",
      detail: clip(str(row.summary) || str(row.identity_line) || join([str(row.kind), status])),
    };
  }
  if (table === "bible_assets") {
    return {
      ...base,
      key: `bible_assets:${str(row.entry_id)}:${str(row.asset_id)}:${i}`,
      title: str(row.role) || "Link",
      detail: join([str(row.role) && "bible link", typeof row.slot === "number" ? `slot ${row.slot}` : ""]),
    };
  }
  if (table === "chat_messages") {
    const role = str(row.role);
    const title = role === "user" ? "You" : role === "assistant" ? "Director" : (role || "Message");
    return { ...base, title, detail: clip(prose(row.content)) };
  }
  if (table === "chat_threads") {
    return { ...base, title: clip(str(row.title), 80) || "Thread", detail: join([str(row.kind), str(row.backend)]) };
  }
  if (table === "cost_ledger") {
    const note = str(row.note);
    const usd = typeof row.amount_usd === "number" ? money(row.amount_usd) : "";
    return {
      ...base,
      title: note ? clip(note, 80) : (join([str(row.category), str(row.provider)]) || "Cost"),
      detail: join([usd, str(row.provider), str(row.unit) && typeof row.quantity === "number"
        ? `${Number(row.quantity).toLocaleString()} ${str(row.unit)}` : ""]),
    };
  }
  if (table === "projects") {
    return { ...base, title: str(row.title) || "Project", detail: join([str(row.medium), str(row.style), status]) };
  }
  if (table === "episodes") {
    return { ...base, title: join([str(row.code), str(row.title)]) || "Episode", detail: status };
  }
  if (table === "generation_blocks") {
    return { ...base, title: ordinal(row, "Block"), detail: join([status, str(row.mode)]) };
  }
  if (table === "block_takes") {
    return { ...base, title: str(row.kind) || "Take", detail: join([str(row.state), status]) };
  }
  if (table === "tracks") {
    return { ...base, title: str(row.name) || ordinal(row, "Track"), detail: join([str(row.kind), row.muted === true ? "muted" : ""]) };
  }
  if (table === "timelines") {
    const size = typeof row.width === "number" && typeof row.height === "number" ? `${row.width}×${row.height}` : "";
    return { ...base, title: str(row.name) || "Timeline", detail: join([size, typeof row.fps === "number" ? `${row.fps} fps` : ""]) };
  }
  const named = str(row.name) || str(row.title) || str(row.slug) || str(row.label);
  return {
    ...base,
    title: named || (typeof row.idx === "number" ? ordinal(row, labelOf(table)) : labelOf(table)),
    detail: clip(status || str(row.kind) || str(row.note) || str(row.action)),
  };
}

function money(n: number): string {
  const abs = Math.abs(n);
  const digits = abs !== 0 && abs < 0.01 ? 4 : 2;
  return `$${n.toFixed(digits)}`;
}

function pendingItem(row: Row, i: number): LogItem {
  const op = str(row.op);
  const table = str(row.table);
  const pk = str(row.pk).split("\u0000")[0] ?? "";
  return {
    key: `pending:${i}:${table}:${pk}`,
    title: `${op === "delete" ? "Removed" : "Saved"} ${labelOf(table).toLowerCase()}`,
    detail: pk.length > 12 ? `${pk.slice(0, 8)}…` : pk,
    when: null,
    tone: op === "delete" ? "bad" : "neutral",
  };
}

function section(id: string, rows: LogItem[], newest: boolean): LogSection {
  const ordered = newest
    ? [...rows].sort((a, b) => (b.when ?? "").localeCompare(a.when ?? ""))
    : rows;
  return { id, label: labelOf(id), total: ordered.length, items: ordered.slice(0, CAP) };
}

/** Rows of a project snapshot, as list items. Anything that is not a snapshot
 *  comes back unreadable so the panel can say so instead of printing it. */
export function projectLog(snapshot: unknown): ProjectLog {
  const snap = asRow(snapshot);
  const tables = snap ? asRow(snap.tables) : null;
  if (!snap || !tables) return { readable: false, sections: [] };

  const sections: LogSection[] = [];
  const seen = new Set<string>();
  const take = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const raw = tables[id];
    if (!Array.isArray(raw) || raw.length === 0) return;
    const items: LogItem[] = [];
    raw.forEach((row, i) => {
      const r = asRow(row);
      if (r) items.push(itemFor(id, r, i));
    });
    if (items.length) sections.push(section(id, items, NEWEST_FIRST.has(id)));
  };

  for (const id of SECTION_ORDER) take(id);
  for (const id of Object.keys(tables)) take(id);

  if (Array.isArray(snap.pending) && snap.pending.length) {
    const items: LogItem[] = [];
    snap.pending.forEach((row, i) => {
      const r = asRow(row);
      if (r) items.push(pendingItem(r, i));
    });
    if (items.length) sections.push(section("pending", items, false));
  }

  return { readable: true, sections };
}
