// node --test src/lib/markers.test.ts
//
// Markers and jump-to-edit. The half-frame tolerance is the case that decides
// whether pressing Down twice walks forward or lands on the same edit twice.
import test from "node:test";
import assert from "node:assert/strict";
import { editPoints, jumpToEdit, markerHex, markerNear, nextMarkerLabel } from "./markers.ts";

const clips = [
  { t_start_ms: 0, duration_ms: 6000 },
  { t_start_ms: 6000, duration_ms: 6000 },
  { t_start_ms: 3000, duration_ms: 2500 },   // another lane, overlapping
];

test("edit points are every clip edge on every lane plus markers, once each", () => {
  assert.deepEqual(editPoints(clips, [{ t_ms: 9000 }, { t_ms: 6000 }]), [0, 3000, 5500, 6000, 9000, 12000]);
});

test("Down walks forward one edit at a time from ON an edit", () => {
  const pts = editPoints(clips);
  let at = 0;
  const seen: number[] = [];
  for (let i = 0; i < 5; i++) { at = jumpToEdit(pts, at, 1, 24, 12000); seen.push(at); }
  assert.deepEqual(seen, [3000, 5500, 6000, 12000, 12000]);
});

test("Up walks back, and stops at the start", () => {
  const pts = editPoints(clips);
  assert.equal(jumpToEdit(pts, 6000, -1, 24, 12000), 5500);
  assert.equal(jumpToEdit(pts, 5510, -1, 24, 12000), 3000, "within half a frame of 5500 is ON it");
  assert.equal(jumpToEdit(pts, 100, -1, 24, 12000), 0);
});

test("half a frame at the timeline's own rate", () => {
  // 30 fps: half a frame is 16.7ms.
  assert.equal(jumpToEdit([1000, 1020], 1000, 1, 30, 5000), 1020);
  // 24 fps: half a frame is 20.8ms, so 1020 is still ON 1000.
  assert.equal(jumpToEdit([1000, 1020], 1000, 1, 24, 5000), 5000);
});

test("a second marker on the same frame is found, not added", () => {
  const ms = [{ t_ms: 1000 }, { t_ms: 4000 }];
  assert.equal(markerNear(ms, 1015, 24), ms[0]);
  assert.equal(markerNear(ms, 1050, 24), null);
});

test("labels count past the highest in use", () => {
  assert.equal(nextMarkerLabel([]), "Marker 1");
  assert.equal(nextMarkerLabel([{ label: "Marker 1" }, { label: "Marker 3" }, { label: "music hit" }]), "Marker 4");
});

test("an unknown colour draws as amber", () => {
  assert.equal(markerHex("green"), "#6fd08c");
  assert.equal(markerHex("chartreuse"), "#f2b84b");
  assert.equal(markerHex(null), "#f2b84b");
});

// ── the wiring that fails silently, pinned by reading the source ──────────
import { readFileSync } from "node:fs";
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("markers are in the undo snapshot at both ends of a step", () => {
  const store = read("../stores/useTimelineStore.ts");
  assert.match(store, /txBefore = \{ clips: s\.clips, tracks: s\.tracks, markers: s\.markers \}/,
    "a step opened without markers diffs none — ⌘Z would skip every marker edit");
  assert.match(store, /diffSnapshots\(before, \{ clips: s\.clips, tracks: s\.tracks, markers: s\.markers \}\)/);
});

test("the realtime channel binds markers only after a read proved the table exists", () => {
  // An unpublished table on the shared channel kills realtime for the whole
  // app, and a frontend can ship before its migration.
  const ws = read("../routes/workspace/useEpisodeCut.ts");
  assert.match(ws, /\.\.\.\(markersLive \? \["timeline_markers"\] : \[\]\)/);
  assert.match(read("./db/markers.ts"), /if \(error\) return null;/,
    "a failed markers read must be 'no table', not an error that takes the timeline load down");
});
