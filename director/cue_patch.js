// A cue sheet EDIT (COSTU-59), in plain JS — the one implementation the
// browser (src/lib/cueSheet.ts re-exports it) and the Director's own tools
// (director/tools.js, which Vercel loads and which can resolve none of src/lib)
// share. The sheet lives on `storyboards.audio_meta.cue_sheet`, and everything
// that DECIDES it — derivation, render plans, placement, the mix check — is the
// worker's (worker/cue_sheet.py). What an edit does has rules that are not
// cosmetic: intensity 0 IS silence, a keep-policy ambience cue is carried by the
// take's own sound, editing a derived cue makes it the editor's so a later
// derivation will not write over it. So `applyCuePatch` / `upsertTheme` are
// TRANSCRIPTIONS of `apply_patch` / `upsert_theme`, pinned case for case by
// fixtures the real Python writes (scripts/gen_cue_patch_golden.py ->
// src/lib/__fixtures__/cue_patch_golden.json and cue_theme_golden.json).

export const KINDS = ["music", "ambience", "sfx", "silence"];
export const TRANSITIONS = ["cut", "crossfade", "ring_out"];
export const POLICIES = ["keep", "sweeten", "replace"];
export const BACKEND_IDS = ["ace-step", "music3", "stable-audio", "mmaudio", "yue2", "import"];
/** A sheet written before YuE2 could render names its placeholder slot this way. */
export const LEGACY_BACKENDS = { "yue2-eval": "yue2" };
/** Backends that render only on the user's own machine (the worker enforces it).
 *  Empty since 2026-10-20: YuE2, the one entry it had, is licensed for the cloud. */
export const LOCAL_ONLY_BACKENDS = [];
export const SOURCES = ["derived", "user", "director"];
export const MAX_INTENSITY = 5;
export const HISTORY_KEEP = 12;
export const DEFAULT_BACKEND = { music: "ace-step", ambience: "stable-audio", sfx: "stable-audio" };
export const EDITABLE = ["kind", "purpose", "theme_id", "intensity", "prompt", "backend",
  "fade_in_ms", "fade_out_ms", "transition", "duck", "native_audio_policy", "locked",
  "start_ms", "end_ms", "asset_id", "scene_slug", "reviewed", "abc"];
/** A cue's own YuE2 score. Its line breaks ARE the format — never collapsed. */
export const ABC_MAX = 16000;

function abcText(v) {
  const s = (v === null || v === undefined ? "" : String(v)).replace(/\r\n/g, "\n")
    .split("\n").map((l) => l.replace(/\s+$/, "")).join("\n").trim();
  return s ? s.slice(0, ABC_MAX) + "\n" : null;
}

const has = (xs, v) => typeof v === "string" && xs.includes(v);

/** Python's `_int`: a bool is not a number, NaN/inf fall back, then truncate. */
function toInt(v, dflt = 0) {
  if (typeof v === "boolean") return dflt;
  const f = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(f)) return dflt;
  return Math.trunc(f);
}
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
/** Python's `_str`: whitespace collapsed, then capped. */
function str(v, cap) {
  const s = v === null || v === undefined ? "" : String(v).split(/\s+/).filter(Boolean).join(" ");
  return cap ? s.slice(0, cap) : s;
}

/** A caller's edit, made safe: unknown keys dropped, enums checked, numbers
 *  clamped. -> [clean, errors] */
