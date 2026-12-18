import { test } from "node:test";
import assert from "node:assert/strict";
import {
  filePhaseLabel, frameFor, importKey, isVideoFile, naturalCompare, orderImportFiles,
  overallProgress, planImportClips, shotSpans, titleFromFiles, UNSIZED_MS,
} from "./importVideo.ts";

test("files go on the cut in natural name order", () => {
  const files = [{ name: "shot 10.mp4" }, { name: "Shot 2.mp4" }, { name: "shot 1.mp4" }, { name: "intro.mov" }];
  assert.deepEqual(orderImportFiles(files).map((f) => f.name),
    ["intro.mov", "shot 1.mp4", "Shot 2.mp4", "shot 10.mp4"]);
  assert.ok(naturalCompare("a2", "a10") < 0);
  assert.ok(naturalCompare("a10", "a2") > 0);
  assert.equal(naturalCompare("x", "x"), 0);
  // leading zeros sort deterministically rather than tying
  assert.ok(naturalCompare("c7", "c007") < 0);
});

test("ordering does not mutate the caller's list", () => {
  const files = [{ name: "b" }, { name: "a" }];
  orderImportFiles(files);
  assert.deepEqual(files.map((f) => f.name), ["b", "a"]);
});

test("a video is told by its type, or by its extension when the type is empty", () => {
  assert.equal(isVideoFile({ name: "a.mp4", type: "video/mp4" }), true);
  assert.equal(isVideoFile({ name: "a.mkv", type: "" }), true);
  assert.equal(isVideoFile({ name: "a.png", type: "image/png" }), false);
  assert.equal(isVideoFile({ name: "a.txt", type: "" }), false);
  // a type wins over a misleading extension
  assert.equal(isVideoFile({ name: "a.mp4", type: "audio/mp4" }), false);
});

test("a title is read off the first file's name", () => {
  assert.equal(titleFromFiles([{ name: "night_market-final.mp4" }]), "night market final");
  assert.equal(titleFromFiles([]), "Imported video");
  assert.equal(titleFromFiles([{ name: ".mp4" }]), "Imported video");
});

test("storage keys are safe and unique per file", () => {
  assert.equal(importKey("my clip (1).mp4", 5, 0), "library/import_5_0_my_clip_1_.mp4");
  assert.notEqual(importKey("a.mp4", 5, 0), importKey("a.mp4", 5, 1));
});

test("no cuts is one shot over the whole file", () => {
  assert.deepEqual(shotSpans([], 9000), [{ inMs: 0, outMs: 9000 }]);
  assert.deepEqual(shotSpans([3, 5.5], null), []);
});

test("cuts become frame-exact millisecond windows", () => {
  // the coordinator's measured file: 11.5s, cuts at 3, 5.5 and 8.5
  assert.deepEqual(shotSpans([3, 5.5, 8.5], 11500), [
    { inMs: 0, outMs: 3000 }, { inMs: 3000, outMs: 5500 },
    { inMs: 5500, outMs: 8500 }, { inMs: 8500, outMs: 11500 },
  ]);
  // a tail shorter than a shot is folded into the one before it
  assert.deepEqual(shotSpans([3, 9.8], 10000), [{ inMs: 0, outMs: 3000 }, { inMs: 3000, outMs: 10000 }]);
});

test("clips are laid end to end, one per shot, each with its own window", () => {
  const plan = planImportClips([
    { assetId: "A", label: "a.mp4", durationMs: 11500, shots: shotSpans([3, 5.5, 8.5], 11500) },
    { assetId: "B", label: "b.mp4", durationMs: 4000, shots: [{ inMs: 0, outMs: 4000 }] },
  ]);
  assert.deepEqual(plan.map((c) => [c.asset_id, c.t_start_ms, c.duration_ms, c.in_ms, c.out_ms]), [
    ["A", 0, 3000, 0, 3000], ["A", 3000, 2500, 3000, 5500],
    ["A", 5500, 3000, 5500, 8500], ["A", 8500, 3000, 8500, 11500],
    ["B", 11500, 4000, 0, 4000],
  ]);
  assert.equal(plan[1].label, "a.mp4 · shot 2");
  assert.equal(plan[4].label, "b.mp4");
  // no gaps and no overlaps
  for (let i = 1; i < plan.length; i++) {
    assert.equal(plan[i].t_start_ms, plan[i - 1].t_start_ms + plan[i - 1].duration_ms);
  }
});

test("a file without shots is one clip; placement starts after what is already there", () => {
  const plan = planImportClips([{ assetId: "A", label: "a", durationMs: 2500 }], 7000);
  assert.deepEqual(plan, [{ asset_id: "A", t_start_ms: 7000, duration_ms: 2500, in_ms: 0, out_ms: 2500, label: "a" }]);
});

test("a file the browser could not size lands at the stated fallback, with no out point", () => {
  const [c] = planImportClips([{ assetId: "A", label: "a", durationMs: null }]);
  assert.equal(c.duration_ms, UNSIZED_MS);
  assert.equal(c.out_ms, null);
});

test("the cut takes the first video's frame, evened", () => {
  assert.deepEqual(frameFor(1920, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(frameFor(1079, 1919), { width: 1080, height: 1920 });
  assert.deepEqual(frameFor(null, null), { width: 1280, height: 720 });
});

test("the progress words name the phase and the percent", () => {
  const f = { name: "a", bytes: 1, progress: 0.4 } as const;
  assert.equal(filePhaseLabel({ ...f, phase: "cuts" }), "Finding the cuts… 40%");
  assert.equal(filePhaseLabel({ ...f, phase: "uploading", progress: 0.62 }), "Copying… 62%");
  assert.equal(filePhaseLabel({ ...f, phase: "done", shots: 4 }), "Ready, 4 shots");
  assert.equal(filePhaseLabel({ ...f, phase: "failed", error: "no disk" }), "Failed: no disk");
});

test("overall progress never claims done before it is", () => {
  const files = [
    { name: "a", bytes: 1, phase: "done", progress: 1 },
    { name: "b", bytes: 1, phase: "done", progress: 1 },
  ] as const;
  assert.ok(overallProgress({ phase: "files", files: [...files] }) < 1);
  assert.equal(overallProgress({ phase: "done", files: [...files] }), 1);
  assert.equal(overallProgress({ phase: "files", files: [] }), 0);
});
