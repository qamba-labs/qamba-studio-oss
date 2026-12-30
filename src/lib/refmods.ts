// H3 reference modules, as the browser decides them (COSTU-25).
//
// The worker builds a module (worker/handlers/refmods.py) and re-validates the
// source set itself, because a job row is JSON anyone signed in can write. This
// is the SAME validation run before any GPU time is spent, so the guided flow
// refuses a sheet grid, a binned picture or a token budget overflow on screen
// instead of in a failed job. A transcription of worker/refmods.py, pinned case
// by case by a fixture the real Python writes (scripts/gen_refmod_golden.py ->
// __fixtures__/refmod_golden.json).
import type { EngineStatus } from "./desktop.ts";

export const MODES = { full: "encode", compressed: "training" } as const;
export type RefModMode = keyof typeof MODES;
export const DEFAULT_MODE: RefModMode = "full";
export const MAX_SOURCES = 16;
export const MIN_SHORT_EDGE = 256;
export const DEFAULT_RESOLUTION = 1024;
export const MAX_TOKENS = 5120;
export const LOADER_SLOTS = 8;
const H3_SPATIAL = 16;
export const SHEET_ROLES = ["turnaround", "coverage"];
const CHAR_ROLES = ["face", "full_body", "side", "outfit", "ref"];
const ENV_ROLES = ["master", "alt_angle", "detail", "atmosphere", "ref"];

export interface RefModule {
  name: string; label?: string; asset_id?: string; b2_key?: string;
  mode?: RefModMode; tokens?: number; frames?: number; bytes?: number;
  sources?: string[]; preview_key?: string | null; preview_asset_id?: string | null;
  created_at?: string; active?: boolean; strength?: number; copies?: number;
  ref_resolution?: number; seconds?: number;
}

export interface SourceAsset {
  id: string; kind?: string; b2_key?: string; project_id?: string | null;
  width?: number | null; height?: number | null; deleted_at?: string | null;
}

/** What a build loads besides the pictures: the node pack and H3's video VAE. */
export const REFMOD_PACK = "ComfyUI-MiniMaxH3Mod";
export const REFMOD_VAE = "minimax_h3_video_vae_fp16.safetensors";

/** What this computer still lacks to build a module for a project stored on it,
 *  with where to get it — or null when nothing is missing. The engine window has
 *  every fix named here. A machine nobody has asked yet (`null`) blocks nothing:
 *  the job checks again and says the same. */
export function missingHere(s: Pick<EngineStatus,
  "installed" | "planner" | "models_linked" | "nodes" | "nodes_broken" | "files"> | null): string | null {
  if (!s) return null;
  if (!s.installed && !s.models_linked) {
    return "Building a module needs the render engine. Install it in the engine window.";
  }
  if (!s.planner) {
    return "Building a module needs the studio's own Python. Get it in the engine window, under Utilities only.";
  }
  if (!s.nodes.includes(REFMOD_PACK)) {
    if (s.models_linked) {
      return `Your own ComfyUI does not have the node pack ${REFMOD_PACK}. Add it there and restart ComfyUI, `
        + "or switch back to the studio's engine in the engine window.";
    }
    return s.nodes_broken?.includes(REFMOD_PACK)
      ? `The node pack ${REFMOD_PACK} would not install. Reinstall the engine in the engine window.`
      : `This engine does not have the node pack ${REFMOD_PACK} yet. Update the engine in the engine window.`;
  }
  if (!s.files.includes(REFMOD_VAE)) {
    return "MiniMax H3's video VAE is not on this computer. Download MiniMax H3 in the engine window, which brings it.";
  }
  return null;
}

export function slug(name: string): string {
  const s = String(name ?? "").trim().toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  return (s || "refmod").slice(0, 48);
}

const snap32 = (v: number) => Math.max(32, Math.floor(v / 32) * 32);

export function encodeDims(w?: number | null, h?: number | null,
                           refResolution = DEFAULT_RESOLUTION): [number, number] | null {
  const W = Math.trunc(Number(w) || 0), H = Math.trunc(Number(h) || 0);
  if (W <= 0 || H <= 0) return null;
  const scale = Math.min(1, refResolution / Math.min(W, H));
  return [snap32(W * scale), snap32(H * scale)];
}

