/**
 * Scene 1 of the test project (TORII) as a layout, in the shape the layout stage writes. Used by the
 * `/ui/blocking` harness and the renderer's tests; it is also the worked example the layout contract
 * was checked against. The stair descends toward +z: the torii and the shrine are at the top (y 6,
 * z < 0), a landing with a stone lantern halfway down, the valley with the drop pods below.
 */
import type { SceneLayout } from "./layout.ts";

const DOWN = 0, UP = 180;

export const TORII: SceneLayout = {
  v: 1,
  world: { ground: "moss", sky: "night", weather: "rain" },
  cast: {
    Aiko: { build: "woman", height: 1.62, outfit: "jacket", hair: "ponytail" },
    "Ichiro Mabuchi": { build: "man", height: 1.6, outfit: "robe", hair: "short" },
    "Oru-Tessek": { build: "large", height: 2.3, outfit: "coat", hair: "bald", glow: true },
    Trooper: { build: "creature", height: 1.9, outfit: "armor", hair: "helmet" },
  },
  set: [
    { id: "platform", type: "box", at: [0, 0, -3.5], size: [7, 6, 7], material: "stone" },
    { id: "upper_stair", type: "stairs", from: [0, 6, 0], to: [0, 3, 4.8], width: 3, material: "stone" },
    { id: "landing", type: "box", at: [0, 0, 6.2], size: [4.4, 3, 2.8], material: "stone" },
    { id: "lower_stair", type: "stairs", from: [0, 3, 7.6], to: [0, 0, 12.4], width: 3, material: "stone" },
    { type: "stairs", from: [-8.2, 6, 0], to: [-8.2, 0, 12.4], width: 11.6, material: "moss" },
    { type: "stairs", from: [8.2, 6, 0], to: [8.2, 0, 12.4], width: 11.6, material: "moss" },
    { type: "box", at: [-8.2, 0, -3.5], size: [11.6, 6, 7], material: "moss" },
    { type: "box", at: [8.2, 0, -3.5], size: [11.6, 6, 7], material: "moss" },
    { id: "torii", type: "gate", style: "torii", at: [0, 6, -0.4], width: 4, height: 4, material: "red_lacquer" },
    { id: "shrine", type: "building", at: [4.6, 6, -2.6], size: [4, 3.2, 4.4], material: "wood", roof: "gable",
      door: { side: "right", glow: "warm" } },
    { id: "lantern", type: "lamp", kind: "stone_lantern", at: [1.7, 3, 6.4], height: 1.3, glow: "warm" },
    { type: "tree", kind: "conifer", height: 10, points: [[-3.6, -2], [-3.4, 3], [3.6, 3.5], [-3.8, 9], [3.8, 10], [-4.5, 14], [4.6, 15]] },
    { id: "pod_1", type: "glow", at: [-5, 0, 24], radius: 1.1, glow: "cold" },
    { id: "pod_2", type: "glow", at: [4, 0, 27], radius: 1.1, glow: "cold" },
    { id: "pod_3", type: "glow", at: [9, 0, 22], radius: 1.1, glow: "cold" },
  ],
  shots: [
    { shot: 1, camera: { subject: ["Aiko", "Trooper"], size: "extreme_wide", angle: "high", side: "back" },
      people: [
        { name: "Aiko", at: [1.0, 0.2], face: DOWN, pose: "brace", hold: { left: "rope" } },
        { name: "Ichiro Mabuchi", at: [-1.6, -0.5], face: DOWN, pose: "stand", hold: { left: "staff" } },
        { name: "Oru-Tessek", at: [1.0, 6.2], face: UP, pose: "stand", hold: { right: "blade" } },
        { name: "Trooper", at: [0.6, 9.4], face: UP, pose: "climb" },
        { name: "Trooper", at: [-0.8, 10.6], face: UP, pose: "climb" },
        { name: "Trooper", at: [1.0, 11.8], face: UP, pose: "climb" },
      ] },
    { shot: 2, camera: { subject: "Aiko", size: "medium_wide", angle: "low", side: "front_left" },
      people: [
        { name: "Aiko", at: [1.0, 0.2], face: DOWN, pose: "strike_up", hold: { right: "rope" } },
        { name: "Trooper", at: [1.0, 1.0], face: UP, pose: "climb" },
      ] },
    { shot: 3, camera: { subject: "Trooper", size: "medium_wide", angle: "high", side: "left" },
      people: [
        { name: "Trooper", at: [0.9, 1.3], face: DOWN, pose: "lie" },
        { name: "Trooper", at: [0.0, 2.2], face: UP, pose: "climb" },
      ] },
    { shot: 4, camera: { subject: "Ichiro Mabuchi", size: "full", side: "over_shoulder", over: "Oru-Tessek", lens: 50 },
      people: [
        { name: "Ichiro Mabuchi", at: [-1.6, -0.5], face: DOWN, pose: "offer", hold: { right: "bowl" } },
        { name: "Oru-Tessek", at: [1.0, 6.2], face: UP, pose: "stand", hold: { right: "blade" } },
      ] },
    { shot: 5, camera: { subject: "Oru-Tessek", size: "medium_close", angle: "high", side: "front" },
      people: [{ name: "Oru-Tessek", at: [1.0, 6.2], face: UP, pose: "turn_head", hold: { right: "blade" } }] },
    { shot: 6, camera: { subject: "Oru-Tessek", size: "full", side: "over_shoulder", over: "Aiko", lens: 45 },
      people: [
        { name: "Aiko", at: [1.0, 0.2], face: DOWN, pose: "brace", hold: { left: "rope" } },
        { name: "Oru-Tessek", at: [1.0, 7.4], face: UP, pose: "stand", hold: { right: "blade" } },
      ] },
    { shot: 7, camera: { subject: "Aiko", size: "medium", side: "front_left" },
      people: [{ name: "Aiko", at: [1.0, 0.2], face: DOWN, pose: "whip", hold: { right: "rope" } }] },
    { shot: 8, camera: { subject: "Oru-Tessek", size: "medium_wide", angle: "low", side: "front" },
      people: [{ name: "Oru-Tessek", at: [1.0, 8.0], face: UP, pose: "raise", hold: { right: "blade" } }] },
    { shot: 9, camera: { subject: "Trooper", size: "medium", side: "back_right" },
      people: [{ name: "Trooper", at: [0.6, 10.6], face: UP, pose: "climb" }] },
    { shot: 10, camera: { subject: "Aiko", size: "wide", side: "over_shoulder", over: "Oru-Tessek", lens: 28 },
      people: [
        { name: "Oru-Tessek", at: [1.0, 8.0], face: UP, pose: "swing", hold: { right: "blade" } },
        { name: "Aiko", at: [1.0, 6.3, 0.3], face: DOWN, pose: "airborne" },
      ] },
    { shot: 11, camera: { subject: "shrine.door", size: "full", side: "front_left" },
      people: [], props: [{ item: "rope", at: [2.4, 7.0, -1.6] }] },
    { shot: 12, camera: { subject: "Aiko", size: "full", angle: "low", side: "front_right" },
      people: [{ name: "Aiko", at: [1.1, -0.1], face: DOWN, pose: "crouch" }] },
  ],
};

