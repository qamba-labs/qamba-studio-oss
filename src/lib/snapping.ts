// WHERE A DRAG LANDS WHEN SNAP IS ON — the pure half of the store's `snap()`.
//
// Snap used to know 0, clip edges, the beat grid and whole seconds, caught the
// START of a moving clip only, and let everything it did not catch land on any
// millisecond. So a clip could not be dropped with its END on the next shot,
// could not be put on the playhead or on a marker, and an uncaught drag landed
// between two frames — which the render then rounds, one way or the other.
//
// Now: the playhead and markers are targets too; a MOVE may catch with either
// end (the nearer catch wins); and a position nothing caught is quantised to a
// frame at the timeline's rate. A caught target is taken exactly — two clips
// that abut should abut, even when one of them sits off the frame grid.
import { quantizeMs } from "./timecode.ts";

export interface SnapInput {
  /** Every point a drag may catch on, in timeline ms. */
  targets: readonly number[];
  /** How near (ms) a point must be to catch — a pixel tolerance at the zoom. */
  tolMs: number;
  /** A move: the clip's length, so its END can catch as well as its start. */
  span?: number;
  /** Quantise an uncaught position to this rate. Omitted: leave it be. */
  fps?: number;
  /** Also catch on whole seconds near the dragged point(s). */
  seconds?: boolean;
}

/** The position `ms` lands on. */
export function snapPosition(ms: number, o: SnapInput): number {
  const tol = o.tolMs > 0 && Number.isFinite(o.tolMs) ? o.tolMs : 0;
  const span = o.span && o.span > 0 ? o.span : 0;
  let best = Number.NaN;
  let bestD = tol;
  const points = o.seconds
    ? [...o.targets, Math.round(ms / 1000) * 1000, ...(span ? [Math.round((ms + span) / 1000) * 1000] : [])]
    : o.targets;
  // `shift` turns a target caught by the END back into a start position.
  for (const shift of span ? [0, span] : [0]) {
    for (const t of points) {
      if (!Number.isFinite(t)) continue;
      const d = Math.abs(t - (ms + shift));
      if (d < bestD) { bestD = d; best = t - shift; }
    }
  }
  if (!Number.isNaN(best)) return Math.max(0, best);
  return o.fps ? quantizeMs(ms, o.fps) : Math.max(0, ms);
}

/**
 * The points a drag can catch on: the start of the timeline, every clip edge
 * except the ones being dragged, the beat grid, the markers and the playhead.
 */
export function snapTargets(inp: {
  clips: readonly { id: string; t_start_ms: number; duration_ms: number }[];
  exclude?: ReadonlySet<string>;
  beatsMs?: readonly number[];
  markersMs?: readonly number[];
  playheadMs?: number | null;
}): number[] {
  const out: number[] = [0];
  for (const c of inp.clips) {
    if (inp.exclude?.has(c.id)) continue;
    out.push(c.t_start_ms, c.t_start_ms + c.duration_ms);
  }
  for (const b of inp.beatsMs ?? []) out.push(b);
  for (const m of inp.markersMs ?? []) out.push(m);
  if (typeof inp.playheadMs === "number" && Number.isFinite(inp.playheadMs)) out.push(inp.playheadMs);
  return out;
}
