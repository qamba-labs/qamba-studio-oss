// HOW SEE-THROUGH A LAYER IS, AND HOW DARK — its fade and its opacity, as the
// stage paints them and the render bakes or composites them (ED-4, ED-11).
//
// A fade is one op, `{op: "fade", in_ms, out_ms, kind}`, on the clip's own
// clock: it ramps the picture AND the sound, clamped to the clip by the rule
// the audio lanes already used (`mix.clipFade`), so a clip's two halves cannot
// disagree about where the ramp is. `kind` says what the picture fades TO:
//
//   - "alpha" (the default) — to whatever is below. On an upper lane that is
//     the lane under it (real alpha in `worker/compositor.py`).
//   - "black" — to black, whatever is below.
//
// On the BASE lane the two are the same pixels, because under V1 the stage is
// black — and the render bakes both into the base lane's intermediate as a
// darkening (`render._picture_fades`, `_opacity_filters`). So the stage paints
// the base lane's look as `brightness()`, not `opacity`: the two agree over
// black, and only brightness also agrees DURING a dissolve, where the render
// blends a darkened clip over the held one rather than a translucent one.
import { asArray } from "./jsonb.ts";
import { clampCrop, composedTransform, cropOf, type Box as SrcBox } from "./clipCrop.ts";
import { fitDecrease, type Size } from "./layerGeometry.ts";
import { clipFade, fadeGainAt } from "./mix.ts";
import type { Clip, ClipOp } from "./db/types";

export type FadeKind = "alpha" | "black";
export interface Fade { in_ms: number; out_ms: number; kind: FadeKind }

export interface Move { scale: number; rotate: number; tx: number; ty: number; opacity: number }

/** `ops` with its transform replaced by one op carrying `patch` over the
 *  composed current values — position, scale, rotation and opacity all ride
 *  along. An identity transform is no op at all, so a layer dragged back to
 *  where it started keeps its render-cache key. */
export function withTransform(ops: Clip["ops"], patch: Partial<Move>): ClipOp[] {
  const list = asArray<ClipOp>(ops);
  const cur = composedTransform(list);
  const n = { scale: cur.scale, rotate: cur.rotate, tx: cur.tx, ty: cur.ty, opacity: cur.opacity, ...patch };
  const rest = list.filter((o) => (o as { op?: string })?.op !== "transform");
  const op: Extract<ClipOp, { op: "transform" }> = { op: "transform" };
  const r2 = (v: number) => Math.round(v * 100) / 100;
  if (Math.abs(n.scale - 1) > 1e-4) op.scale = Math.round(n.scale * 1000) / 1000;
  if (n.rotate) op.rotate = r2(n.rotate);
  if (Math.round(n.tx)) op.tx = Math.round(n.tx);
  if (Math.round(n.ty)) op.ty = Math.round(n.ty);
  if (n.opacity < 0.995) op.opacity = r2(Math.max(0, n.opacity));
  return Object.keys(op).length > 1 ? [...rest, op] : rest;
}

/** Where a clip's layer sits on the timeline frame, in TIMELINE px: its
 *  centre, its unscaled size (the whole frame, or a crop window fitted to it —
 *  the rect the render composites), and the axis-aligned box it covers once
 *  scaled and rotated. What the gizmo draws and snaps. */
export function layerInFrame(ops: Clip["ops"], src: SrcBox, frame: Size) {
  const list = asArray<ClipOp>(ops);
  const m = composedTransform(list);
  const raw = cropOf(list);
  const rect = raw ? clampCrop(raw, src) : null;
  const l = rect ? fitDecrease(rect.w, rect.h, frame.w, frame.h) : { w: frame.w, h: frame.h };
  const a = (m.rotate * Math.PI) / 180;
  const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  const w = l.w * m.scale, h = l.h * m.scale;
  const bw = w * c + h * s, bh = w * s + h * c;
  const cx = frame.w / 2 + m.tx, cy = frame.h / 2 + m.ty;
  return { cx, cy, lw: l.w, lh: l.h, ...m, box: { x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh },
    /** the rotated box's half-size at scale 1, for snapping a scale */
    unit: { hw: (l.w * c + l.h * s) / 2, hh: (l.w * s + l.h * c) / 2 } };
}

/** The clip's fade op as stored (the last one wins, as in `mix.clipFade`),
 *  UNclamped — the handles draw what was asked for; the ramps clamp. */
