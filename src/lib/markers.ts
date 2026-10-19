// MARKERS AND JUMP-TO-EDIT — the pure half.
//
// A marker is a named point in timeline time (`timeline_markers`); the ruler
// draws it, snapping catches on it, and Up/Down walk the playhead through it
// along with every clip edge on every lane. Nothing here reaches the render.
import { frameStepMs } from "./timecode.ts";

/** The colours a marker can wear, in the order the picker offers them. Named
 *  rather than stored as hex so a theme change moves every marker with it. */
export const MARKER_COLORS: readonly { id: string; hex: string; name: string }[] = [
  { id: "amber", hex: "#f2b84b", name: "Amber" },
  { id: "red", hex: "#ef6b6b", name: "Red" },
  { id: "green", hex: "#6fd08c", name: "Green" },
  { id: "blue", hex: "#6ea8fe", name: "Blue" },
  { id: "violet", hex: "#b08cff", name: "Violet" },
];

/** A stored colour's hex, amber for anything unknown. */
export function markerHex(color: string | null | undefined): string {
  return (MARKER_COLORS.find((c) => c.id === color) ?? MARKER_COLORS[0]).hex;
}

/** The next free "Marker N" — numbered past the highest one in use, so
 *  deleting marker 2 of 3 does not hand the next one a duplicate name. */
export function nextMarkerLabel(markers: readonly { label: string }[]): string {
  let n = 0;
  for (const m of markers) {
    const hit = /^Marker (\d+)$/.exec(m.label.trim());
    if (hit) n = Math.max(n, Number(hit[1]));
  }
  return `Marker ${n + 1}`;
}

/** A marker already within half a frame of `tMs`, if any — two markers on
 *  one frame are one marker drawn twice, and the second hides the first. */
export function markerNear<T extends { t_ms: number }>(
  markers: readonly T[], tMs: number, fps: number,
): T | null {
  const half = frameStepMs(fps) / 2;
  return markers.find((m) => Math.abs(m.t_ms - tMs) < half) ?? null;
}

/** Every point Up/Down can land on: both edges of every clip on every lane,
 *  and every marker. Sorted, deduplicated to the microsecond. */
export function editPoints(
  clips: readonly { t_start_ms: number; duration_ms: number }[],
  markers: readonly { t_ms: number }[] = [],
): number[] {
  const pts = new Set<number>();
  const add = (v: number) => { if (Number.isFinite(v) && v >= 0) pts.add(Math.round(v * 1000) / 1000); };
  for (const c of clips) { add(c.t_start_ms); add(c.t_start_ms + c.duration_ms); }
  for (const m of markers) add(m.t_ms);
  return [...pts].sort((a, b) => a - b);
}

/**
 * Where Up (dir -1) or Down (dir +1) takes the playhead from `nowMs`.
 *
 * Half a frame of tolerance either way: the playhead parked ON an edit (which
 * is exactly where the last jump left it) must not count as being before it,
 * or pressing Down twice lands on the same edit twice. Past the last edit it
 * goes to the end of the cut; before the first, to its start.
 */
export function jumpToEdit(
  points: readonly number[], nowMs: number, dir: 1 | -1, fps: number, endMs: number,
): number {
  const half = frameStepMs(fps) / 2;
  if (dir > 0) {
    const next = points.find((p) => p > nowMs + half);
    return next ?? Math.max(nowMs, endMs);
  }
  for (let i = points.length - 1; i >= 0; i--) if (points[i] < nowMs - half) return points[i];
  return 0;
}
