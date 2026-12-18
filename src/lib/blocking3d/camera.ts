/**
 * Turn a shot's camera words (who, how big, from which side and height) into a camera position.
 *
 * The layout model is told to describe a camera the way a storyboard does, because numbers it invents
 * for an eye point routinely land inside a wall or frame nothing. Pure arithmetic; the renderer then
 * pulls the camera in front of anything that blocks the view (that needs the scene, so it lives there).
 */
import type { Angle, CameraSpec, ShotSize, Side, Vec3 } from "./layout.ts";

/** What a camera frames. */
export interface Subject {
  /** middle of the thing (or group), in world space */
  center: Vec3;
  /** vertical extent of the thing (or group) */
  height: number;
  /** horizontal extent */
  span: number;
  /** its lowest point */
  ground: number;
  /** the scale a shot size is measured against: a person's height, or an object's */
  unit: number;
  /** where a close framing aims: a person's eyes, an object's middle */
  aimY: number;
  /** degrees, 0 = faces +z; undefined for things without a front */
  facing?: number;
}

export interface SolvedCamera {
  eye: Vec3;
  target: Vec3;
  /** vertical field of view in degrees */
  fovV: number;
  /** roll in degrees (dutch angle) */
  roll: number;
}

const DEG = Math.PI / 180;

/** Default focal length per size, full-frame mm. */
export const LENS: Record<ShotSize, number> = {
  extreme_wide: 20, wide: 24, full: 32, medium_wide: 35, medium: 40, medium_close: 50, close: 60,
  extreme_close: 85, insert: 60,
};

/** Frame height as a multiple of the subject's unit (a person's height). */
export const COVER: Record<ShotSize, number> = {
  extreme_wide: 8, wide: 3.2, full: 1.25, medium_wide: 0.85, medium: 0.6, medium_close: 0.42, close: 0.27,
  extreme_close: 0.15, insert: 0.5,
};

/** Where on a person a framing aims, as a fraction of their height above their feet. */
export const AIM: Record<ShotSize, number> = {
  extreme_wide: 0.5, wide: 0.55, full: 0.52, medium_wide: 0.68, medium: 0.76, medium_close: 0.82, close: 0.88,
  extreme_close: 0.9, insert: 0.5,
};

/** The sizes that frame a whole group or place rather than one face. */
export const GROUP_SIZES = new Set<ShotSize>(["extreme_wide", "wide", "full"]);

/** Elevation of the camera above the aim point, degrees. */
const ELEV: Record<Angle, number> = { eye: 0, low: -14, high: 30, overhead: 68, worm: -28, dutch: 0 };

/** Degrees turned from the subject's facing; positive turns toward the subject's LEFT (+x when facing +z). */
const SIDE: Record<Exclude<Side, "over_shoulder">, number> = {
  front: 0, front_left: 35, front_right: -35, left: 90, right: -90, back: 180, back_left: 145, back_right: -145,
};

export const vfovFromLens = (mm: number, aspect = 16 / 9) => 2 * Math.atan((36 / aspect) / 2 / mm) / DEG;

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];

/** Merge several subjects into one framing (a two-shot frames both). */
export function mergeSubjects(list: Subject[]): Subject {
  if (list.length === 1) return list[0];
  const xs = list.map((s) => s.center[0]), zs = list.map((s) => s.center[2]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cz = (Math.min(...zs) + Math.max(...zs)) / 2;
  const ground = Math.min(...list.map((s) => s.ground));
  const top = Math.max(...list.map((s) => s.ground + s.height));
  const spread = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs));
  const facings = list.map((s) => s.facing).filter((f): f is number => typeof f === "number");
  let facing: number | undefined;
  if (facings.length) {
    const vx = facings.reduce((a, f) => a + Math.sin(f * DEG), 0), vz = facings.reduce((a, f) => a + Math.cos(f * DEG), 0);
    // facing roughly the same way: film the way they face. Facing each other: film across the line between them.
    facing = Math.hypot(vx, vz) > 0.3 * facings.length ? Math.atan2(vx, vz) / DEG
      : Math.atan2(xs[xs.length - 1] - xs[0], zs[zs.length - 1] - zs[0]) / DEG + 90;
  }
  return {
    center: [cx, (ground + top) / 2, cz],
    height: top - ground,
    span: Math.max(spread + 0.6, ...list.map((s) => s.span)),
    ground,
    unit: Math.max(...list.map((s) => s.unit)),
    aimY: list.reduce((a, s) => a + s.aimY, 0) / list.length,
    facing,
  };
}

/**
 * Solve a camera from its words. `over` is the person whose shoulder an over-the-shoulder shot looks
 * past (their head position and facing).
 */
