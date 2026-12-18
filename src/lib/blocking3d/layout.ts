/**
 * The 3D blocking layout of one scene: the set, who stands where in each shot, and each shot's camera.
 *
 * Written by the worker's layout stage (`worker/layout3d.py`, which owns the contract the model is given
 * and the authoritative normalisation) and stored on `scenes.meta.layout3d`. This module is the
 * renderer's side of it: the types, plus a tolerant pass that fills defaults and drops what cannot be
 * drawn, because a layout written by an older worker or edited by hand must still render rather than
 * throw in the middle of a storyboard page.
 *
 * Units are metres. y is up; the ground is y = 0 unless a floor or platform says otherwise. Yaw is in
 * degrees around y, and 0 means "faces +z". A figure's right hand is on its -x side.
 */
import { POSE_NAMES, type PoseName } from "./poses.ts";

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

export const MATERIALS = [
  "stone", "wood", "red_lacquer", "metal", "concrete", "brick", "plaster", "glass", "fabric", "foliage",
  "dirt", "grass", "moss", "sand", "snow", "water", "tile", "asphalt", "carpet", "dark", "white",
  "glow_warm", "glow_cold",
] as const;
export type Material = (typeof MATERIALS)[number];

export const PIECE_TYPES = [
  "floor", "box", "stairs", "wall", "building", "gate", "post", "tree", "lamp", "rail", "door", "window",
  "furniture", "vehicle", "rock", "water", "light", "glow",
] as const;
export type PieceType = (typeof PIECE_TYPES)[number];

export interface Piece {
  id?: string;
  type: PieceType;
  /** floor/box/building/gate/post/lamp/door/window/furniture/vehicle/rock/water/light/glow: bottom centre */
  at?: Vec3;
  /** box/building/furniture: [w, h, d]; floor/water: [w, d] */
  size?: number[];
  /** stairs: bottom-step front edge centre -> top edge centre. wall/rail: one end -> the other. */
  from?: number[];
  to?: number[];
  /** trees: one [x, z] or many */
  points?: Vec2[];
  width?: number;
  height?: number;
  thickness?: number;
  radius?: number;
  yaw?: number;
  material?: Material;
  kind?: string;
  style?: string;
  glow?: "warm" | "cold" | "white" | "red" | "green" | "purple" | null;
  strength?: number;
  /** building: which face carries the door, and whether it glows */
  door?: { side?: "front" | "back" | "left" | "right"; glow?: "warm" | "cold" | null };
  roof?: "flat" | "gable" | "pagoda" | "none";
}

export const BUILDS = ["woman", "man", "girl", "boy", "large", "creature"] as const;
export type Build = (typeof BUILDS)[number];
export const OUTFITS = ["jacket", "robe", "coat", "armor", "dress", "suit", "plain", "cloak"] as const;
export type Outfit = (typeof OUTFITS)[number];
export const HAIRS = ["ponytail", "short", "long", "bald", "helmet", "hood", "bun"] as const;
export type Hair = (typeof HAIRS)[number];

export interface CastMember {
  build?: Build;
  /** standing height in metres */
  height?: number;
  outfit?: Outfit;
  hair?: Hair;
  /** a glowing chest (power core, ribcage) */
  glow?: boolean;
}

export const ITEMS = [
  "sword", "blade", "knife", "staff", "spear", "bowl", "cup", "rope", "gun", "lantern", "torch", "bag", "book",
  "phone", "box", "bottle", "umbrella", "paper", "shield",
] as const;
export type Item = (typeof ITEMS)[number];

export interface Placement {
  name: string;
  /** [x, z] stands on whatever is under it; [x, y, z] pins the feet (airborne, on a roof) */
  at: number[];
  /** degrees, or "toward:<name or piece id>" / "away:<name or piece id>" */
  face?: number | string;
  pose?: PoseName;
  hold?: { right?: Item; left?: Item };
}

export interface LooseProp {
  item: Item;
  at: Vec3;
  yaw?: number;
}

export const SIZES = [
  "extreme_wide", "wide", "full", "medium_wide", "medium", "medium_close", "close", "extreme_close", "insert",
] as const;
export type ShotSize = (typeof SIZES)[number];
export const ANGLES = ["eye", "low", "high", "overhead", "worm", "dutch"] as const;
export type Angle = (typeof ANGLES)[number];
export const SIDES = [
  "front", "front_left", "front_right", "left", "right", "back", "back_left", "back_right", "over_shoulder",
] as const;
export type Side = (typeof SIDES)[number];

export interface CameraSpec {
  /** who or what the shot is on: a cast name, several, a piece id, or a point */
  subject: string | string[] | Vec3;
  size: ShotSize;
  angle?: Angle;
  side?: Side;
  /** over_shoulder: whose shoulder the camera looks past */
  over?: string;
  /** focal length in mm (full-frame); chosen from the size when absent */
  lens?: number;
  /** explicit override, used as given when both are present */
  eye?: Vec3;
  look_at?: Vec3;
}

export interface ShotLayout {
  /** 1-based shot number inside the scene, in the scene's own order */
  shot: number;
  /** the beat this shot was laid out for, when the layout stage knew it */
  beat_id?: string;
  people: Placement[];
  props?: LooseProp[];
  camera: CameraSpec;
}

export interface SceneLayout {
  v: 1;
  world: { ground?: Material; sky?: "night" | "day" | "dusk" | "dawn" | "overcast" | "interior"; weather?: "clear" | "rain" | "snow" | "fog" };
  set: Piece[];
  cast: Record<string, CastMember>;
  shots: ShotLayout[];
}

