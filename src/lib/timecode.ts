// FRAMES AND TIMECODE AT THE TIMELINE'S OWN RATE.
//
// The editor stepped one "frame" as 1000/24 ms whatever `timelines.fps` said,
// and wrote time as M:SS.d — tenths of a second, which is 2.4 frames at 24 fps
// and says nothing about which frame is on screen. A cut is made on a frame,
// so the readout has to name one: SMPTE HH:MM:SS:FF, counted at the rate the
// render will deliver.
//
// Non-drop-frame throughout. A fractional rate (23.976, 29.97) is labelled on
// its nominal base (24, 30) — the frame index is exact, and only the wall-clock
// reading drifts, which is what NDF means. Every timeline this studio makes is
// 24 fps (invariant #5's grid), so this is the honest simplification.

/** Used when a timeline records no usable rate. */
export const DEFAULT_TIMELINE_FPS = 24;

/** The timeline's frame rate, or the studio default for a missing/corrupt one. */
export function timelineFps(tl?: { fps?: number | null } | null): number {
  const f = tl?.fps;
  return typeof f === "number" && Number.isFinite(f) && f > 0 ? f : DEFAULT_TIMELINE_FPS;
}

/** One frame, in milliseconds. */
export function frameStepMs(fps: number): number {
  return 1000 / (fps > 0 && Number.isFinite(fps) ? fps : DEFAULT_TIMELINE_FPS);
}

/** The frame a moment falls in. The epsilon is the one `clipFrames.frameAt`
 *  needs: a frame boundary computed in ms (9958.333…) divides back to
 *  238.99999999999997, and a bare floor names the frame BEFORE it. */
export function frameIndex(ms: number, fps: number): number {
  return Math.floor((Math.max(0, ms) * fps) / 1000 + 1e-6);
}

/** The nearest frame boundary to `ms`. */
export function quantizeMs(ms: number, fps: number): number {
  const step = frameStepMs(fps);
  return Math.max(0, Math.round(ms / step) * step);
}

/**
 * SMPTE timecode, `HH:MM:SS:FF`, for the frame `ms` falls in.
 *
 * `short` drops the hours field when it is zero — the ruler's labels, where
 * eleven characters a tick crowd each other and a film under an hour never
 * needs the field. The dock always shows the full form.
 */
export function smpte(ms: number, fps: number, opts: { short?: boolean } = {}): string {
  const base = Math.max(1, Math.round(fps > 0 && Number.isFinite(fps) ? fps : DEFAULT_TIMELINE_FPS));
  const idx = frameIndex(ms, fps > 0 && Number.isFinite(fps) ? fps : DEFAULT_TIMELINE_FPS);
  const ff = idx % base;
  const totalS = Math.floor(idx / base);
  const ss = totalS % 60;
  const mm = Math.floor(totalS / 60) % 60;
  const hh = Math.floor(totalS / 3600);
  const two = (n: number) => String(n).padStart(2, "0");
  const tail = `${two(mm)}:${two(ss)}:${two(ff)}`;
  return opts.short && hh === 0 ? tail : `${two(hh)}:${tail}`;
}

/**
 * Ruler tick spacing for the current zoom: the smallest step on a ladder that
 * keeps labelled (major) ticks at least `minLabelPx` apart, with an unlabelled
 * minor tick between. Frame steps at the fine end, so a lane zoomed onto a cut
 * is ruled in frames rather than in a single tick per ten seconds.
 */
export function rulerStep(pxPerMs: number, fps: number, minLabelPx = 88): { major: number; minor: number } {
  const f = frameStepMs(fps);
  // [major, minor]: at the frame end a minor tick is a whole frame, never a
  // half of one — there is nothing between two frames to mark.
  const ladder: [number, number][] = [
    [f, f], [2 * f, f], [5 * f, f], [10 * f, 5 * f],
    [500, 250], [1000, 500], [2000, 1000], [5000, 1000], [10000, 5000], [20000, 10000],
    [30000, 10000], [60000, 30000], [120000, 60000], [300000, 60000], [600000, 300000],
  ];
  const ok = pxPerMs > 0 && Number.isFinite(pxPerMs);
  const [major, minor] = ok
    ? ladder.find(([s]) => s * pxPerMs >= minLabelPx) ?? ladder[ladder.length - 1]
    : [10000, 5000];
  return { major, minor };
}
