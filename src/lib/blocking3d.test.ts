// The 3D blocking renderer's pure half: the camera words, the colour key, the layout's tolerant
// normaliser and where a scene stands. The renderer itself is WebGL and is checked by picture at
// /ui/blocking (scripts/ui-test.mjs renders the TORII fixture there).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeSubjects, solveCamera, vfovFromLens, VIEW_SEARCH, type Subject } from "./blocking3d/camera.ts";
import type { Vec3 } from "./blocking3d/layout.ts";
import { normalizeLayout, shotFor, type SceneLayout } from "./blocking3d/layout.ts";
import { castColors, colorKeySentence, DARK, KEY_COLORS } from "./blocking3d/palette.ts";
import { blockingState, sceneLayout } from "./blocking3d/state.ts";
import { TORII } from "./blocking3d/fixtures.ts";
import { POSE_NAMES, POSES } from "./blocking3d/poses.ts";

const person = (x: number, z: number, facing: number, ground = 0): Subject => ({
  center: [x, ground + 0.87, z], height: 1.74, span: 0.6, ground, unit: 1.74, aimY: ground + 1.4, facing,
});

test("front sees a face: the camera stands on the side the subject faces", () => {
  const c = solveCamera({ subject: "A", size: "medium" }, person(0, 0, 0));
  assert.ok(c.eye[2] > 1, `eye z ${c.eye[2]}`);
  assert.ok(Math.abs(c.eye[0]) < 1e-6);
  const back = solveCamera({ subject: "A", size: "medium", side: "back" }, person(0, 0, 0));
  assert.ok(back.eye[2] < -1);
});

test("left is the subject's OWN left (+x when facing +z), and turns with them", () => {
  const l = solveCamera({ subject: "A", size: "medium", side: "left" }, person(0, 0, 0));
  assert.ok(l.eye[0] > 1, `eye x ${l.eye[0]}`);
  const turned = solveCamera({ subject: "A", size: "medium", side: "left" }, person(0, 0, 180));
  assert.ok(turned.eye[0] < -1, `eye x ${turned.eye[0]}`);
});

test("a closer size is a closer camera, and a group wide holds the group", () => {
  const d = (size: "wide" | "medium" | "close") => {
    const c = solveCamera({ subject: "A", size }, person(0, 0, 0));
    return Math.hypot(c.eye[0] - c.target[0], c.eye[2] - c.target[2]);
  };
  assert.ok(d("close") < d("medium") && d("medium") < d("wide"));
  const g = mergeSubjects([person(-6, 0, 0), person(6, 0, 0)]);
  const c = solveCamera({ subject: ["A", "B"], size: "medium" }, g);
  const half = Math.hypot(c.eye[0] - c.target[0], c.eye[2] - c.target[2]) * Math.tan((c.fovV / 2) * Math.PI / 180) * (16 / 9);
  assert.ok(half > 6, `half-width ${half} does not hold both`);
});

test("two people facing each other are filmed across the line between them", () => {
  const g = mergeSubjects([person(0, -2, 0), person(0, 2, 180)]);
  const c = solveCamera({ subject: ["A", "B"], size: "full" }, g);
  assert.ok(Math.abs(c.eye[0]) > Math.abs(c.eye[2]), `eye ${c.eye}`);
});

test("a low angle sits low and a high one looks down", () => {
  const low = solveCamera({ subject: "A", size: "medium", angle: "low" }, person(0, 0, 0));
  assert.ok(low.eye[1] >= 0.45 && low.eye[1] <= 0.9, `low eye y ${low.eye[1]}`);
  const high = solveCamera({ subject: "A", size: "medium", angle: "high" }, person(0, 0, 0));
  assert.ok(high.eye[1] > high.target[1] + 0.5);
});

test("over the shoulder: behind the near person, on their right (-x when facing +z)", () => {
  const c = solveCamera({ subject: "B", size: "medium", side: "over_shoulder", over: "A" },
    person(0, 5, 180), { head: [0, 1.65, 0], facing: 0 });
  assert.ok(c.eye[2] < 0, `eye z ${c.eye[2]}`);
  assert.ok(c.eye[0] < 0, `eye x ${c.eye[0]}`);
});

test("an explicit eye and target are used as given", () => {
  const c = solveCamera({ subject: "A", size: "wide", eye: [1, 2, 3], look_at: [4, 5, 6] }, person(0, 0, 0));
  assert.deepEqual(c.eye, [1, 2, 3]);
  assert.deepEqual(c.target, [4, 5, 6]);
});

test("the visibility search tries the words' own camera first", () => {
  assert.deepEqual(VIEW_SEARCH[0], { az: 0, el: 0 });
  assert.equal(new Set(VIEW_SEARCH.map((v) => `${v.az}/${v.el}`)).size, VIEW_SEARCH.length);
});

test("a crowd shares the near-black; everyone else gets their own colour", () => {
  const l = normalizeLayout(TORII);
  const c = castColors(l);
  assert.equal(c.get("Trooper"), DARK);              // placed three times in shot 1
  const own = ["Aiko", "Ichiro Mabuchi", "Oru-Tessek"].map((n) => c.get(n)!.hex);
  assert.equal(new Set(own).size, 3);
  assert.ok(own.every((h) => KEY_COLORS.some((k) => k.hex === h)));
  assert.equal(c.get("Aiko")!.name, "blue");          // first to appear takes the first colour
});

test("an armoured lead is NOT a crowd: colour follows placements, not costume words", () => {
  const l = normalizeLayout({ ...TORII, cast: { ...TORII.cast, "Oru-Tessek": { build: "creature", outfit: "armor", hair: "helmet" } } });
  assert.notEqual(castColors(l).get("Oru-Tessek"), DARK);
});