const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const vec = (v: unknown, n: number): number[] | null =>
  Array.isArray(v) && v.length >= n && v.slice(0, n).every((x) => typeof x === "number" && Number.isFinite(x))
    ? (v.slice(0, n) as number[]) : null;
const pick = <T extends string>(v: unknown, list: readonly T[], d: T | undefined): T | undefined =>
  typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : d;

/**
 * Fill defaults and drop what cannot be drawn. Never throws: an unreadable layout comes back with an
 * empty set and no shots, which the caller reports as "no layout" rather than rendering nonsense.
 */
export function normalizeLayout(raw: unknown): SceneLayout {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const w = (r.world && typeof r.world === "object" ? r.world : {}) as Record<string, unknown>;
  const set: Piece[] = [];
  for (const p of Array.isArray(r.set) ? r.set : []) {
    if (!p || typeof p !== "object" || !(PIECE_TYPES as readonly string[]).includes(p.type)) continue;
    const q: Piece = { ...p, material: pick(p.material, MATERIALS, undefined) };
    if (p.at) q.at = (vec(p.at, 3) as Vec3) ?? undefined;
    if (p.type === "tree") {
      const pts = Array.isArray(p.points) ? p.points : p.at ? [[p.at[0], p.at[2] ?? p.at[1]]] : [];
      q.points = pts.map((x: unknown) => vec(x, 2)).filter(Boolean) as Vec2[];
      if (!q.points.length) continue;
    } else if (p.type === "stairs" || p.type === "rail") {
      if (!vec(p.from, 3) || !vec(p.to, 3)) continue;
    } else if (p.type === "wall") {
      if (!vec(p.from, 2) || !vec(p.to, 2)) continue;
    } else if (!q.at) continue;
    set.push(q);
  }
  const cast: Record<string, CastMember> = {};
  for (const [name, c] of Object.entries(r.cast && typeof r.cast === "object" ? r.cast : {})) {
    const m = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
    cast[name] = {
      build: pick(m.build, BUILDS, "man"),
      height: Math.min(3.2, Math.max(0.6, num(m.height, m.build === "woman" ? 1.65 : 1.75))),
      outfit: pick(m.outfit, OUTFITS, "plain"),
      hair: pick(m.hair, HAIRS, "short"),
      glow: m.glow === true,
    };
  }
  const shots: ShotLayout[] = [];
  for (const s of Array.isArray(r.shots) ? r.shots : []) {
    if (!s || typeof s !== "object" || !s.camera) continue;
    const people: Placement[] = [];
    for (const p of Array.isArray(s.people) ? s.people : []) {
      if (!p || typeof p.name !== "string") continue;
      const at = vec(p.at, 3) ?? vec(p.at, 2);
      if (!at) continue;
      if (!cast[p.name]) cast[p.name] = { build: "man", height: 1.75, outfit: "plain", hair: "short" };
      const hold = p.hold && typeof p.hold === "object" ? {
        right: pick(p.hold.right, ITEMS, undefined), left: pick(p.hold.left, ITEMS, undefined),
      } : undefined;
      people.push({ name: p.name, at, face: typeof p.face === "number" || typeof p.face === "string" ? p.face : 0,
        pose: pick(p.pose, POSE_NAMES, "stand"), hold });
    }
    const c = s.camera as Record<string, any>;
    const subject = typeof c.subject === "string" || (Array.isArray(c.subject) && c.subject.every((x: unknown) => typeof x === "string"))
      ? c.subject : (vec(c.subject, 3) as Vec3 | null) ?? (people[0]?.name ?? [0, 1, 0]);
    shots.push({
      shot: Math.max(1, Math.round(num(s.shot, shots.length + 1))),
      ...(typeof s.beat_id === "string" ? { beat_id: s.beat_id } : {}),
      people,
      props: (Array.isArray(s.props) ? s.props : [])
        .filter((x: any) => x && vec(x.at, 3) && (ITEMS as readonly string[]).includes(x.item)),
      camera: {
        subject,
        size: pick(c.size, SIZES, "medium") as ShotSize,
        angle: pick(c.angle, ANGLES, "eye"),
        side: pick(c.side, SIDES, "front"),
        over: typeof c.over === "string" ? c.over : undefined,
        lens: typeof c.lens === "number" ? Math.min(200, Math.max(12, c.lens)) : undefined,
        eye: (vec(c.eye, 3) as Vec3 | null) ?? undefined,
        look_at: (vec(c.look_at, 3) as Vec3 | null) ?? undefined,
      },
    });
  }
  shots.sort((a, b) => a.shot - b.shot);
  return {
    v: 1,
    world: {
      ground: pick(w.ground, MATERIALS, "dirt"),
      sky: pick(w.sky, ["night", "day", "dusk", "dawn", "overcast", "interior"] as const, "day"),
      weather: pick(w.weather, ["clear", "rain", "snow", "fog"] as const, "clear"),
    },
    set, cast, shots,
  };
}

/**
 * The shot of a layout for a beat: by the beat's id when the layout recorded it (a beat inserted
 * after the layout was made then has no shot, rather than borrowing its neighbour's), else by its
 * 1-based position in the scene.
 */
export function shotFor(layout: SceneLayout, beatId: string | null, n: number): ShotLayout | null {
  if (beatId && layout.shots.some((s) => s.beat_id)) return layout.shots.find((s) => s.beat_id === beatId) ?? null;
  return layout.shots.find((s) => s.shot === n) ?? null;
}