/** Python's round(): half to even, which the compressed grid's rounding uses. */
function pyRound(x: number): number {
  const f = Math.floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

export function tokensFor(w?: number | null, h?: number | null,
                          { mode = DEFAULT_MODE, refResolution = DEFAULT_RESOLUTION, pool = 16 }:
                          { mode?: RefModMode; refResolution?: number; pool?: number } = {}): number {
  if (mode === "compressed") {
    if (!w || !h) return Math.floor(pool / 2) ** 2;
    const long_ = Math.max(pool, 2);
    const short_ = Math.max(2, pyRound(long_ * Math.min(w, h) / Math.max(w, h) / 2) * 2);
    return Math.floor(long_ / 2) * Math.floor(short_ / 2);
  }
  const d = encodeDims(w, h, refResolution);
  if (!d) return 0;
  const lw = Math.floor(d[0] / H3_SPATIAL), lh = Math.floor(d[1] / H3_SPATIAL);
  return Math.max(1, Math.floor(lw / 2)) * Math.max(1, Math.floor(lh / 2));
}

export function defaultSources(kind: string,
                               rows: { role: string; asset_id: string; slot?: number | null }[]) {
  const order = kind === "character" ? CHAR_ROLES : ENV_ROLES;
  const live = (rows ?? []).filter((r) => Number(r.slot ?? 0) < 90);
  const out: typeof live = []; const seen = new Set<string>();
  for (const role of order) {
    for (const r of live.filter((x) => x.role === role)
      .sort((a, b) => Number(a.slot ?? 0) - Number(b.slot ?? 0))) {
      if (!seen.has(r.asset_id)) { seen.add(r.asset_id); out.push(r); }
    }
  }
  return out.slice(0, MAX_SOURCES);
}

export interface Validation {
  ok: boolean; problems: string[]; warnings: string[]; tokens: number;
  per_source: { id: string; tokens: number }[];
}

export function validateSources(assets: SourceAsset[], {
  projectId, mode = DEFAULT_MODE, refResolution = DEFAULT_RESOLUTION, pool = 16,
  allowSheets = false, roles = {}, maxTokens = MAX_TOKENS,
}: { projectId: string | null; mode?: string; refResolution?: number; pool?: number;
     allowSheets?: boolean; roles?: Record<string, string>; maxTokens?: number }): Validation {
  const problems: string[] = [], warnings: string[] = [], per: Validation["per_source"] = [];
  if (!assets.length) problems.push("pick at least one picture");
  if (assets.length > MAX_SOURCES) problems.push(`at most ${MAX_SOURCES} pictures in one module (got ${assets.length})`);
  if (!(mode in MODES)) problems.push(`mode must be one of ${Object.keys(MODES).join(", ")}`);
  const seen = new Set<string>(); let total = 0;
  for (const a of assets.slice(0, MAX_SOURCES)) {
    const label = a.b2_key || a.id;
    if (seen.has(a.id)) { problems.push(`${label}: listed twice`); continue; }
    seen.add(a.id);
    if (a.kind !== "image" && a.kind !== "frame") { problems.push(`${label}: not a picture (${a.kind})`); continue; }
    if (a.deleted_at) { problems.push(`${label}: is in the bin`); continue; }
    if (projectId && a.project_id && a.project_id !== projectId) { problems.push(`${label}: belongs to another project`); continue; }
    const w = a.width, h = a.height;
    if (w && h && Math.min(w, h) < MIN_SHORT_EDGE) {
      problems.push(`${label}: ${w}x${h} is under ${MIN_SHORT_EDGE}px on its short edge`); continue;
    }
    const role = roles[a.id];
    if (role && SHEET_ROLES.includes(role) && !allowSheets) {
      problems.push(`${label}: a ${role} sheet is a grid of views — encoded as one reference H3 is shown a grid; pick its single views instead`);
      continue;
    }
    const t = tokensFor(w, h, { mode: mode as RefModMode, refResolution, pool });
    if (!(w && h)) warnings.push(`${label}: size unknown — token cost estimated`);
    per.push({ id: a.id, tokens: t });
    total += t;
  }
  if (mode === "compressed" && pool < 32) {
    warnings.push("compressed modules keep colour and large structure and lose faces — use Full for a character's identity");
  }
  if (maxTokens && total > maxTokens) {
    problems.push(`${total} reference tokens is over the ${maxTokens} budget — drop a picture or lower the resolution`);
  }
  return { ok: !problems.length, problems, warnings, tokens: total, per_source: per };
}

/** Why a render cannot take a module — [] when it can. Twin of `compatibility`. */
export function compatibility(modelKey: string | null | undefined, mode: string,
                              { family = null, refine = null }:
                              { family?: string | null; refine?: unknown } = {}): string[] {
  const reasons: string[] = [];
  const fam = family ?? (String(modelKey ?? "").startsWith("minimax-h3") ? "minimax-h3" : null);
  if (fam !== "minimax-h3") reasons.push("reference modules are H3-only — this model is not an H3 row");
  if (mode !== "r2v" && mode !== "i2v") reasons.push(`'${mode}' is not a measured reference-module mode — use r2v (or i2v)`);
  if (refine) reasons.push("the refine pass has not been measured with reference modules — turn one off");
  return reasons;
}

export const activeModules = (doc: Record<string, unknown> | null | undefined): RefModule[] =>
  ((doc?.refmods as RefModule[] | undefined) ?? [])
    .filter((m) => m && m.active && m.name && m.b2_key);

export function withModule(doc: Record<string, unknown> | null | undefined,
                           name: string, patch: Partial<RefModule> | null): Record<string, unknown> {
  const mods = ((doc?.refmods as RefModule[] | undefined) ?? []).filter((m) => m && m.name);
  const next = patch === null ? mods.filter((m) => m.name !== name)
    : mods.map((m) => (m.name === name ? { ...m, ...patch } : m));
  return { ...(doc ?? {}), refmods: next };
}
