// What a downloaded LoRA IS, read off its safetensors header.
//
// THE STUDIO DID THIS BY HAND. Every compatibility fact about an adapter that
// matters here was found by a ranged read of its header before anyone rendered
// with it: that a table-trained H3 adapter carries 8-wide `adaln_proj` tensors
// H3's full layout cannot take (50 of 516 skipped), that a two-file adapter's
// motion half is a LoKr whose Kronecker product reconstructs `qkv_proj`
// exactly, that another ships kohya naming, that an Anima v1 adapter
// addresses 28 blocks and lands on the wrong
// layers of the 40-block 2.9B model. A hub download skipped all of it, so the
// first anyone heard of a mismatch was a wall of `ERROR lora` in a render log
// — or, for the Anima case, nothing at all.
//
// So the header is read once the file is on disk (`lora_header` in Rust reads
// the header ONLY) and summarised here; the verdicts below decide whether the
// picker offers it, marks it `partial`, or refuses it with a sentence.
//
// ONE RULE ABOUT WHAT THIS MAY REFUSE ON: names and counts, never guessed
// hidden widths. A dimension heuristic reads a legitimate adapter for a model
// whose shapes nobody wrote down here as foreign; a block INDEX past a model's
// depth, or a PDD head bank, is a fact about the file.
//
// THE ADALN RULE HAS A PYTHON TWIN — `worker/lora_adaln.py`'s `adaln_modules`
// decides the same width at render time, and both are pinned against
// `__fixtures__/lora_headers.json`. A disagreement is a picker saying "fits"
// over a render that drops fifty tensors.

export interface HeaderTensor { name: string; dtype: string; shape: number[] }
export interface LoraHeaderInfo {
  size: number;
  tensors: HeaderTensor[];
  metadata: Record<string, unknown>;
}

export const FULL_WIDTH = 2688;
export const TABLE_WIDTH = 8;
export const PROBE_VERSION = 1;

/** Every A/B spelling ComfyUI's LoRA loader accepts, as (up, down) suffixes
 *  after the module prefix — the same table as `lora_adaln.PAIR_SUFFIXES`. */
const PAIR_SUFFIXES: [string, string][] = [
  [".lora_up.weight", ".lora_down.weight"],
  ["_lora.up.weight", "_lora.down.weight"],
  [".lora_B.weight", ".lora_A.weight"],
  [".lora.up.weight", ".lora.down.weight"],
  [".lora_B.default.weight", ".lora_A.default.weight"],
  [".lora_linear_layer.up.weight", ".lora_linear_layer.down.weight"],
  [".lora_B", ".lora_A"],
];
const ADALN_PREFIX = /adaln_proj[._]linear$/;

export interface LoraProbe {
  v: number;
  /** bytes on disk when probed */
  size: number;
  tensors: number;
  /** the key spellings present: diffusers, kohya, peft, lokr, loha */
  naming: string[];
  ranks: number[];
  /** dora, locon-mid, full-diff, bias-diff — each a different loader path */
  formats: string[];
  /** H3's AdaLN: which input width the adapter was trained against */
  adaln: { width: number; layout: "table" | "full" | null; modules: number } | null;
  /** distinct block indices the adapter addresses */
  blocks: { count: number; max: number } | null;
  /** pdd-heads: a PDD distillation head bank, not an ordinary adapter */
  markers: string[];
  /** what the metadata says it was trained on, verbatim */
  base?: string;
}

interface Pair { prefix: string; down: HeaderTensor; up: HeaderTensor }

function pairs(tensors: HeaderTensor[]): Pair[] {
  const byName = new Map(tensors.map((t) => [t.name, t]));
  const seen = new Set<string>();
  const out: Pair[] = [];
  for (const t of tensors) {
    for (const [upS, downS] of PAIR_SUFFIXES) {
      if (!t.name.endsWith(upS)) continue;
      const prefix = t.name.slice(0, -upS.length);
      const down = byName.get(prefix + downS);
      if (!down || seen.has(prefix)) continue;
      seen.add(prefix);
      out.push({ prefix, down, up: t });
    }
  }
  return out;
}

/** The AdaLN input width an adapter was trained against, or null when it has
 *  no AdaLN LoRA. Throws on modules that disagree — a spliced or corrupt file. */
export function adalnWidth(tensors: HeaderTensor[]): number | null {
  const widths = new Set(pairs(tensors)
    .filter((p) => ADALN_PREFIX.test(p.prefix) && p.down.shape.length === 2)
    .map((p) => p.down.shape[1]));
  if (!widths.size) return null;
  if (widths.size > 1) throw new Error(`AdaLN modules disagree (${[...widths].join(", ")})`);
  return [...widths][0];
}

