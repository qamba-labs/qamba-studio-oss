// WHAT AN AUDIO CLIP'S WAVEFORM SHOWS — the peaks of the source window the
// clip actually plays, not the head of its file.
//
// Ingest measures one peak per bucket across the WHOLE file
// (`worker/media.waveform`, 1600 buckets at 8 kHz), and the lane used to draw
// the first 120 of them — about the first 7.5% of the file — stretched across
// every clip whatever its in-point, its length or its speed. So a clip cut
// from the middle of a take showed the take's opening seconds, a trimmed line
// of dialogue showed the breath before it, and a clip placed past the file's
// first few seconds showed nothing it plays at all. Cutting to a transient off
// that display is cutting to the wrong audio, with nothing on screen to say so.
//
// Display only: nothing here reaches the render, which reads the file.
import { clipRate, clipReversed } from "./clipFrames.ts";
import type { Clip } from "./db/types";

/** `media.waveform`'s bucket count and decode rate. The browser twin of the
 *  worker's arithmetic below needs both, and a disagreement is silent — the
 *  whole waveform drifts against the audio, worst at the end of the file. */
export const PEAK_BUCKETS = 1600;
export const PEAK_RATE_HZ = 8000;

/**
 * How many milliseconds of source one peak covers.
 *
 * The worker records it (`meta.peaks_ms`) since it knows exactly how many
 * samples went into a bucket. An asset ingested before that has only the
 * peaks, and the fallback re-derives the worker's own arithmetic from the
 * probed length:
 *
 *     per = max(1, floor(samples / 1600))     # samples at 8 kHz
 *
 * That is exact unless the DECODED length and the probed one straddle a
 * multiple of 200 ms (a codec's priming samples move it by a few ms), in which
 * case `per` is off by one and the display drifts by at most one sample per
 * bucket — 200 ms by the end of the file. It is still far closer than dividing
 * the length by the count, which is wrong by up to that much on EVERY file,
 * since the worker drops the remainder that does not fill a bucket.
 *
 * Null when neither is known — there is nothing to map a window onto.
 */
export function peakBucketMs(
  count: number,
  assetMs: number | null | undefined,
  stored?: unknown
): number | null {
  if (typeof stored === "number" && Number.isFinite(stored) && stored > 0) return stored;
  if (!(count > 0)) return null;
  if (typeof assetMs !== "number" || !Number.isFinite(assetMs) || assetMs <= 0) return null;
  const samples = Math.round((assetMs * PEAK_RATE_HZ) / 1000);
  const per = Math.max(1, Math.floor(samples / PEAK_BUCKETS));
  return (per * 1000) / PEAK_RATE_HZ;
}

/** Columns worth drawing across `px` pixels: one per ~3 px, bounded so a
 *  sliver still reads as audio and a fully zoomed lane does not draw
 *  thousands of bars. An unmeasured lane gets a middling count. */
export function waveColumns(px: number): number {
  if (!(px > 0) || !Number.isFinite(px)) return 60;
  return Math.max(8, Math.min(600, Math.floor(px / 3)));
}

/**
 * The peaks this clip plays, max-pooled to `columns`, in TIMELINE order.
 *
 * The window is the one the player drives the element through
 * (`clipFrames.clipSourceAt`): `in_ms` for `duration_ms * rate` of source, and
 * mirrored when the clip is reversed. Max rather than mean when several
 * buckets share a column, so a consonant or a drum hit survives being zoomed
 * out — an averaged transient is exactly the thing that disappears.
 *
 * A column whose window lies past the end of the peaks is 0: the file has no
 * sound there, and neither does the clip. A column narrower than a bucket
 * takes the one bucket under it, so a clip zoomed far in draws a staircase
 * rather than inventing detail the ingest never measured.
 */
export function clipPeaks(
  peaks: readonly number[],
  bucketMs: number | null,
  clip: Pick<Clip, "in_ms" | "duration_ms" | "ops">,
  columns: number
): number[] {
  const cols = Math.max(0, Math.floor(columns));
  if (!peaks.length || !cols || !(bucketMs && bucketMs > 0)) return [];
  const start = Math.max(0, clip.in_ms ?? 0);
  const span = Math.max(0, clip.duration_ms ?? 0) * clipRate(clip);
  if (!(span > 0)) return [];
  const out = new Array<number>(cols);
  for (let k = 0; k < cols; k++) {
    const a = start + (span * k) / cols;
    const b = start + (span * (k + 1)) / cols;
    const i0 = Math.floor(a / bucketMs);
    const i1 = Math.max(i0 + 1, Math.ceil(b / bucketMs));
    let m = 0;
    for (let i = Math.max(0, i0); i < i1 && i < peaks.length; i++) {
      const p = peaks[i];
      if (p > m) m = p;
    }
    out[k] = m;
  }
  return clipReversed(clip) ? out.reverse() : out;
}

/**
 * One filled path of bottom-anchored bars over a `columns x height` viewBox,
 * each bar 70% of its column. Filled rather than stroked because the SVG is
 * stretched to the clip (`preserveAspectRatio="none"`) and a stroke scales
 * with that stretch: the old 1.6-unit stroke was a hair on a narrow clip and
 * a smear on a wide one.
 */
export function wavePath(bars: readonly number[], height = 24): string {
  const floor = height;
  const reach = height - 2;
  let d = "";
  for (let k = 0; k < bars.length; k++) {
    const v = Math.max(0, Math.min(1, bars[k]));
    // Nothing at all is drawn for nothing at all — past the end of the file,
    // or digital silence. Anything audible gets a sliver, so a quiet room
    // tone still reads as sound rather than as a gap.
    if (v <= 0) continue;
    const top = Math.max(0.5, floor - Math.max(0.6, v * reach));
    const x0 = +(k + 0.15).toFixed(2);
    const x1 = +(k + 0.85).toFixed(2);
    d += `M${x0} ${floor}V${+top.toFixed(2)}H${x1}V${floor}Z`;
  }
  return d;
}