test("the colour key names only who is in the shot", () => {
  const l = normalizeLayout(TORII);
  const k5 = colorKeySentence(l, 5);
  assert.match(k5, /Oru-Tessek/);
  assert.doesNotMatch(k5, /Aiko/);
  assert.match(colorKeySentence(l, 11), /no people/);
  assert.equal(colorKeySentence(l, 1).match(/Trooper/g)?.length, 1);
});

test("the colour key says what each figure looks like and holds, and only who the frame shows", () => {
  const l = normalizeLayout({
    cast: { Aiko: { build: "woman", outfit: "jacket", hair: "bun" }, "Oru-Tessek": { build: "large", height: 2.2, outfit: "armor", glow: true } },
    sets: [], pieces: [],
    shots: [{ shot: 1, people: [{ name: "Aiko", at: [0, 0], hold: { right: "rope" } }, { name: "Oru-Tessek", at: [0, 4] }],
              camera: { subject: "Aiko", size: "medium" } }],
  });
  const k = colorKeySentence(l, 1);
  assert.match(k, /the blue figure \(a woman in a short jacket and trousers, with a bun, holding a rope\) is Aiko/);
  assert.match(k, /\(a tall heavy figure in armour, .*with a glowing chest\) is Oru-Tessek/);
  const only = colorKeySentence(l, 1, ["Aiko"]);
  assert.match(only, /Aiko/);
  assert.doesNotMatch(only, /Oru-Tessek/);
  assert.match(colorKeySentence(l, 1, []), /no people/);
});

test("the tolerant normaliser drops what cannot be drawn and fills what it can", () => {
  const l = normalizeLayout({
    world: { sky: "mars" },
    set: [{ type: "spaceship", at: [0, 0, 0] }, { type: "box" }, { type: "tree", points: [[1, 2]] }],
    shots: [{ shot: 2, people: [{ name: "Z", at: [1, 2], pose: "moonwalk" }], camera: { subject: "Z", size: "huge" } }],
  });
  assert.equal(l.world.sky, "day");
  assert.deepEqual(l.set.map((p) => p.type), ["tree"]);
  assert.equal(l.shots[0].people[0].pose, "stand");
  assert.equal(l.shots[0].camera.size, "medium");
  assert.ok(l.cast.Z, "a placed name gets a cast entry");
  assert.deepEqual(normalizeLayout(null).shots, []);
});

test("a shot is found by its beat when the layout recorded beats, else by position", () => {
  const l: SceneLayout = normalizeLayout({ ...TORII, shots: TORII.shots.map((s, i) => ({ ...s, beat_id: `b${i}` })) });
  assert.equal(shotFor(l, "b3", 99)?.shot, 4);
  assert.equal(shotFor(l, "new-beat", 2), null, "a beat inserted after the layout has no shot");
  assert.equal(shotFor(normalizeLayout(TORII), "anything", 2)?.shot, 2);
});

test("where a scene's blocking stands", () => {
  const scene = (layout: unknown) => ({ meta: layout ? { layout3d: layout } : {} });
  const beat = (meta: Record<string, unknown>) => ({ id: "x", meta });
  assert.equal(blockingState(scene(null), [beat({})]), "none");
  const lay = { ...TORII, at: "2026-12-16T12:00:00Z" };
  assert.equal(sceneLayout(scene(lay) as never)?.at, "2026-12-16T12:00:00Z");
  assert.equal(blockingState(scene(lay) as never, [beat({})] as never), "frames_missing");
  assert.equal(blockingState(scene(lay) as never,
    [beat({ blocking: { asset_id: "a", key: "", layout_at: "2026-12-01T00:00:00Z" } })] as never), "stale");
  assert.equal(blockingState(scene(lay) as never,
    [beat({ blocking: { asset_id: "a", key: "", layout_at: lay.at } })] as never), "ready");
});

test("every pose names all sixteen joints", () => {
  for (const n of POSE_NAMES) assert.equal(Object.keys(POSES[n]).length, 16, n);
});

test("a far over-the-shoulder stands back with a long lens and keeps the near head in frame", () => {
  // two people 25 m apart, the subject 12 m higher: the near head has to stay inside the frame
  const near = { head: [0, 7.4, -5] as Vec3, facing: 0 };
  const far = person(0, 20, 180, 12);
  const c = solveCamera({ subject: "B", size: "medium", side: "over_shoulder", over: "A" }, far, near);
  const back = Math.hypot(c.eye[0] - near.head[0], c.eye[2] - near.head[2]);
  assert.ok(back > 2, `stands back ${back}`);
  assert.ok(c.fovV < vfovFromLens(85), `long lens ${c.fovV}`);
  // the near head's angle from the view axis is inside the frame on both axes
  const d = [c.target[0] - c.eye[0], c.target[1] - c.eye[1], c.target[2] - c.eye[2]];
  const h = [near.head[0] - c.eye[0], near.head[1] - c.eye[1], near.head[2] - c.eye[2]];
  const pitch = (v: number[]) => Math.atan2(v[1], Math.hypot(v[0], v[2])) * 180 / Math.PI;
  assert.ok(Math.abs(pitch(h) - pitch(d)) < c.fovV / 2, `head vertical ${pitch(h) - pitch(d)} vs ${c.fovV / 2}`);
  // and the line of sight to the subject clears the near body by a shoulder's width
  const yaw = (v: number[]) => Math.atan2(v[0], v[2]);
  const off = Math.abs(Math.sin(yaw(h) - yaw(d))) * Math.hypot(h[0], h[2]);
  assert.ok(off > 0.28, `clears the body by ${off}`);
});