/** The harness project's THE_DOOR scene (five shots of Mara in her watch shop at night), as a layout,
 *  so `/ui/storyboard` can run the real render-and-record flow with no session. */
export const SHOP: SceneLayout = {
  v: 1,
  world: { ground: "tile", sky: "interior", weather: "clear" },
  cast: { "Mara Vale": { build: "woman", height: 1.68, outfit: "jacket", hair: "short" } },
  set: [
    { id: "floor", type: "floor", at: [0, 0, 0], size: [9, 7], material: "wood" },
    { type: "wall", from: [-4.5, -3.5], to: [4.5, -3.5], height: 3, material: "plaster" },
    { type: "wall", from: [-4.5, -3.5], to: [-4.5, 3.5], height: 3, material: "plaster" },
    { type: "wall", from: [4.5, -3.5], to: [4.5, 3.5], height: 3, material: "plaster" },
    { id: "front_door", type: "door", at: [3.2, 0, -3.4], width: 1.1, height: 2.2, glow: "cold" },
    { id: "counter", type: "furniture", kind: "counter", at: [-1.2, 0, -0.6], size: [3, 1, 0.7], material: "wood" },
    { type: "furniture", kind: "shelf", at: [-3.6, 0, -3.1], size: [1.4, 2.2, 0.4] },
    { type: "furniture", kind: "shelf", at: [-1.8, 0, -3.1], size: [1.4, 2.2, 0.4] },
    { type: "lamp", kind: "lantern", at: [-1.2, 1.0, -0.6], height: 0.5, glow: "warm" },
    { type: "light", at: [0, 2.8, 1], glow: "warm", strength: 6 },
  ],
  shots: [
    { shot: 1, camera: { subject: ["Mara Vale", "front_door"], size: "wide", side: "front", angle: "high" },
      people: [{ name: "Mara Vale", at: [-1.2, 0.2], face: 0, pose: "look_up" }] },
    { shot: 2, camera: { subject: "Mara Vale", size: "medium_close", side: "front_left" },
      people: [{ name: "Mara Vale", at: [0.8, -1.2], face: "toward:front_door", pose: "walk" }] },
    { shot: 3, camera: { subject: "Mara Vale", size: "wide", side: "back_right" },
      people: [{ name: "Mara Vale", at: [2.4, -2.2], face: "toward:front_door", pose: "stand" }] },
    { shot: 4, camera: { subject: "Mara Vale", size: "medium_close", side: "right" },
      people: [{ name: "Mara Vale", at: [3.0, -2.7], face: "toward:front_door", pose: "reach" }] },
    { shot: 5, camera: { subject: "Mara Vale", size: "full", side: "front", angle: "low" },
      people: [{ name: "Mara Vale", at: [2.6, -1.8], face: "toward:front_door", pose: "step_back" }] },
  ],
};