export function solveCamera(
  spec: CameraSpec, subject: Subject, over?: { head: Vec3; facing: number }, aspect = 16 / 9,
  /** degrees added to the bearing and the elevation the words give; the renderer's visibility search */
  tweak: { az?: number; el?: number; back?: number } = {},
): SolvedCamera {
  const lens = spec.lens ?? LENS[spec.size];
  const fovV = vfovFromLens(lens, aspect);
  const roll = spec.angle === "dutch" ? 18 : 0;
  if (spec.eye && spec.look_at) return { eye: spec.eye, target: spec.look_at, fovV, roll };

  const group = GROUP_SIZES.has(spec.size);
  // frame height in metres: the size's multiple of a person, and never less than what holds the group
  let frameH = COVER[spec.size] * Math.max(0.2, subject.unit);
  frameH = Math.max(frameH, (subject.span * 1.15) / aspect);
  if (group) frameH = Math.max(frameH, subject.height * 1.25);
  const aimY = group ? subject.center[1] : subject.aimY;
  const target: Vec3 = [subject.center[0], aimY, subject.center[2]];
  const dist = frameH / 2 / Math.tan((fovV / 2) * DEG);

  if (spec.side === "over_shoulder" && over) {
    // Behind the near person, on the line from the subject through their head, offset far enough to one
    // side that the line of sight clears their body. The near head then sits near one edge of the frame
    // and the subject near the middle. With a long lens (a far subject) that means standing well back,
    // as a long-lens over-the-shoulder does: an offset fixed beside the shoulder either left the
    // shoulder out of frame or, pushed in, filled the frame with the near person's back.
    const h = over.head;
    let ux = h[0] - target[0], uz = h[2] - target[2];
    const sep = Math.hypot(ux, uz) || 1;
    ux /= sep; uz /= sep;
    const lat = 0.42 * Math.max(0.6, subject.unit / 1.74);
    const wide = vfovFromLens(24, aspect), long = vfovFromLens(200, aspect);
    let fov = Math.min(wide, Math.max(long, (2 * Math.atan(frameH / 2 / sep)) / DEG));
    const halfH = (f: number) => Math.atan(Math.tan((f / 2) * DEG) * aspect);
    // the near head at 55% of the way from the centre to the frame's edge
    let back = lat / Math.tan(0.55 * halfH(fov));
    const cap = Math.max(0.8, tweak.back ?? 8);
    if (back > cap) {
      back = cap;
      const half = Math.atan(lat / back) / 0.55;
      fov = Math.min(wide, (2 * Math.atan(Math.tan(half) / aspect)) / DEG);
    }
    // Height: on the line from the subject through the near head, raised so that head sits in the lower
    // part of the frame. A fixed height above the head loses it out of the bottom of a long lens the
    // moment the subject is above it (a stair, a balcony).
    const slope = (h[1] - target[1]) / sep;
    const y = h[1] + slope * back + back * Math.tan(0.45 * (fov / 2) * DEG);
    // screen right, looking from the near person toward the subject, is (uz, 0, -ux)
    const eye: Vec3 = [h[0] + ux * back + uz * lat, y, h[2] + uz * back - ux * lat];
    return { eye, target, fovV: fov, roll };
  }

  const face = subject.facing ?? 0;
  const side = spec.side && spec.side !== "over_shoulder" ? spec.side : "front";
  const az = (face + SIDE[side] + (tweak.az ?? 0)) * DEG;
  const el = Math.min(80, ELEV[spec.angle ?? "eye"] + (tweak.el ?? 0)) * DEG;
  const dir: Vec3 = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
  let eye = add(target, scale(dir, dist));
  // a low or worm's-eye camera sits near the ground and looks up; it does not tunnel below it
  if (spec.angle === "low") eye = [eye[0], Math.max(subject.ground + 0.45, Math.min(eye[1], subject.ground + 0.9)), eye[2]];
  if (spec.angle === "worm") eye = [eye[0], subject.ground + 0.18, eye[2]];
  if (eye[1] < subject.ground + 0.12) eye = [eye[0], subject.ground + 0.12, eye[2]];
  return { eye, target, fovV, roll };
}

/**
 * The order the renderer tries camera bearings and heights in when the one the words give cannot see
 * its subject: small turns first, then wider ones, then the same set from higher up. The first that
 * sees everything wins, so a clear shot is always the one the layout asked for.
 */
export const VIEW_SEARCH: { az: number; el: number }[] = [
  ...[0, 20, -20, 40, -40, 65, -65, 95, -95, 130, -130, 180].map((az) => ({ az, el: 0 })),
  ...[0, 20, -20, 40, -40, 65, -65].map((az) => ({ az, el: 25 })),
  ...[0, 40, -40, 90, -90].map((az) => ({ az, el: 50 })),
];
