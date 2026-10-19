import { test } from "node:test";
import assert from "node:assert/strict";
import { snapMove, snapScale, targetLines } from "./canvasSnap.ts";

const W = 1280, H = 720;

test("the frame's edges and centre lines are always targets, plus every other layer's", () => {
  const t = targetLines(W, H, [{ x: 100, y: 50, w: 200, h: 100 }]);
  assert.deepEqual(t.xs, [0, 640, 1280, 100, 200, 300]);
  assert.deepEqual(t.ys, [0, 360, 720, 50, 100, 150]);
});

test("a box near the frame's centre snaps its own centre onto it", () => {
  // a 400x200 box whose centre is 5px right of the frame's centre line
  const r = snapMove({ x: 445, y: 100, w: 400, h: 200 }, W, H, [], 8);
  assert.equal(r.dx, -5);
  assert.deepEqual(r.guides.v, [640]);
  assert.equal(r.dy, 0, "nothing within reach vertically");
  assert.deepEqual(r.guides.h, []);
});

test("the nearest line wins, on each axis independently", () => {
  // left edge 3px from x=0, right edge 6px from the centre line: the edge wins
  const r = snapMove({ x: 3, y: 355, w: 631, h: 10 }, W, H, [], 8);
  assert.equal(r.dx, -3);
  // and vertically the centre (360) is 0px away already
  assert.equal(r.dy, 0);
  assert.deepEqual(r.guides.h, [360]);
});

test("a box lines up with another layer's edge", () => {
  const other = { x: 900, y: 40, w: 300, h: 200 };
  const r = snapMove({ x: 500, y: 243, w: 200, h: 100 }, W, H, [other], 8);
  assert.equal(r.dy, -3, "its top onto the other's bottom");
  assert.deepEqual(r.guides.h, [240]);
});

test("beyond the tolerance nothing snaps", () => {
  const r = snapMove({ x: 20, y: 20, w: 100, h: 100 }, W, H, [], 8);
  assert.deepEqual(r, { dx: 0, dy: 0, guides: { v: [], h: [] } });
});

test("a scale about the centre snaps the nearest edge onto a line", () => {
  // centred layer, half-size 640x360 at scale 1: at 0.995 its edges are 3px
  // inside the frame — the scale snaps to 1, edges on the frame's edges
  const r = snapScale(640, 360, 640, 360, 0.995, W, H, [], 8);
  assert.equal(r.s, 1);
  assert.ok(r.guides.v.includes(0) || r.guides.v.includes(1280) || r.guides.h.length > 0);
  // far from anything: unchanged
  assert.deepEqual(snapScale(640, 360, 640, 360, 0.7, W, H, [], 8).s, 0.7);
  // an off-centre layer's right edge onto the frame's centre line
  const s = snapScale(400, 300, 100, 50, 2.43, W, H, [], 8);
  assert.equal(s.s, 2.4);
  assert.deepEqual(s.guides.v, [640]);
});
