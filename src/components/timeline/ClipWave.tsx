// An audio clip's waveform, drawn from the window of the file the clip plays
// (lib/waveform.ts has the why). Memoised on primitives and the store's own
// arrays, so a timeline re-render that moves nothing about this clip — a
// selection click, another lane's drag — does not re-pool 1600 peaks.
import { memo, useMemo } from "react";
import { asNumberList } from "../../lib/jsonb";
import { clipPeaks, peakBucketMs, waveColumns, wavePath } from "../../lib/waveform";
import type { ClipOp } from "../../lib/db/types";

export const ClipWave = memo(function ClipWave({
  peaks, peaksMs, assetMs, inMs, durationMs, ops, px, color, opacity,
}: {
  /** `assets.meta.peaks` as stored — the raw jsonb, so its identity is the memo key. */
  peaks: unknown;
  /** `assets.meta.peaks_ms`, when the ingest recorded it. */
  peaksMs: unknown;
  assetMs: number | null | undefined;
  inMs: number;
  durationMs: number;
  ops: ClipOp[] | null | undefined;
  /** The clip's width on screen; decides how many columns to pool into. */
  px: number;
  color: string;
  opacity: number;
}) {
  const list = useMemo(() => asNumberList(peaks), [peaks]);
  const cols = waveColumns(px);
  const bars = useMemo(
    () => clipPeaks(list, peakBucketMs(list.length, assetMs, peaksMs),
      { in_ms: inMs, duration_ms: durationMs, ops: ops ?? [] }, cols),
    [list, assetMs, peaksMs, inMs, durationMs, ops, cols]);
  const d = useMemo(() => wavePath(bars), [bars]);
  if (!bars.length) return null;
  return (
    <svg viewBox={`0 0 ${bars.length} 24`} preserveAspectRatio="none" aria-hidden
         style={{ position: "absolute", inset: 0, width: "100%", height: "100%", opacity, pointerEvents: "none" }}>
      <path d={d} fill={color} />
    </svg>
  );
});
