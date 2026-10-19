// WHICH FRAMES A CLIP'S FILMSTRIP SHOWS — windowed to the clip's trim.
//
// Ingest writes one row of frames per video (`media.filmstrip`: tile i is the
// frame at i x interval_ms, 160x90 each) and records it on `meta.filmstrip`.
// The lane draws it as CSS background windows over that sprite — a background
// image needs no CORS grant, where drawing a cross-origin video into a canvas
// taints it — and every slot shows the tile under the source time the clip
// PLAYS at that point (clipFrames' mapping: in_ms for duration x rate,
// mirrored when reversed). A sheet stretched across the clip whatever its trim
// would show frames the clip never plays.
import { clipRate, clipReversed } from "./clipFrames.ts";
import type { Clip } from "./db/types";

export interface Filmstrip {
  key: string;
  count: number;
  interval_ms: number;
}

/** `meta.filmstrip` when it is well-formed, else null (draw the plain strip). */
export function asFilmstrip(meta: unknown): Filmstrip | null {
  const f = (meta as { filmstrip?: unknown } | null)?.filmstrip as Partial<Filmstrip> | undefined;
  if (!f || typeof f.key !== "string" || !f.key) return null;
  const count = Number(f.count), interval = Number(f.interval_ms);
  if (!Number.isFinite(count) || count < 1 || !Number.isFinite(interval) || interval <= 0) return null;
  return { key: f.key, count: Math.floor(count), interval_ms: interval };
}

/** How many thumbnails across `clipPx` pixels, each about `slotPx` wide. */
export function slotCount(clipPx: number, slotPx: number): number {
  if (!(clipPx > 0) || !(slotPx > 0)) return 1;
  return Math.max(1, Math.min(200, Math.round(clipPx / slotPx)));
}

/**
 * The tile each of `slots` equal slots shows: the one under the source time
 * at the slot's CENTRE, clamped to the sprite.
 */
export function filmstripTiles(
  clip: Pick<Clip, "in_ms" | "duration_ms" | "ops">,
  strip: Pick<Filmstrip, "count" | "interval_ms">,
  slots: number,
): number[] {
  const n = Math.max(1, Math.floor(slots));
  const start = Math.max(0, clip.in_ms ?? 0);
  const span = Math.max(0, clip.duration_ms ?? 0) * clipRate(clip);
  const rev = clipReversed(clip);
  const out: number[] = [];
  for (let k = 0; k < n; k++) {
    const f = (k + 0.5) / n;
    const t = start + span * (rev ? 1 - f : f);
    // The epsilon is load-bearing: (1 - 5/6) x 6000 is 999.9999999999998,
    // and a bare floor puts a reversed clip's last slot one tile early.
    out.push(Math.max(0, Math.min(strip.count - 1, Math.floor(t / strip.interval_ms + 1e-6))));
  }
  return out;
}

/** CSS for showing tile `i` of a `count`-tile row in a box: the sprite scaled
 *  so one tile fills the box, and positioned by percentage — which is what
 *  lets the same numbers serve every slot width. */
export function tileStyle(i: number, count: number): { backgroundSize: string; backgroundPosition: string } {
  const x = count > 1 ? (Math.max(0, Math.min(count - 1, i)) / (count - 1)) * 100 : 0;
  return { backgroundSize: `${count * 100}% 100%`, backgroundPosition: `${x}% 0` };
}
