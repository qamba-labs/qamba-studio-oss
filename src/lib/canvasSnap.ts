// SNAPPING A LAYER ON THE STAGE — to the frame and to the other layers (ED-11).
//
// Pure, and in TIMELINE pixels like everything a layer stores, so the gizmo
// converts the pointer once and the snap rules never see a CSS pixel. A layer
// is represented by its axis-aligned bounding box (after scale and rotation —
// the box you see and line up), and it snaps by the nearest of its three
// lines on each axis (near edge, centre, far edge) to the nearest target line
// within the tolerance: the frame's edges and centre lines, and every other
// visible layer's edges and centre. The two axes are independent, so a layer
// can lock to a vertical guide and slide freely along it.

export interface Box { x: number; y: number; w: number; h: number }
export interface Guides { v: number[]; h: number[] }

/** The lines a box offers on one axis: near edge, centre, far edge. */
const lines = (a: number, len: number) => [a, a + len / 2, a + len];

/** Every line something can snap to: the frame, then the other layers. */
export function targetLines(W: number, H: number, others: readonly Box[]): { xs: number[]; ys: number[] } {
  const xs = [0, W / 2, W], ys = [0, H / 2, H];
  for (const o of others) { xs.push(...lines(o.x, o.w)); ys.push(...lines(o.y, o.h)); }
  return { xs, ys };
}

/** The shortest move (|d| <= tol) that puts one of `mine` on one of `targets`,
 *  and every target line it lands on. 0 and no lines when nothing is close. */
function nearest(mine: number[], targets: number[], tol: number): { d: number; at: number[] } {
  let best: number | null = null;
  for (const m of mine) {
    for (const t of targets) {
      const d = t - m;
      if (Math.abs(d) <= tol && (best === null || Math.abs(d) < Math.abs(best))) best = d;
    }
  }
  if (best === null) return { d: 0, at: [] };
  const at = new Set<number>();
  for (const m of mine) for (const t of targets) if (Math.abs(m + best - t) < 0.5) at.add(t);
  return { d: best, at: [...at] };
}

/** A box being MOVED: -> the correction to add to its position, and the guide
 *  lines it now sits on. */
export function snapMove(box: Box, W: number, H: number, others: readonly Box[], tol: number):
  { dx: number; dy: number; guides: Guides } {
  const { xs, ys } = targetLines(W, H, others);
  const x = nearest(lines(box.x, box.w), xs, tol);
  const y = nearest(lines(box.y, box.h), ys, tol);
  return { dx: x.d, dy: y.d, guides: { v: x.at, h: y.at } };
}

/** A box being SCALED about its centre (`cx`, `cy`), whose half-size at scale
 *  1 is (`hw`, `hh`): -> the scale that lands the nearest edge on a target
 *  line when one is within `tol` of where the edge would be, else `s`
 *  unchanged. Only edges snap here — the centre does not move in a scale. */
export function snapScale(
  cx: number, cy: number, hw: number, hh: number, s: number,
  W: number, H: number, others: readonly Box[], tol: number,
): { s: number; guides: Guides } {
  const { xs, ys } = targetLines(W, H, others);
  let best: { s: number; move: number; v?: number; h?: number } | null = null;
  const consider = (cand: number, move: number, line: { v?: number; h?: number }) => {
    if (!(cand > 0) || move > tol) return;
    if (!best || move < best.move) best = { s: cand, move, ...line };
  };
  if (hw > 0) {
    for (const X of xs) {
      for (const cand of [(cx - X) / hw, (X - cx) / hw]) consider(cand, Math.abs(cand - s) * hw, { v: X });
    }
  }
  if (hh > 0) {
    for (const Y of ys) {
      for (const cand of [(cy - Y) / hh, (Y - cy) / hh]) consider(cand, Math.abs(cand - s) * hh, { h: Y });
    }
  }
  if (!best) return { s, guides: { v: [], h: [] } };
  const b = best as { s: number; v?: number; h?: number };
  return { s: b.s, guides: { v: b.v === undefined ? [] : [b.v], h: b.h === undefined ? [] : [b.h] } };
}
