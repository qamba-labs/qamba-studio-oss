// What to do about a local render that ran out of memory — COMPUTED for this
// machine and this render, not a canned list.
//
// Each remedy is a render that would actually fit, found with the same
// preflight the composer runs before it queues (renderPreflight.ts): the
// longest clip that fits at this size, the largest size that fits at this
// length, a lighter rung of the same model that is already downloaded. What
// cannot be computed is offered as what it is — freeing the engine's cached
// models, reserving more memory for the system — and a RAM failure is told
// that a bigger graphics setting will not help. Nothing retries on its own: a
// retry with the same settings runs out of memory again.
//
// PURE; `OomRemedies.tsx` performs them.
import { fits, type ModelVariant } from "./engineCatalog.ts";
import { machineBudgetGb, machineHost, machineRamGb, type HardwareProfile } from "./desktop.ts";
import { localId } from "./localModels.ts";
import { preflightLocal, variantFor } from "./renderPreflight.ts";
import type { FailureClass } from "./oomClassify.ts";

export type RemedyAction =
  | { kind: "shorter"; durationMs: number; frames: number }
  | { kind: "smaller"; width: number; height: number }
  | { kind: "rung"; modelId: string }
  | { kind: "free" }
  | { kind: "reserve" };

export interface Remedy {
  id: string;
  label: string;
  detail: string;
  action: RemedyAction | null;
}

export interface FailedRender {
  model_id: string | null;
  payload: { width?: number; height?: number; duration_ms?: number; ref_asset_ids?: string[];
             start_asset_id?: string; end_asset_id?: string } | null;
}

const FPS = 24;

/** Sizes one step down, aspect kept, on a 32-pixel grid. */
export function smallerSizes(w: number, h: number): Array<{ width: number; height: number }> {
  const out: Array<{ width: number; height: number }> = [];
  for (const s of [0.75, 0.625, 0.5]) {
    const width = Math.max(256, Math.round((w * s) / 32) * 32);
    const height = Math.max(256, Math.round((h * s) / 32) * 32);
    if (width < w && !out.some((o) => o.width === width)) out.push({ width, height });
  }
  return out;
}

export function oomRemedies(
  job: FailedRender, cls: FailureClass, hw: HardwareProfile | null,
  installed: ReadonlySet<string> = new Set(),
): Remedy[] {
  const out: Remedy[] = [];
  const p = job.payload ?? {};
  const model = job.model_id ?? "";
  const width = p.width ?? 0, height = p.height ?? 0;
  const frames = p.duration_ms ? Math.round((p.duration_ms / 1000) * FPS) : 0;
  const images = (p.ref_asset_ids?.length ?? 0) + (p.start_asset_id ? 1 : 0) + (p.end_asset_id ? 1 : 0);
  const fv = model ? variantFor(model) : null;
  const shape = { width, height, frames, images };
  const memoryOnCard = cls.kind === "vram" || cls.kind === "driver";

  if (memoryOnCard || cls.kind === "killed") {
    if (fv && width && height && frames) {
      const pf = preflightLocal(model, shape, hw);
      if (pf?.maxFrames && pf.maxFrames < frames && pf.maxFrames >= 25) {
        const ms = Math.floor((pf.maxFrames / FPS) * 1000);
        out.push({ id: "shorter", label: `Retry at ${(ms / 1000).toFixed(1)}s`,
                   detail: `the longest clip that fits here at ${width}×${height}`,
                   action: { kind: "shorter", durationMs: ms, frames: pf.maxFrames } });
      }
      for (const s of smallerSizes(width, height)) {
        const q = preflightLocal(model, { ...shape, ...s }, hw);
        if (q && (q.check.verdict === "ok" || q.check.verdict === "stream")) {
          out.push({ id: "smaller", label: `Retry at ${s.width}×${s.height}`,
                     detail: `the same ${(frames / FPS).toFixed(1)}s, at a size that fits`,
                     action: { kind: "smaller", ...s } });
          break;
        }
      }
    }
  }

  // A lighter RUNG of the same model, already on disk, that this machine can
  // run: the catalogue's own measured floor decides, as it did at download.
  if (fv) {
    // The host as well as the budgets: on a Mac a lighter fp8/int8 rung is not
    // a remedy, it is a second failure (`engineCatalog.hostBlocker`).
    const budget = machineBudgetGb(hw), ram = machineRamGb(hw), host = machineHost(hw);
    const lighter = (v: ModelVariant) => cls.kind === "ram"
      ? (v.ram_gb ?? Infinity) < (fv.variant.ram_gb ?? Infinity)
      : v.vram_gb < fv.variant.vram_gb;
    const rung = fv.family.variants
      .filter((v) => v.id !== fv.variant.id && lighter(v) && fits(v, budget, ram, host))
      .filter((v) => !installed.size || (v.files ?? []).every((f) => installed.has(f.filename)))
      .sort((a, b) => b.vram_gb - a.vram_gb)[0];
    if (rung) {
      out.push({ id: "rung", label: `Retry on ${rung.label}`,
                 detail: cls.kind === "ram"
                   ? `needs ~${rung.ram_gb ?? "?"}GB of system RAM instead of ~${fv.variant.ram_gb ?? "?"}GB`
                   : `a lighter build of ${fv.family.name}, already downloaded`,
                 action: { kind: "rung", modelId: localId(fv.family.id, rung.id) } });
    }
  }

  if (memoryOnCard) {
    out.push({ id: "free", label: "Free the engine's memory",
               detail: "unloads every model the engine is holding, then you can retry",
               action: { kind: "free" } });
    // The engine's launch flags (launch_flags.rs): +1GB kept free for the
    // display and other apps, applied at the engine's next start — which the
    // remedy performs only while nothing is rendering on it.
    out.push({ id: "reserve", label: "Reserve 1GB more for the system",
               detail: "restarts the engine keeping 1GB more of the card free — "
                 + "only while nothing is rendering on it",
               action: { kind: "reserve" } });
  }
  if (cls.kind === "ram" || cls.kind === "killed") {
    // Only the RAM kind has evidence that system memory ran out; a vanished
    // engine gets the usual cause, named as the usual cause.
    out.push({ id: "apps", label: "Close other apps",
               detail: cls.kind === "ram"
                 ? "system memory ran out, which a smaller render on the card does not fix. "
                   + "Closing other apps, or a lighter rung, does."
                 : "the usual reason an engine vanishes is system memory running out. "
                   + "Close other apps before retrying.",
               action: null });
  }
  return out;
}
