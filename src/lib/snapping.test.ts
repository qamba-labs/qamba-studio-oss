// node --test src/lib/snapping.test.ts
//
// What a drag lands on with snap on. Each case is one the old snap got wrong:
// it caught a moving clip by its start only, ignored the playhead, and let an
// uncaught drag land between frames.
import test from "node:test";
import assert from "node:assert/strict";
import { snapPosition, snapTargets } from "./snapping.ts";

const F = 1000 / 24;

test("a point within the tolerance catches, exactly", () => {
  assert.equal(snapPosition(5090, { targets: [5000], tolMs: 133 }), 5000);
  assert.equal(snapPosition(5200, { targets: [5000], tolMs: 133 }), 5200);
});

test("the nearest point wins", () => {
  assert.equal(snapPosition(5060, { targets: [5000, 5100], tolMs: 133 }), 5100);
});

test("a move can catch with its END", () => {
  // A 2s clip dragged so its end is 40ms short of the next shot at 8000.
  assert.equal(snapPosition(5960, { targets: [0, 8000], tolMs: 133, span: 2000 }), 6000);
});

test("start and end compete, and the nearer catch wins", () => {
  // Start is 90ms from 3000; end is 20ms from 5000.
  assert.equal(snapPosition(3090, { targets: [3000, 5000], tolMs: 133, span: 1930 }), 3070);
});

test("an uncaught position lands on a frame", () => {
  const got = snapPosition(1030, { targets: [0], tolMs: 10, fps: 24 });
  assert.equal(Math.round(got * 1000) / 1000, Math.round(25 * F * 1000) / 1000);
  assert.equal(snapPosition(1030, { targets: [0], tolMs: 10 }), 1030, "no rate, no quantising");
});

test("a caught target is not quantised: abutting clips must abut", () => {
  assert.equal(snapPosition(4100, { targets: [4096.3], tolMs: 133, fps: 24 }), 4096.3);
});

test("whole seconds catch when asked, at either end", () => {
  assert.equal(snapPosition(2950, { targets: [], tolMs: 133, seconds: true }), 3000);
  assert.equal(snapPosition(2450, { targets: [], tolMs: 133, seconds: true, span: 1500 }), 2500);
});

test("nothing lands before the timeline starts", () => {
  assert.equal(snapPosition(40, { targets: [0, 1000], tolMs: 133, span: 1050 }), 0);
  assert.equal(snapPosition(-20, { targets: [], tolMs: 0 }), 0);
});

test("targets: edges of every other clip, beats, markers and the playhead", () => {
  const t = snapTargets({
    clips: [{ id: "a", t_start_ms: 0, duration_ms: 1000 }, { id: "b", t_start_ms: 1000, duration_ms: 500 }],
    exclude: new Set(["b"]),
    beatsMs: [250],
    markersMs: [7000],
    playheadMs: 3210,
  });
  assert.deepEqual(t.sort((x, y) => x - y), [0, 0, 250, 1000, 3210, 7000]);
});

test("no playhead, no playhead target", () => {
  assert.deepEqual(snapTargets({ clips: [], playheadMs: null }), [0]);
});
