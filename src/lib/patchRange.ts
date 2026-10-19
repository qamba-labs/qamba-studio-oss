// THE RANGE AN FLF PATCH REGENERATES — the pure half of the inspector's range
// picker.
//
// "FLF Patch" always sent the take's first four seconds (`in_ms: 0, out_ms:
// min(4000, clip length)`), whatever was wrong with the shot and wherever the
// clip was cut from — so a glitch at 6s could not be patched at all, and a
// clip trimmed to start 3s into its take patched three seconds nobody sees.
// The picker brackets any span of the take; these are its rules, stated in
// the TAKE's own time because that is what `handle_patch_flf` cuts.
import { clipRate } from "./clipFrames.ts";
import { maxContentMs } from "./h3timing.ts";
import type { Clip } from "./db/types";

/** The worker refuses a shorter span ("patch range too small"). */
export const MIN_PATCH_MS = 250;
/** H3 renders at least this much; a shorter patch is widened INSIDE the take
 *  and trimmed back, so it costs a 4 s render either way (say so). */
export const H3_MIN_RENDER_MS = 4000;
/** The longest span one pass can regenerate. */
export const MAX_PATCH_MS = maxContentMs();

export interface PatchRange { in_ms: number; out_ms: number }

/** The window of the take this clip actually plays: the in-point for
 *  `duration_ms x rate` of source (clipFrames' own mapping). */
export function clipWindow(clip: Pick<Clip, "in_ms" | "duration_ms" | "ops">, takeMs: number): PatchRange {
  const a = Math.max(0, Math.min(takeMs, clip.in_ms ?? 0));
  const b = Math.max(a, Math.min(takeMs, a + Math.max(0, clip.duration_ms ?? 0) * clipRate(clip)));
  return { in_ms: Math.round(a), out_ms: Math.round(b) };
}

/** Where the picker opens: the first four seconds of what the clip SHOWS
 *  (the old default, now in the right place), or all of it when shorter. */
export function defaultPatchRange(clip: Pick<Clip, "in_ms" | "duration_ms" | "ops">, takeMs: number): PatchRange {
  const w = clipWindow(clip, takeMs);
  const len = Math.min(H3_MIN_RENDER_MS, Math.max(0, w.out_ms - w.in_ms));
  return fitRange({ in_ms: w.in_ms, out_ms: w.in_ms + len }, takeMs, "out");
}

/**
 * A range made legal: inside the take, at least MIN_PATCH_MS, at most
 * MAX_PATCH_MS. `moved` says which end the user is holding, so the OTHER end
 * gives way — dragging the out-point past the ceiling drags the in-point with
 * it rather than refusing the drag. `"both"` is a slide: the length holds.
 */
export function fitRange(r: PatchRange, takeMs: number, moved: "in" | "out" | "both"): PatchRange {
  const total = Math.max(0, takeMs);
  const minLen = Math.min(MIN_PATCH_MS, total);
  const maxLen = Math.min(MAX_PATCH_MS, total);
  let a = Math.max(0, Math.min(total, r.in_ms));
  let b = Math.max(0, Math.min(total, r.out_ms));
  if (moved === "both") {
    const len = Math.max(minLen, Math.min(maxLen, r.out_ms - r.in_ms));
    a = Math.max(0, Math.min(total - len, r.in_ms));
    return { in_ms: Math.round(a), out_ms: Math.round(a + len) };
  }
  if (moved === "in") {
    a = Math.min(a, b - minLen);
    if (b - a > maxLen) b = a + maxLen;
    if (a < 0) { a = 0; b = Math.max(b, minLen); }
  } else {
    b = Math.max(b, a + minLen);
    if (b - a > maxLen) a = b - maxLen;
    if (b > total) { b = total; a = Math.min(a, total - minLen); }
  }
  a = Math.max(0, a);
  b = Math.min(total, Math.max(b, a + minLen));
  return { in_ms: Math.round(a), out_ms: Math.round(b) };
}

/**
 * The span the worker ACTUALLY regenerates — `handle_patch_flf`'s widening,
 * restated: H3 renders at least 4 s, so a shorter range grows symmetrically
 * inside the take (shifted back from either end) and that whole window is
 * rendered between the take's own frames at its edges and spliced in. A
 * picker that showed only the bracket would hide the frames either side of
 * it that change too.
 */
export function regeneratedRange(r: PatchRange, takeMs: number): PatchRange {
  const span = r.out_ms - r.in_ms;
  const want = Math.max(span, H3_MIN_RENDER_MS);
  const grow = (want - span) / 2;
  let gIn = Math.max(0, Math.trunc(r.in_ms - grow));
  const gOut = Math.min(takeMs || r.out_ms, Math.trunc(gIn + want));
  gIn = Math.max(0, gOut - want);
  return { in_ms: gIn, out_ms: gOut };
}

/** The one sentence the picker owes about what changes: null when the span
 *  is long enough to be regenerated exactly as bracketed. */
export function widenNote(r: PatchRange, takeMs: number): string | null {
  const span = r.out_ms - r.in_ms;
  if (span >= H3_MIN_RENDER_MS) return null;
  const g = regeneratedRange(r, takeMs);
  const s = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
  return `H3 renders at least ${(H3_MIN_RENDER_MS / 1000).toFixed(0)}s, so a ${s(span)} bracket `
    + `regenerates ${s(g.in_ms)}–${s(g.out_ms)} of the take (the shaded band), anchored on the frames at its edges.`;
}