export function layoutForWidth(w: number): "table" | "full" | null {
  return w === FULL_WIDTH ? "full" : w === TABLE_WIDTH ? "table" : null;
}

const BLOCK = /(?:^|[._])blocks[._](\d+)(?=[._])/;

function baseHint(meta: Record<string, unknown>): string | undefined {
  for (const k of ["ss_base_model_version", "modelspec.architecture", "base_model",
                   "ss_sd_model_name", "baseModel"]) {
    const v = meta[k];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 120);
  }
  return undefined;
}

export function probeHeader(h: LoraHeaderInfo): LoraProbe {
  const ts = h.tensors;
  const names = ts.map((t) => t.name);
  const naming = new Set<string>();
  const formats = new Set<string>();
  const markers = new Set<string>();
  for (const n of names) {
    if (n.endsWith(".lora_A.weight") || n.endsWith(".lora_B.weight")) naming.add("diffusers");
    else if (n.endsWith(".lora_A.default.weight")) naming.add("peft");
    else if (n.endsWith(".lora_down.weight") || n.endsWith(".lora_up.weight")) naming.add("kohya");
    else if (n.endsWith(".lora_A") || n.endsWith(".lora_B")) naming.add("diffusers");
    if (/\.lokr_w[12](_[ab])?$/.test(n)) naming.add("lokr");
    if (/\.hada_w[12]_[ab]$/.test(n)) naming.add("loha");
    if (n.endsWith(".dora_scale") || n.includes("lora_magnitude_vector")) formats.add("dora");
    if (n.endsWith(".lora_mid.weight")) formats.add("locon-mid");
    if (n.endsWith(".diff")) formats.add("full-diff");
    if (n.endsWith(".diff_b")) formats.add("bias-diff");
  }
  // A PDD distillation ships a head bank (`proj_out` / `audio_proj_out` with a
  // leading 32) beside its trunk LoRA; a plain loader drops the heads.
  for (const t of ts) {
    if (/(^|\.)(audio_)?proj_out\.weight$/.test(t.name) && t.shape[0] === 32) markers.add("pdd-heads");
  }
  const ranks = [...new Set(pairs(ts).map((p) => p.down.shape[0]).filter(Number.isFinite))]
    .sort((a, b) => a - b);
  let adaln: LoraProbe["adaln"] = null;
  try {
    const w = adalnWidth(ts);
    if (w != null) {
      adaln = {
        width: w, layout: layoutForWidth(w),
        modules: pairs(ts).filter((p) => ADALN_PREFIX.test(p.prefix)).length,
      };
    }
  } catch {
    adaln = { width: -1, layout: null, modules: 0 };
  }
  const idx = new Set<number>();
  for (const n of names) {
    const m = BLOCK.exec(n);
    if (m) idx.add(Number(m[1]));
  }
  return {
    v: PROBE_VERSION,
    size: h.size,
    tensors: ts.length,
    naming: [...naming].sort(),
    ranks,
    formats: [...formats].sort(),
    adaln,
    blocks: idx.size ? { count: idx.size, max: Math.max(...idx) } : null,
    markers: [...markers].sort(),
    ...(baseHint(h.metadata ?? {}) ? { base: baseHint(h.metadata ?? {}) } : {}),
  };
}

/* ── verdicts ────────────────────────────────────────────────────────────── */

export type VerdictLevel = "ok" | "warn" | "partial" | "refuse";
export interface Verdict { level: VerdictLevel; why?: string }

const RANK: Record<VerdictLevel, number> = { ok: 0, warn: 1, partial: 2, refuse: 3 };
export const worst = (...vs: Verdict[]): Verdict =>
  vs.reduce((a, b) => (RANK[b.level] > RANK[a.level] ? b : a), { level: "ok" } as Verdict);

/**
 * Depth, measured off the checkpoints' own headers: H3 has 50 blocks (both
 * layouts); Anima 2.9B is Anima v1's 28 deep-copied out to 40. A family not
 * listed is not checked — "unknown" is not "wrong".
 */
const DEPTH: Record<string, number> = { "minimax-h3": 50, anima: 40 };

/** What the adapter's own file says about the FAMILY it is registered for,
 *  independent of which rung renders it. */