export function fadeOf(ops: Clip["ops"] | unknown): Fade {
  let f: Fade = { in_ms: 0, out_ms: 0, kind: "alpha" };
  for (const o of asArray<Record<string, unknown>>(ops as never)) {
    if (o?.op !== "fade") continue;
    f = {
      in_ms: Math.max(0, Math.trunc(Number(o.in_ms) || 0)),
      out_ms: Math.max(0, Math.trunc(Number(o.out_ms) || 0)),
      kind: o.kind === "black" ? "black" : "alpha",
    };
  }
  return f;
}

/** `ops` with its fade replaced by `f` — or removed, when `f` ramps nothing,
 *  so a clip whose fades were dragged back to zero carries no op (and keeps
 *  its clip-cache key). Every other op keeps its place. */
export function withFade(ops: Clip["ops"], f: Partial<Fade>): ClipOp[] {
  const list = asArray<ClipOp>(ops);
  const cur = fadeOf(list);
  const next: Fade = { ...cur, ...f };
  const rest = list.filter((o) => (o as { op?: string })?.op !== "fade");
  if (next.in_ms <= 0 && next.out_ms <= 0) return rest;
  const op = { op: "fade", in_ms: Math.max(0, Math.round(next.in_ms)),
    out_ms: Math.max(0, Math.round(next.out_ms)) } as Extract<ClipOp, { op: "fade" }>;
  if (next.kind === "black") op.kind = "black";
  return [...rest, op];
}

/** One handle dragged to timeline `edgeMs`: the fade-in handle sits
 *  `in_ms` after the clip's start, the fade-out handle `out_ms` before its
 *  end. Clamped so the two ramps never cross and never leave the clip, and
 *  snapped to 10 ms — finer than a frame, coarse enough not to store noise. */
export function fadeDrag(
  clip: Pick<Clip, "t_start_ms" | "duration_ms" | "ops">, side: "in" | "out", edgeMs: number,
): Pick<Fade, "in_ms" | "out_ms"> {
  const dur = Math.max(0, clip.duration_ms || 0);
  const f = fadeOf(clip.ops);
  const q = (v: number) => Math.round(v / 10) * 10;
  if (side === "in") {
    const v = q(edgeMs - clip.t_start_ms);
    return { in_ms: Math.min(Math.max(0, v), Math.max(0, dur - f.out_ms)), out_ms: f.out_ms };
  }
  const v = q(clip.t_start_ms + dur - edgeMs);
  return { in_ms: f.in_ms, out_ms: Math.min(Math.max(0, v), Math.max(0, dur - f.in_ms)) };
}

/** A split resets the fades AT THE CUT: the earlier half keeps the fade-in
 *  and loses the fade-out, the later half the other way round — the cut
 *  itself is a hard join, and a copied ramp would fade to nothing in the
 *  middle of the shot twice. */
export function splitFades(left: Clip["ops"], right: Clip["ops"]): [ClipOp[], ClipOp[]] {
  return [withFade(left, { out_ms: 0 }), withFade(right, { in_ms: 0 })];
}

export interface LayerLook {
  /** CSS `opacity` for the layer element (before any dissolve ramp). */
  opacity: number;
  /** CSS `brightness()` factor. */
  brightness: number;
}

/** What the stage paints for `clip` at timeline `ms`. `base` is the lowest
 *  video lane (see the file header for why it darkens instead of fading).
 *  A HELD clip (the outgoing side of a dissolve, past its own end) keeps the
 *  look of its last instant, which is what the render's cloned frame has. */
export function layerLookAt(
  clip: Pick<Clip, "t_start_ms" | "duration_ms" | "ops">, ms: number, base: boolean,
): LayerLook {
  const dur = Math.max(0, clip.duration_ms || 0);
  const at = Math.min(Math.max(ms, clip.t_start_ms), clip.t_start_ms + Math.max(0, dur - 1));
  const [fi, fo] = clipFade(clip);
  const g = fi || fo ? fadeGainAt(clip, at) : 1;
  const op = composedTransform(asArray<ClipOp>(clip.ops)).opacity;
  const kind = fadeOf(clip.ops).kind;
  if (base) return { opacity: 1, brightness: op * g };
  return kind === "black" ? { opacity: op, brightness: g } : { opacity: op * g, brightness: 1 };
}