export function normalizeCuePatch(patch) {
  const clean = {}; const errors = [];
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (!EDITABLE.includes(k)) continue;
    if (k === "kind") {
      if (has(KINDS, v)) clean[k] = v; else errors.push(`kind must be one of ${KINDS.join(", ")}`);
    } else if (k === "backend") {
      const b = typeof v === "string" ? (LEGACY_BACKENDS[v] ?? v) : v;
      if (has(BACKEND_IDS, b)) clean[k] = b;
      else errors.push(`backend must be one of ${BACKEND_IDS.join(", ")}`);
    } else if (k === "transition") {
      if (has(TRANSITIONS, v)) clean[k] = v;
      else errors.push(`transition must be one of ${TRANSITIONS.join(", ")}`);
    } else if (k === "native_audio_policy") {
      if (has(POLICIES, v)) clean[k] = v;
      else errors.push(`native_audio_policy must be one of ${POLICIES.join(", ")}`);
    } else if (k === "intensity") {
      clean[k] = clamp(toInt(v, 3), 0, MAX_INTENSITY);
    } else if (k === "fade_in_ms" || k === "fade_out_ms") {
      clean[k] = clamp(toInt(v), 0, 30000);
    } else if (k === "start_ms" || k === "end_ms") {
      clean[k] = Math.max(0, toInt(v));
    } else if (k === "duck" || k === "locked" || k === "reviewed") {
      clean[k] = Boolean(v);
    } else if (k === "purpose") {
      clean[k] = str(v, 240);
    } else if (k === "prompt") {
      clean[k] = str(v, 600) || null;
    } else if (k === "theme_id" || k === "asset_id" || k === "scene_slug") {
      clean[k] = str(v, 80) || null;
    } else if (k === "abc") {
      clean[k] = abcText(v);
    }
  }
  return [clean, errors];
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** One edit to one cue -> [cue, errors]. On an error the ORIGINAL cue comes back. */
/** What a cue's render is MADE from (cue_sheet.RENDER_INPUTS): a change restores its attempts. */
export const RENDER_INPUTS = ["abc", "prompt", "backend", "theme_id"];

export function applyCuePatch(cue, patch, opts = {}) {
  const by = opts.by ?? "user"; const now = opts.now ?? "";
  const [clean, errors] = normalizeCuePatch(patch);
  if (errors.length) return [cue, errors];
  const c = { ...cue };
  const changed = {};
  const reviewed = clean.reviewed; delete clean.reviewed;
  if (reviewed && c.needs_review) {
    changed.needs_review = { from: c.needs_review, to: null };
    c.needs_review = null;
  }
  for (const [k, v] of Object.entries(clean)) {
    if (!same(c[k], v)) { changed[k] = { from: c[k] ?? null, to: v }; c[k] = v; }
  }
  if (!Object.keys(changed).length) return [c, []];
  if ("start_ms" in changed || "end_ms" in changed) {
    if (c.end_ms <= c.start_ms) return [cue, ["end_ms must be after start_ms"]];
    const a = c.anchor;
    if (a) c.anchor = { ...a, offset_ms: c.start_ms - toInt(a.base_ms) };
  }
  if ("kind" in changed) {
    if (c.kind === "silence") { c.status = "silent"; c.backend = null; }
    else if (c.status === "silent") {
      c.status = "planned";
      c.backend = c.backend || DEFAULT_BACKEND[c.kind] || null;
    }
  }
  if ("intensity" in changed && (c.kind === "music" || c.kind === "silence")) {
    if (c.intensity === 0 && c.kind === "music") { c.kind = "silence"; c.status = "silent"; }
    else if (c.intensity > 0 && c.kind === "silence") {
      c.kind = "music"; c.status = "planned";
      c.backend = c.backend || DEFAULT_BACKEND.music;
      c.theme_id = c.theme_id || "main";
    }
  }
  if ("native_audio_policy" in changed && (c.kind === "ambience" || c.kind === "sfx")) {
    if (c.native_audio_policy === "keep" && c.status === "planned") c.status = "native";
    else if (c.native_audio_policy !== "keep" && c.status === "native") c.status = "planned";
  }
  if ("asset_id" in changed) {
    c.status = c.asset_id ? "rendered" : "planned";
    if (c.asset_id && !("backend" in clean) && c.backend !== "import") c.backend = "import";
  }
  if ("backend" in changed && c.status === "unavailable") c.status = "planned";
  // MAX_ATTEMPTS says "change something before trying again": a new score, caption, backend or
  // theme IS that change (apply_patch's RENDER_INPUTS; Undertow EP01's PYLON_CROWN revision).
  if (RENDER_INPUTS.some((k) => k in changed) && toInt(c.attempts)) c.attempts = 0;
  if (c.source === "derived") c.source = has(SOURCES, by) ? by : "user";
  c.needs_review = ("start_ms" in changed || "end_ms" in changed) ? null : (c.needs_review ?? null);
  const hist = [...(c.history ?? [])];
  hist.push({ at: now, by, changed: Object.keys(changed).sort() });
  c.history = hist.slice(-HISTORY_KEEP);
  return [c, []];
}

/** Replace one cue in a sheet, immutably. */
export function withCue(sheet, cue) {
  return { ...sheet, cues: (sheet.cues ?? []).map((x) => (x.id === cue.id ? cue : x)) };
}

