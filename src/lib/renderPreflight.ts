// Before a render is queued on THIS machine: will it fit, and if not, how
// long a clip would. The arithmetic is `memoryBudget.ts` (the pod's twin); this
// is the part that knows the desktop — which catalogue rung a model is and
// what the machine has.
//
// Download-time `fits()` asked this once per model, at one size. A render asks
// it again at ITS size, because the same rung that renders a 3-second 480p
// clip on a 16GB card runs out of memory on a 10-second 720p one — and the
// experimental 30-second passes raised the stakes. What it may say follows the
// catalogue's own rule: a MEASURED family may say "does not fit"; an estimated
// one may only warn.
import { FAMILIES, type ModelFamily, type ModelVariant } from "./engineCatalog.ts";
import { parseLocalId } from "./localModels.ts";
import { machineBudgetGb, machineRamGb, type HardwareProfile } from "./desktop.ts";
import {
  H3_CALIBRATION, PROFILES, footprint, judge, maxFrames, memoryNote, pixelFramesM, profileFor,
  type MemoryCheck, type MemoryProfile,
} from "./memoryBudget.ts";

export interface RenderShape {
  width: number;
  height: number;
  frames: number;
  images?: number;
  refVideoFrames?: number[];
}

export interface Preflight {
  check: MemoryCheck;
  /** The longest clip on this model's grid that fits without running near
   *  the ceiling, at this size — null when not even the shortest does. */
  maxFrames: number | null;
  grid: [number, number];
  note: string | null;
  family: ModelFamily;
  variant: ModelVariant;
}

const GRID: Record<MemoryProfile, [number, number]> = {
  h3: [17, 5], ltx: [8, 1], wan5b: [4, 1], wan14b: [4, 1], wan1b: [4, 1],
};
/** A render longer than this is not a single pass anyone should plan. */
const HI: Record<MemoryProfile, number> = { h3: 719, ltx: 481, wan5b: 241, wan14b: 241, wan1b: 241 };

const gb = (mb: number) => mb / 1024;

/** What a rung holds when fully resident, and the slice it keeps on the card
 *  while streaming the rest. For H3 the slice is DERIVED from a measurement:
 *  the rung's `vram_gb` is the smallest card the benchmark clip rendered on,
 *  so the floor less that clip's activations is what stayed resident. For
 *  every other family it is a share of the working set, and says so. */
export function weightsOf(family: ModelFamily, variant: ModelVariant, profile: MemoryProfile) {
  const files = [...(variant.files ?? []), ...(family.shared ?? [])];
  const resident = gb(files.reduce((s, f) => s + (f.size_mb ?? 0), 0));
  let slice: number;
  if (profile === "h3") {
    const c = H3_CALIBRATION;
    const act = PROFILES.h3.act * pixelFramesM("h3", c.width, c.height, c.frames);
    slice = Math.max(1, variant.vram_gb - act);
  } else {
    slice = Math.max(1, variant.vram_gb * 0.4);
  }
  return { weights_gb: Math.max(resident, slice), slice_gb: slice, ram_need_gb: variant.ram_gb ?? null };
}

/** A `local:` model id, or a desktop model_map key (the wizard's episode
 *  picks), resolved to a catalogue family and rung. The map's plain H3 keys
 *  load the PRUNED int8 files (the studio's unpruned set is a rung swap the
 *  map offers only when those files are on disk), so that is the rung assumed. */
export function variantFor(model: string): { family: ModelFamily; variant: ModelVariant } | null {
  const p = parseLocalId(model);
  if (p) {
    const family = FAMILIES.find((f) => f.id === p.familyId);
    const variant = family?.variants.find((v) => v.id === p.variantId);
    return family && variant ? { family, variant } : null;
  }
  const key = model.replace(/-local$/, "");
  const h3 = FAMILIES.find((f) => f.id === "minimax-h3");
  if (h3 && /(^|-)h3(-|$)/.test(key)) {
    const rung = key.match(/-(q[345])$/)?.[1];
    const variant = h3.variants.find((v) => v.id === (rung ? `h3-${rung}` : "h3-int8"));
    return variant ? { family: h3, variant } : null;
  }
  return null;
}

export function preflightLocal(
  model: string, shape: RenderShape, hw: HardwareProfile | null,
): Preflight | null {
  const fv = variantFor(model);
  if (!fv || fv.family.media !== "video") return null;
  const profile = profileFor(fv.family.id);
  if (!profile) return null;
  const vram = machineBudgetGb(hw);
  if (!(vram > 0)) return null;
  const ramFinite = machineRamGb(hw);
  const ram = Number.isFinite(ramFinite) ? ramFinite : null;
  const w = weightsOf(fv.family, fv.variant, profile);
  const fp = footprint(profile, shape.width, shape.height, shape.frames, {
    ...w, images: shape.images ?? 0, ref_video_frames: shape.refVideoFrames ?? [],
  });
  const check = judge(fp, vram, ram);
  const grid = GRID[profile];
  const mf = maxFrames(profile, shape.width, shape.height, {
    ...w, vram_gb: vram, ram_gb: ram, images: shape.images ?? 0, grid, hi: HI[profile],
  });
  return {
    check, maxFrames: mf, grid, family: fv.family, variant: fv.variant,
    note: memoryNote(check, { frames: shape.frames, maxFrames: mf }),
  };
}

/**
 * The longest block THIS machine should be handed for an episode at this size,
 * in content milliseconds — the value the launch sends as `hw_max_content_ms`
 * (worker/memory_budget.block_cap_ms). Null when the machine holds a full pass
 * (no cap), `{ms: null}` when it cannot hold a useful block at all. H3's grid
 * and warmup: `passFrames` is the single-pass ceiling (365, or 719 extended),
 * `warmupF` what the pass trims off its head.
 */
export function blockCap(
  model: string, width: number, height: number, hw: HardwareProfile | null,
  o: { passFrames: number; warmupF: number; fps?: number; images?: number },
): { ms: number | null; maxFrames: number | null; label: string } | null {
  const pf = preflightLocal(model, { width, height, frames: o.passFrames, images: o.images ?? 5 }, hw);
  if (!pf || (pf.maxFrames != null && pf.maxFrames >= o.passFrames)) return null;
  const fps = o.fps ?? 24;
  // Under a second of content is not a block anyone should plan.
  if (pf.maxFrames == null || pf.maxFrames - o.warmupF < fps) {
    return { ms: null, maxFrames: pf.maxFrames, label: pf.variant.label };
  }
  return { ms: Math.round(((pf.maxFrames - o.warmupF) * 1000) / fps), maxFrames: pf.maxFrames,
           label: pf.variant.label };
}

/** A render the machine cannot hold — measured, not estimated. The only case
 *  that refuses; everything else warns and lets the person decide. */
export const refuses = (p: Preflight | null): boolean =>
  !!p && p.check.verdict === "over" && p.check.measured;
