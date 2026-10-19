// WHERE A PICTURE LAYER LANDS ON THE TIMELINE FRAME — the rectangle the
// preview draws and the render composites (ED-1 stage B, ED-11).
//
// Twin of `worker/layer_geometry.py`, which is ffmpeg's own arithmetic written
// out (`-2` rounding, `rotw`/`roth`, the aspect fit, `overlay`'s even
// alignment) and is itself measured against the binary. This one is pinned to
// that one by a golden fixture the real Python emits
// (`scripts/gen_layer_golden.py` -> `__fixtures__/layer_geometry.json`), so a
// rounding rule changed on one side fails a test on the other.
//
// Units are TIMELINE PIXELS. A clip's position is stored in them — it is a fact
// about the cut, not about how big the editor's stage is today — and the stage
// converts at the one place it draws (`stageScale`).

export interface Size { w: number; h: number }

export interface Placed {
  /** The layer once scaled. */
  w: number; h: number;
  /** Its bounding box once rotated. */
  bw: number; bh: number;
  /** That box's top-left on the frame (may be negative, or past the edge). */
  x: number; y: number;
}

/** `av_rescale(a, b, c)`: a*b/c rounded to nearest, ties away from zero. */
function rescale(a: number, b: number, c: number): number {
  if (c <= 0) return 0;
  return Math.floor((a * b + Math.floor(c / 2)) / c);
}

/** `scale=W:H:force_original_aspect_ratio=decrease` — a crop window's size
 *  once `_fit` has scaled it: the largest box of its aspect inside the frame. */
export function fitDecrease(cw: number, ch: number, W: number, H: number): Size {
  cw = Math.max(1, Math.trunc(cw)); ch = Math.max(1, Math.trunc(ch));
  return { w: Math.min(rescale(H, cw, ch), W), h: Math.min(rescale(W, ch, cw), H) };
}

/** `scale='trunc(iw*s/2)*2':-2`. */
export function scaled(w: number, h: number, s: number): Size {
  if (s === 1) return { w: Math.trunc(w), h: Math.trunc(h) };
  const sw = Math.max(2, Math.trunc((w * s) / 2) * 2);
  return { w: sw, h: Math.max(2, rescale(sw, Math.trunc(h), Math.trunc(w) * 2) * 2) };
}

/** The canvas `rotate=a:ow='rotw(a)':oh='roth(a)'` builds, rounded half-up. */
export function rotated(w: number, h: number, deg: number): Size {
  if (deg % 360 === 0) return { w: Math.trunc(w), h: Math.trunc(h) };
  const a = (deg * Math.PI) / 180;
  const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  return { w: Math.trunc(w * c + h * s + 0.5), h: Math.trunc(w * s + h * c + 0.5) };
}

/** `overlay`'s x/y: truncated toward zero, then aligned down to even. */
const overlayXY = (v: number) => Math.trunc(v) & ~1;

export interface LayerMove { scale?: number; rotate?: number; tx?: number; ty?: number }

/** A `lw`x`lh` layer scaled about its centre, rotated, and moved by (tx, ty)
 *  on a `W`x`H` frame. Its centre starts on the frame's centre: an uncropped
 *  layer IS the fitted frame, and a crop window is fitted and centred. */
export function place(W: number, H: number, lw: number, lh: number, m: LayerMove = {}): Placed {
  const s = scaled(lw, lh, m.scale ?? 1);
  const b = rotated(s.w, s.h, m.rotate ?? 0);
  return {
    w: s.w, h: s.h, bw: b.w, bh: b.h,
    x: overlayXY((W - b.w) / 2 + (m.tx ?? 0)),
    y: overlayXY((H - b.h) / 2 + (m.ty ?? 0)),
  };
}

/** CSS px per timeline px on a stage `box` showing a `frame`-sized cut: the
 *  frame contained in the stage, as `object-fit: contain` places a picture.
 *  1 when either is unknown, so an unmeasured stage draws in raw pixels
 *  rather than dividing by zero. */
export function stageScale(frame: Size | null | undefined, box: Size): number {
  if (!frame || frame.w <= 0 || frame.h <= 0 || box.w <= 0 || box.h <= 0) return 1;
  return Math.min(box.w / frame.w, box.h / frame.h);
}
