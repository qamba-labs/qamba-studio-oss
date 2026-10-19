// node --test src/lib/patchRange.test.ts
//
// The FLF patch's range. It used to be the take's first four seconds, always;
// these pin the picker's rules in the take's own time, and the widening twin
// of handle_patch_flf that says what really changes.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_PATCH_MS, MIN_PATCH_MS, clipWindow, defaultPatchRange, fitRange, regeneratedRange, widenNote,
} from "./patchRange.ts";
import type { ClipOp } from "./db/types";

const clip = (in_ms: number, duration_ms: number, ops: ClipOp[] = []) => ({ in_ms, duration_ms, ops });

test("the default is the first 4s of what the clip SHOWS, not of the take", () => {
  // Trimmed to start 3s into a 12s take: the old default patched 0..4s,
  // three of which nobody sees.
  assert.deepEqual(defaultPatchRange(clip(3000, 6000), 12000), { in_ms: 3000, out_ms: 7000 });
  assert.deepEqual(defaultPatchRange(clip(0, 2500), 12000), { in_ms: 0, out_ms: 2500 });
});

test("the clip's window follows speed", () => {
  assert.deepEqual(clipWindow(clip(1000, 2000, [{ op: "speed", rate: 2 }]), 12000), { in_ms: 1000, out_ms: 5000 });
  assert.deepEqual(clipWindow(clip(10000, 5000), 12000), { in_ms: 10000, out_ms: 12000 });
});

test("the held end moves and the other gives way at the limits", () => {
  // Out dragged below the in-point + minimum: the out stops there.
  assert.deepEqual(fitRange({ in_ms: 2000, out_ms: 2100 }, 12000, "out"), { in_ms: 2000, out_ms: 2000 + MIN_PATCH_MS });
  // In dragged past the out-point: the in stops a minimum short of it.
  assert.deepEqual(fitRange({ in_ms: 5000, out_ms: 4000 }, 12000, "in"), { in_ms: 4000 - MIN_PATCH_MS, out_ms: 4000 });
  // Out dragged past the ceiling: the in-point is pulled along.
  const r = fitRange({ in_ms: 0, out_ms: 20000 }, 30000, "out");
  assert.equal(r.out_ms - r.in_ms, MAX_PATCH_MS);
  assert.equal(r.out_ms, 20000);
});

test("a slide keeps the length and stays inside the take", () => {
  assert.deepEqual(fitRange({ in_ms: 9000, out_ms: 13000 }, 12000, "both"), { in_ms: 8000, out_ms: 12000 });
  assert.deepEqual(fitRange({ in_ms: -500, out_ms: 1500 }, 12000, "both"), { in_ms: 0, out_ms: 2000 });
});

test("the regenerated band is the worker's widening, inside the take", () => {
  // 1s bracket in the middle: 4s centred on it.
  assert.deepEqual(regeneratedRange({ in_ms: 5000, out_ms: 6000 }, 12000), { in_ms: 3500, out_ms: 7500 });
  // Near the end: shifted back so it ends at the take's end.
  assert.deepEqual(regeneratedRange({ in_ms: 11000, out_ms: 11500 }, 12000), { in_ms: 8000, out_ms: 12000 });
  // Near the start: clamped at 0.
  assert.deepEqual(regeneratedRange({ in_ms: 200, out_ms: 700 }, 12000), { in_ms: 0, out_ms: 4000 });
  // Long enough already: exactly the bracket.
  assert.deepEqual(regeneratedRange({ in_ms: 2000, out_ms: 7000 }, 12000), { in_ms: 2000, out_ms: 7000 });
});

test("the note says what really changes, and nothing when nothing extra does", () => {
  assert.match(widenNote({ in_ms: 5000, out_ms: 6000 }, 12000) ?? "", /regenerates 3\.50s–7\.50s/);
  assert.equal(widenNote({ in_ms: 2000, out_ms: 7000 }, 12000), null);
});

// The widening is a twin of the worker's, so it is pinned to the worker's
// source: if handle_patch_flf widens differently, the shaded band lies.
import { readFileSync } from "node:fs";
test("the widening twin still matches handle_patch_flf", () => {
  const py = readFileSync(new URL("../../worker/handlers/blocks.py", import.meta.url), "utf8");
  const fn = py.slice(py.indexOf("def handle_patch_flf"), py.indexOf("def handle_patch_flf") + 1600);
  for (const line of [
    'if out_ms - in_ms < 250:',
    "want = max(span, h3_timing.MIN_CONTENT_MS)",
    "grow = (want - span) / 2",
    "g_in = max(0, int(in_ms - grow))",
    'g_out = min(take_asset["duration_ms"] or out_ms, int(g_in + want))',
    "g_in = max(0, g_out - want)",
  ]) assert.ok(fn.includes(line), `handle_patch_flf no longer says: ${line}`);
  const timing = readFileSync(new URL("../../worker/h3_timing.py", import.meta.url), "utf8");
  assert.match(timing, /^MIN_CONTENT_MS = 4000$/m);
});