export function familyVerdict(p: LoraProbe, familyId: string): Verdict {
  if (!p.naming.length && !p.formats.includes("full-diff")) {
    return { level: "refuse", why: "no LoRA tensors in this file — it is not an adapter "
      + "(a checkpoint or an embedding filed under LoRAs?)" };
  }
  if (p.markers.includes("pdd-heads")) {
    return { level: "refuse", why: "a PDD distillation pack, not an ordinary LoRA — a LoRA "
      + "loader drops its interval heads; it belongs with the PDD accelerator, not this list" };
  }
  const depth = DEPTH[familyId];
  const vs: Verdict[] = [];
  if (depth && p.blocks) {
    if (familyId === "anima" && p.blocks.count === 28 && p.blocks.max === 27
        && !/2\.9|40/.test(p.base ?? "")) {
      return { level: "refuse", why: "an Anima v1 adapter (28 blocks). Anima 2.9B expanded "
        + "those to 40 by inserting new ones, so every block past the second lands on a "
        + "different layer — it loads without an error and styles the wrong layers" };
    }
    if (p.blocks.max >= depth) {
      vs.push({ level: "partial", why: `it addresses block ${p.blocks.max} and this model has `
        + `${depth} — those tensors match nothing and are skipped` });
    }
  }
  if (p.formats.includes("dora") && familyId === "minimax-h3") {
    vs.push({ level: "warn", why: "a DoRA adapter — untested on H3's int8 rungs; check the "
      + "render log for `ERROR lora`" });
  }
  if (p.adaln?.width === -1) {
    vs.push({ level: "partial", why: "its AdaLN modules disagree about their input width — "
      + "a spliced or damaged file" });
  }
  return worst(...vs);
}

/** What happens to the AdaLN part on ONE rung (H3 only: `EngineVariant.adaln`). */
export function rungVerdict(p: LoraProbe, layout: "table" | "full" | undefined,
                            canConvert: boolean): Verdict {
  if (!p.adaln || !layout || p.adaln.width === -1) return { level: "ok" };
  if (p.adaln.layout === layout) return { level: "ok" };
  const n = p.adaln.modules;
  if (p.adaln.layout === null) {
    return { level: "partial", why: `its ${n} AdaLN module(s) read a ${p.adaln.width}-wide `
      + `input, which is neither H3 layout — they are skipped` };
  }
  const was = p.adaln.layout === "table" ? "the pruned (table)" : "the full";
  const is = layout === "table" ? "the pruned table" : "the full embedding";
  if (canConvert) {
    return { level: "warn", why: `trained on ${was} AdaLN layout; this rung reads ${is}, so `
      + `its ${n} AdaLN module(s) are converted once on first use — exactly, not approximated` };
  }
  return { level: "partial", why: `trained on ${was} AdaLN layout; this rung reads ${is}, so `
    + `its ${n} AdaLN module(s) are skipped. Converting it needs the local engine and the `
    + `H3 PDD node pack` };
}

/** One line for a card: what the header says, in the words the studio uses. */
export function describeProbe(p: LoraProbe): string {
  const bits: string[] = [];
  if (p.naming.length) bits.push(p.naming.join("+"));
  if (p.ranks.length) bits.push(`rank ${p.ranks.length === 1 ? p.ranks[0] : `${p.ranks[0]}–${p.ranks[p.ranks.length - 1]}`}`);
  if (p.adaln) {
    bits.push(p.adaln.layout ? `AdaLN ${p.adaln.layout === "table" ? "pruned/table" : "full"}`
      : `AdaLN ${p.adaln.width}-wide`);
  }
  if (p.blocks) bits.push(`${p.blocks.count} block${p.blocks.count === 1 ? "" : "s"}`);
  for (const f of p.formats) if (f !== "bias-diff") bits.push(f);
  bits.push(`${p.tensors} tensors`);
  return bits.join(" · ");
}

/** A stored probe is JSON a previous version wrote: accept only what parses. */
export function sanitiseProbe(raw: unknown): LoraProbe | undefined {
  const p = raw as Partial<LoraProbe> | null;
  if (!p || typeof p !== "object" || p.v !== PROBE_VERSION) return undefined;
  if (!Number.isFinite(p.size) || !Number.isFinite(p.tensors)) return undefined;
  const strs = (a: unknown) => (Array.isArray(a) ? a.filter((x) => typeof x === "string") : []);
  const adaln = p.adaln && typeof p.adaln === "object" && Number.isFinite(p.adaln.width)
    ? { width: Number(p.adaln.width), layout: p.adaln.layout === "table" || p.adaln.layout === "full"
          ? p.adaln.layout : null, modules: Number(p.adaln.modules) || 0 }
    : null;
  const blocks = p.blocks && Number.isFinite(p.blocks.count) && Number.isFinite(p.blocks.max)
    ? { count: Number(p.blocks.count), max: Number(p.blocks.max) } : null;
  return {
    v: PROBE_VERSION, size: Number(p.size), tensors: Number(p.tensors),
    naming: strs(p.naming), ranks: Array.isArray(p.ranks) ? p.ranks.filter(Number.isFinite) : [],
    formats: strs(p.formats), adaln, blocks, markers: strs(p.markers),
    ...(typeof p.base === "string" ? { base: p.base } : {}),
  };
}
