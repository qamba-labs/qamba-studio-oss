import { test } from "node:test";
import assert from "node:assert/strict";
import { fadeDrag, fadeOf, layerInFrame, layerLookAt, splitFades, withFade, withTransform } from "./layerLook.ts";
import { splitGeometry } from "./clipFrames.ts";
import type { Clip, ClipOp } from "./db/types";

test("moving a layer keeps its other transform fields, and home again is no op", () => {
  const ops = [{ op: "flip", dir: "h" }, { op: "transform", scale: 0.5, opacity: 0.8 }] as ClipOp[];
  const moved = withTransform(ops as Clip["ops"], { tx: 120.4, ty: -33 });
  assert.deepEqual(moved, [{ op: "flip", dir: "h" },
    { op: "transform", scale: 0.5, tx: 120, ty: -33, opacity: 0.8 }]);
  const home = withTransform(moved as Clip["ops"], { tx: 0, ty: 0, scale: 1, opacity: 1 });
  assert.deepEqual(home, [{ op: "flip", dir: "h" }]);
});

test("a layer's place on the frame is its crop window fitted, centred, then moved", () => {
  const frame = { w: 1280, h: 720 }, src = { w: 1280, h: 720 };
  const plain = layerInFrame([{ op: "transform", scale: 0.5, tx: 100 }] as Clip["ops"], src, frame);
  assert.deepEqual(plain.box, { x: 420, y: 180, w: 640, h: 360 });
  // a 1:1 crop is a 720x720 window before the scale
  const sq = layerInFrame([{ op: "crop", x: 0, y: 0, w: 720, h: 720 },
                           { op: "transform", ty: -20 }] as Clip["ops"], src, frame);
  assert.deepEqual([sq.lw, sq.lh, sq.box.x, sq.box.y], [720, 720, 280, -20]);
  // a quarter turn swaps the box's sides
  const turned = layerInFrame([{ op: "transform", rotate: 90 }] as Clip["ops"], src, frame);
  assert.ok(Math.abs(turned.box.w - 720) < 1e-6 && Math.abs(turned.box.h - 1280) < 1e-6);
});

const clip = (ops: unknown[], t = 1000, dur = 4000) =>
  ({ t_start_ms: t, duration_ms: dur, in_ms: 0, ops: ops as ClipOp[] });

test("a fade op is read as stored, and the last one wins", () => {
  assert.deepEqual(fadeOf([]), { in_ms: 0, out_ms: 0, kind: "alpha" });
  assert.deepEqual(fadeOf([{ op: "fade", in_ms: 500 }, { op: "fade", out_ms: 250, kind: "black" }]),
                   { in_ms: 0, out_ms: 250, kind: "black" });
  // the cue sheet's own shape (no kind) is an alpha fade
  assert.equal(fadeOf([{ op: "fade", in_ms: 40, out_ms: 60 }]).kind, "alpha");
});

test("setting a fade replaces the op in place of the old one, and zero removes it", () => {
  const ops = [{ op: "flip", dir: "h" }, { op: "fade", in_ms: 500, out_ms: 0 }] as ClipOp[];
  const next = withFade(ops as Clip["ops"], { out_ms: 700 });
  assert.deepEqual(next, [{ op: "flip", dir: "h" }, { op: "fade", in_ms: 500, out_ms: 700 }]);
  assert.deepEqual(withFade(next as Clip["ops"], { kind: "black" }).at(-1),
                   { op: "fade", in_ms: 500, out_ms: 700, kind: "black" });
  // back to nothing: no op at all, so the clip keeps its render-cache key
  assert.deepEqual(withFade(next as Clip["ops"], { in_ms: 0, out_ms: 0 }), [{ op: "flip", dir: "h" }]);
});

test("a handle drag clamps so the two ramps never cross or leave the clip", () => {
  const c = clip([{ op: "fade", in_ms: 0, out_ms: 1000 }]);
  assert.deepEqual(fadeDrag(c, "in", 1000 + 1234), { in_ms: 1230, out_ms: 1000 });
  assert.deepEqual(fadeDrag(c, "in", 1000 + 9999), { in_ms: 3000, out_ms: 1000 }, "stops at the fade-out");
  assert.deepEqual(fadeDrag(c, "in", 0), { in_ms: 0, out_ms: 1000 }, "not before the clip");
  assert.deepEqual(fadeDrag(c, "out", 1000 + 4000 - 2500), { in_ms: 0, out_ms: 2500 });
  assert.deepEqual(fadeDrag(c, "out", 99999), { in_ms: 0, out_ms: 0 });
});

test("a split keeps the fade-in on the earlier half and the fade-out on the later", () => {
  const ops = [{ op: "fade", in_ms: 400, out_ms: 600 }] as ClipOp[];
  const [l, r] = splitFades(ops as Clip["ops"], ops as Clip["ops"]);
  assert.deepEqual(l, [{ op: "fade", in_ms: 400, out_ms: 0 }]);
  assert.deepEqual(r, [{ op: "fade", in_ms: 0, out_ms: 600 }]);
  // and splitGeometry applies it, reversed clips included (the timeline clock)
  for (const extra of [[], [{ op: "reverse" }]]) {
    const g = splitGeometry({ ...clip([...ops, ...extra]), in_ms: 0 }, 2000)!;
    assert.equal(fadeOf(g.left.ops).in_ms, 400);
    assert.equal(fadeOf(g.left.ops).out_ms, 0);
    assert.equal(fadeOf(g.right.ops).in_ms, 0);
    assert.equal(fadeOf(g.right.ops).out_ms, 600);
  }
});

test("on the base lane the look is a darkening; above it, alpha or black as asked", () => {
  const c = clip([{ op: "fade", in_ms: 1000, out_ms: 1000 },
                  { op: "transform", opacity: 0.5 }]);
  // half way through the fade-in
  assert.deepEqual(layerLookAt(c, 1500, true), { opacity: 1, brightness: 0.25 });
  assert.deepEqual(layerLookAt(c, 1500, false), { opacity: 0.25, brightness: 1 });
  const b = clip([{ op: "fade", in_ms: 1000, out_ms: 1000, kind: "black" },
                  { op: "transform", opacity: 0.5 }]);
  assert.deepEqual(layerLookAt(b, 1500, false), { opacity: 0.5, brightness: 0.5 });
  // fully in, and no fade at all
  assert.deepEqual(layerLookAt(c, 3000, false), { opacity: 0.5, brightness: 1 });
  assert.deepEqual(layerLookAt(clip([]), 3000, false), { opacity: 1, brightness: 1 });
});

test("a held clip keeps the look of its last instant, as the render's cloned frame does", () => {
  const c = clip([{ op: "fade", in_ms: 0, out_ms: 1000 }]);
  // past the clip's end (a dissolve holding it): the fade-out is complete
  const held = layerLookAt(c, 1000 + 4000 + 300, false);
  assert.ok(held.opacity < 0.01, `${held.opacity}`);
  // and before its start, the look of its first instant
  assert.deepEqual(layerLookAt(clip([{ op: "fade", in_ms: 1000 }]), 0, true), { opacity: 1, brightness: 0 });
});