/** A motif's harmony: up to 8 chord names (or romans), one per motif bar. */
function chords(v) {
  const items = Array.isArray(v) ? v : String(v || "").replace(/\|/g, ",").split(",");
  const out = items.map((x) => str(x, 16)).filter((x) => str(x)).slice(0, 8);
  return out.length ? out : null;
}

function instrumentation(v) {
  const items = Array.isArray(v) ? v : String(v || "").split(",");
  return items.map((x) => str(x, 40)).filter((x) => str(x)).slice(0, 6);
}

/** A theme's tempo: 30-220, or null when none is given (`_bpm`). */
function bpm(v) {
  const b = toInt(v);
  return b > 0 ? clamp(b, 30, 220) : null;
}

/** Add or edit one theme -> [themes, error]. `upsert_theme`'s twin. */
export function upsertTheme(themes, theme, opts = {}) {
  const by = opts.by ?? "user";
  const t0 = theme ?? {};
  const tid = str(t0.id, 40);
  if (!tid) return [themes, "a theme needs an id"];
  const src = has(SOURCES, by) ? by : "user";
  let found = false;
  const out = (themes ?? []).map((t) => {
    if (t.id !== tid) return t;
    found = true;
    const n = { ...t };
    for (const k of ["name", "description", "idiom", "key"]) {
      if (k in t0) n[k] = str(t0[k], 240) || null;
    }
    if ("motif_abc" in t0) n.motif_abc = str(t0.motif_abc, 400) || null;
    if ("bpm" in t0) n.bpm = bpm(t0.bpm);
    if ("motif_chords" in t0) n.motif_chords = chords(t0.motif_chords);
    if ("instrumentation" in t0) n.instrumentation = instrumentation(t0.instrumentation);
    n.source = src;
    return n;
  });
  if (!found) {
    out.push({ id: tid, name: str(t0.name, 80) || tid,
               description: str(t0.description, 240),
               idiom: str(t0.idiom, 80),
               key: str(t0.key, 24) || null,
               bpm: bpm(t0.bpm),
               instrumentation: instrumentation(t0.instrumentation || []),
               motif_abc: str(t0.motif_abc, 400) || null,
               motif_chords: chords(t0.motif_chords),
               source: src });
  }
  return [out, null];
}

/* ── which cues a render pass would queue ─────────────────────────────── */

/** The worker refuses a cue past this many render attempts (MAX_ATTEMPTS). */
export const MAX_ATTEMPTS = 3;
/** The job each backend renders through (null: attached, never rendered) —
 *  BACKENDS[b].job in the worker, pinned by cue_render_golden.json. */
export const RENDER_JOB = { "ace-step": "music_gen", music3: "music_gen",
                            "stable-audio": "sfx_gen", mmaudio: "v2a_gen", yue2: "music_gen",
                            import: null };
const RENDERS = Object.fromEntries(Object.entries(RENDER_JOB).map(([k, v]) => [k, !!v]));

/**
 * Which cues `cue_sheet` op render would queue, and which it would skip —
 * render_plan's SELECTION (the ids; the worker adds lengths, pads and GPU
 * estimates), for a Director dry run and the MCP's quote. Pinned to the Python
 * by src/lib/__fixtures__/cue_render_golden.json. `localOk`: the renderer is
 * the user's own machine (or carries the owner's override), so a local-only
 * backend is renderable.
 */
export function renderCandidates(sheet, cueIds = null, opts = {}) {
  const want = cueIds && cueIds.length ? new Set(cueIds) : null;
  const todo = []; const skipped = [];
  for (const c of sheet?.cues ?? []) {
    if (want && !want.has(c.id)) continue;
    const st = c.status;
    if (c.kind === "silence") { if (want) skipped.push(c.id); continue; }
    if (st === "queued") { skipped.push(c.id); continue; }
    if ((st === "rendered" || st === "placed") && !want) continue;
    if (st === "failed" && !opts.retryFailed && !want) { skipped.push(c.id); continue; }
    if (st === "native") { if (want) skipped.push(c.id); continue; }
    const be = c.backend || "";
    if (!(be in RENDERS) || (LOCAL_ONLY_BACKENDS.includes(be) && !opts.localOk)) {
      skipped.push(c.id); continue;
    }
    if (!RENDERS[be]) { skipped.push(c.id); continue; }
    if (toInt(c.attempts) >= MAX_ATTEMPTS) { skipped.push(c.id); continue; }
    todo.push(c.id);
  }
  return { todo, skipped };
}
