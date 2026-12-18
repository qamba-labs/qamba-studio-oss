/**
 * The blocking renderer: a scene layout + a shot number -> one 16:9 still.
 *
 * three.js in the page (WebGL), lazily imported so the app's main bundle does not carry it. Bodies are
 * Quaternius' CC0 base characters posed from the pose library, dressed in simple garment shapes in each
 * character's colour key; the set is built from a small library of piece types with Poly Haven (CC0)
 * stone and wood. Measured on scene 1 of the test project: about 0.1 s a frame once warm on an M3.
 *
 * The frame is a REFERENCE for an image model, not art: it decides where the camera is and where each
 * person stands. Everything here is in service of that being readable — a face on every head (so facing
 * is never ambiguous), distinct colours, real shadows and fog so depth reads, and nothing photoreal
 * enough to be copied as a look.
 */
import { castColors } from "./palette.ts";
import { AIM, COVER, GROUP_SIZES, VIEW_SEARCH, mergeSubjects, solveCamera, type SolvedCamera, type Subject } from "./camera.ts";
import { JOINTS, POSES, type Joint, type PoseName } from "./poses.ts";
import type { CastMember, Item, Piece, SceneLayout, ShotLayout, Vec3 } from "./layout.ts";

type Three = typeof import("three");
interface Addons {
  GLTFLoader: any; SkeletonUtils: any; EffectComposer: any; RenderPass: any; GTAOPass: any;
  UnrealBloomPass: any; OutputPass: any;
}

let libP: Promise<{ THREE: Three; A: Addons }> | null = null;
function loadLib() {
  libP ??= Promise.all([
    import("three"),
    import("three/addons/loaders/GLTFLoader.js"),
    import("three/addons/utils/SkeletonUtils.js"),
    import("three/addons/postprocessing/EffectComposer.js"),
    import("three/addons/postprocessing/RenderPass.js"),
    import("three/addons/postprocessing/GTAOPass.js"),
    import("three/addons/postprocessing/UnrealBloomPass.js"),
    import("three/addons/postprocessing/OutputPass.js"),
  ]).then(([THREE, g, su, ec, rp, ao, bl, op]) => ({
    THREE: THREE as Three,
    A: {
      GLTFLoader: (g as any).GLTFLoader, SkeletonUtils: su, EffectComposer: (ec as any).EffectComposer,
      RenderPass: (rp as any).RenderPass, GTAOPass: (ao as any).GTAOPass, UnrealBloomPass: (bl as any).UnrealBloomPass,
      OutputPass: (op as any).OutputPass,
    },
  }));
  return libP;
}

/** Where the CC0 kit is served from (public/blocking/kit). */
export function kitBase(): string {
  const base = (import.meta as any).env?.BASE_URL ?? "/";
  return `${base.endsWith("/") ? base : base + "/"}blocking/kit/`;
}

const DEG = Math.PI / 180;
const FIG = 1.74; // height of the pose tables' figure

export interface RenderOptions {
  width?: number;
  height?: number;
  /** "image/jpeg" (default, smaller upload) or "image/png" */
  type?: string;
  quality?: number;
}

/**
 * Holds one WebGL context and the loaded kit, so a whole scene renders without reloading either.
 * Call `dispose()` when done: a page may hold only a handful of WebGL contexts at once.
 */
export class BlockingRenderer {
  private T!: Three;
  private A!: Addons;
  private renderer: any;
  private chars: Record<"woman" | "man", any> = {} as any;
  private tex: Record<string, { map: any; normalMap: any; roughnessMap: any }> = {};
  readonly width: number;
  /** The people the last drawn frame shows (see `build`), in layout order. */
  lastVisible: string[] = [];
  readonly height: number;

  constructor(opts: { width?: number; height?: number } = {}) {
    this.width = opts.width ?? 1280;
    this.height = opts.height ?? 720;
  }

  async init(): Promise<this> {
    const { THREE, A } = await loadLib();
    this.T = THREE; this.A = A;
    const canvas = document.createElement("canvas");
    const r = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    r.setPixelRatio(1);
    r.setSize(this.width, this.height, false);
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.AgXToneMapping;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    this.renderer = r;
    const kit = kitBase();
    const loader = new A.GLTFLoader();
    const [woman, man] = await Promise.all([loader.loadAsync(kit + "woman.gltf"), loader.loadAsync(kit + "man.gltf")]);
    this.chars = { woman: woman.scene, man: man.scene };
    const TL = new THREE.TextureLoader();
    const load = async (n: string, srgb: boolean) => {
      const t = await TL.loadAsync(kit + n);
      t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8;
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      return t;
    };
    for (const k of ["stone", "wall", "wood"]) {
      const [map, normalMap, roughnessMap] = await Promise.all([load(`${k}_diff.jpg`, true), load(`${k}_nor.jpg`, false), load(`${k}_rough.jpg`, false)]);
      this.tex[k] = { map, normalMap, roughnessMap };
    }
    return this;
  }

  dispose() {
    this.renderer?.dispose();
    this.renderer?.forceContextLoss?.();
  }

  /** Render one shot of a layout. Resolves to an encoded image. */
  async render(layout: SceneLayout, shotNo: number, opts: RenderOptions = {}): Promise<Blob> {
    const canvas = this.draw(layout, shotNo);
    return await new Promise<Blob>((ok, bad) =>
      canvas.toBlob((b: Blob | null) => (b ? ok(b) : bad(new Error("the blocking render produced no image"))),
        opts.type ?? "image/jpeg", opts.quality ?? 0.9));
  }

  /** Render one shot and return the canvas (for previews). */
  draw(layout: SceneLayout, shotNo: number): HTMLCanvasElement {
    const shot = layout.shots.find((s) => s.shot === shotNo);
    if (!shot) throw new Error(`the layout has no shot ${shotNo}`);
    const built = this.build(layout, shot);
    this.lastVisible = built.visible;
    try {
      this.compose(built.scene, built.camera, layout).render();
    } finally {
      built.scene.traverse((o: any) => { o.geometry?.dispose?.(); });
    }
    return this.renderer.domElement as HTMLCanvasElement;
  }

  // ---------------------------------------------------------------- scene
  private col(hex: string | [number, number, number]) {
    const T = this.T;
    return typeof hex === "string" ? new T.Color(hex) : new T.Color().setRGB(hex[0] / 255, hex[1] / 255, hex[2] / 255, T.SRGBColorSpace);
  }

  private matCache = new Map<string, any>();
  /** set while a shot is being built: the height of whatever is walkable at (x, z) */
  private groundY: (x: number, z: number) => number = () => 0;
  private material(name: string | undefined, fallback = "stone"): any {
    const T = this.T;
    const k = name ?? fallback;
    const hit = this.matCache.get(k);
    if (hit) return hit;
    const std = (o: any) => new T.MeshStandardMaterial(o);
    const rgb = (r: number, g: number, b: number) => this.col([r, g, b]);
    let m: any;
    switch (k) {
      case "stone": m = std({ ...this.tex.stone, roughness: 1, color: 0xc8ccd0 }); break;
      case "brick": case "concrete": case "plaster": m = std({ ...this.tex.wall, roughness: 1, color: k === "brick" ? 0xc08070 : 0xc8c4bc }); break;
      case "wood": m = std({ ...this.tex.wood, roughness: 1, color: 0xa07a5a }); break;
      case "red_lacquer": m = std({ color: rgb(196, 52, 36), roughness: 0.42 }); break;
      case "metal": m = std({ color: rgb(150, 155, 165), roughness: 0.35, metalness: 0.7 }); break;
      case "glass": m = std({ color: rgb(180, 210, 230), roughness: 0.05, transparent: true, opacity: 0.35 }); break;
      case "fabric": case "carpet": m = std({ color: rgb(120, 60, 60), roughness: 0.95 }); break;
      case "foliage": m = std({ color: rgb(30, 60, 40), roughness: 0.9, flatShading: true }); break;
      case "dirt": m = std({ color: rgb(92, 78, 60), roughness: 1 }); break;
      case "grass": m = std({ color: rgb(68, 104, 58), roughness: 1 }); break;
      case "moss": m = std({ color: rgb(62, 86, 56), roughness: 1 }); break;
      case "sand": m = std({ color: rgb(196, 178, 140), roughness: 1 }); break;
      case "snow": m = std({ color: rgb(235, 240, 245), roughness: 0.9 }); break;
      case "water": m = std({ color: rgb(40, 70, 95), roughness: 0.08, metalness: 0.2 }); break;
      case "tile": m = std({ ...this.tex.stone, roughness: 0.6, color: 0xe0ddd5 }); break;
      case "asphalt": m = std({ color: rgb(52, 54, 58), roughness: 0.95 }); break;
      case "dark": m = std({ color: rgb(28, 30, 34), roughness: 0.7 }); break;
      case "white": m = std({ color: rgb(225, 225, 220), roughness: 0.6 }); break;
      case "glow_warm": m = std({ color: rgb(255, 196, 120), emissive: rgb(255, 170, 80), emissiveIntensity: 1.2 }); break;
      case "glow_cold": m = std({ color: rgb(210, 238, 255), emissive: rgb(150, 210, 255), emissiveIntensity: 2.5 }); break;
      default: m = std({ color: rgb(150, 150, 150), roughness: 0.8 });
    }
    this.matCache.set(k, m);
    return m;
  }

  private glowColor(g?: string | null): [number, number, number] {
    switch (g) {
      case "cold": return [140, 205, 255];
      case "white": return [255, 250, 240];
      case "red": return [255, 80, 70];
      case "green": return [110, 255, 140];
      case "purple": return [190, 120, 255];
      default: return [255, 170, 90];
    }
  }

  private mesh(geo: any, mat: any, cast = true) {
    const m = new this.T.Mesh(geo, mat);
    m.castShadow = cast; m.receiveShadow = true;
    return m;
  }

  /** A box whose UVs are in metres, so stone and wood do not stretch. */
  private box(size: number[], mat: any) {
    const T = this.T;
    const g = new T.BoxGeometry(size[0], size[1], size[2]);
    if (mat.map) {
      const uv = g.attributes.uv, n = g.attributes.normal;
      for (let i = 0; i < uv.count; i++) {
        const ax = Math.abs(n.getX(i)), ay = Math.abs(n.getY(i));
        const sx = ax > 0.5 ? size[2] : size[0], sy = ay > 0.5 ? size[2] : size[1];
        uv.setXY(i, uv.getX(i) * sx / 2, uv.getY(i) * sy / 2);
      }
    }
    return this.mesh(g, mat);
  }

  private tube(a: any, b: any, ra: number, rb: number, mat: any, open = false) {
    const T = this.T;
    const len = Math.max(0.01, a.distanceTo(b));
    const m = this.mesh(new T.CylinderGeometry(rb, ra, len, 18, 1, open), mat);
    m.position.copy(a).add(b).multiplyScalar(0.5);
    m.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), b.clone().sub(a).normalize());
    return m;
  }

  private addLight(scene: any, at: number[], glow: [number, number, number], intensity: number, distance: number, shadow = false) {
    const l = new this.T.PointLight(this.col(glow), intensity, distance, 2);
    l.position.set(at[0], at[1], at[2]);
    if (shadow) { l.castShadow = true; l.shadow.mapSize.set(1024, 1024); l.shadow.bias = -0.002; }
    scene.add(l);
  }

  private piece(scene: any, p: Piece, walk: any[], solid: any[], ids: Map<string, { center: Vec3; size: number[]; yaw: number }>) {
    const T = this.T;
    const at = (p.at ?? [0, 0, 0]) as number[];
    const yaw = (p.yaw ?? 0) * DEG;
    const g = new T.Group();
    const keep = (center: Vec3, size: number[]) => { if (p.id) ids.set(p.id, { center, size, yaw: p.yaw ?? 0 }); };
    switch (p.type) {
      case "floor": {
        const s = p.size ?? [10, 10];
        const m = this.box([s[0], 0.1, s[1] ?? s[0]], this.material(p.material, "stone"));
        m.position.set(at[0], at[1] - 0.05, at[2]); m.rotation.y = yaw;
        g.add(m); walk.push(m); keep([at[0], at[1], at[2]], [s[0], 0.1, s[1] ?? s[0]]);
        break;
      }
      case "box": {
        const s = p.size ?? [1, 1, 1];
        const m = this.box(s, this.material(p.material, "stone"));
        m.position.set(at[0], at[1] + s[1] / 2, at[2]); m.rotation.y = yaw;
        g.add(m); walk.push(m); solid.push(m); keep([at[0], at[1] + s[1] / 2, at[2]], s);
        break;
      }
      case "stairs": {
        const a = new T.Vector3(...(p.from as Vec3)), b = new T.Vector3(...(p.to as Vec3));
        const rise = b.y - a.y, run = Math.hypot(b.x - a.x, b.z - a.z);
        const n = Math.max(1, Math.round(Math.abs(rise) / 0.18));
        const w = p.width ?? 2;
        const dir = Math.atan2(b.x - a.x, b.z - a.z);
        const mat = this.material(p.material, "stone");
        for (let i = 0; i < n; i++) {
          const t0 = i / n, t1 = (i + 1) / n;
          const top = a.y + rise * t1;
          const h = Math.max(0.05, top - Math.min(a.y, b.y) + 0.05);
          const depth = run / n;
          const m = this.box([w, h, depth + 0.01], mat);
          const tm = (t0 + t1) / 2;
          m.position.set(a.x + (b.x - a.x) * tm, top - h / 2, a.z + (b.z - a.z) * tm);
          m.rotation.y = dir;
          g.add(m); walk.push(m); solid.push(m);
        }
        keep([(a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2], [w, Math.abs(rise), run]);
        break;
      }
      case "wall": {
        const f = p.from as number[], t = p.to as number[];
        const y = (p.at?.[1] as number) ?? 0, h = p.height ?? 2.5, th = p.thickness ?? 0.25;
        const len = Math.hypot(t[0] - f[0], t[1] - f[1]);
        const m = this.box([th, h, len], this.material(p.material, "concrete"));
        m.position.set((f[0] + t[0]) / 2, y + h / 2, (f[1] + t[1]) / 2);
        m.rotation.y = Math.atan2(t[0] - f[0], t[1] - f[1]);
        g.add(m); solid.push(m); keep([(f[0] + t[0]) / 2, y + h / 2, (f[1] + t[1]) / 2], [th, h, len]);
        break;
      }
      case "building": {
        const s = p.size ?? [6, 3.5, 6];
        const body = this.box(s, this.material(p.material, "wood"));
        body.position.set(0, s[1] / 2, 0); g.add(body); solid.push(body);
        if (p.roof !== "flat" && p.roof !== "none") {
          const overhang = p.roof === "pagoda" ? 0.9 : 0.4;
          const roof = this.mesh(new T.ConeGeometry(Math.hypot(s[0], s[2]) / 2 + overhang, p.roof === "pagoda" ? s[1] * 0.45 : s[1] * 0.55, 4, 1), this.material("dark"));
          roof.position.set(0, s[1] + (p.roof === "pagoda" ? s[1] * 0.22 : s[1] * 0.27), 0); roof.rotation.y = Math.PI / 4;
          roof.scale.set(s[0] / Math.max(s[0], s[2]) * 1.0, 1, s[2] / Math.max(s[0], s[2]) * 1.0);
          g.add(roof); solid.push(roof);
        }
        if (p.door) {
          const side = p.door.side ?? "front";
          const dw = Math.min(1.6, s[0] * 0.35), dh = Math.min(2.2, s[1] * 0.7);
          const glow = p.door.glow;
          const dm = glow ? new T.MeshStandardMaterial({ color: this.col(this.glowColor(glow)), emissive: this.col(this.glowColor(glow)), emissiveIntensity: 0.35, side: T.DoubleSide })
            : this.material("dark");
          const door = this.mesh(new T.PlaneGeometry(dw, dh), dm, false);
          const off: Record<string, [number, number, number]> = {
            front: [0, dh / 2, s[2] / 2 + 0.02], back: [0, dh / 2, -s[2] / 2 - 0.02],
            left: [s[0] / 2 + 0.02, dh / 2, 0], right: [-s[0] / 2 - 0.02, dh / 2, 0],
          };
          const rot: Record<string, number> = { front: 0, back: Math.PI, left: Math.PI / 2, right: -Math.PI / 2 };
          door.position.set(...off[side]); door.rotation.y = rot[side];
          g.add(door);
          if (p.id) {
            const c = new T.Vector3(...off[side]).applyAxisAngle(new T.Vector3(0, 1, 0), yaw).add(new T.Vector3(at[0], at[1], at[2]));
            ids.set(`${p.id}.door`, { center: [c.x, c.y, c.z], size: [dw, dh, 0.1], yaw: (p.yaw ?? 0) + rot[side] / DEG });
          }
          if (glow) {
            const lp = new T.Vector3(...off[side]).multiplyScalar(1).add(new T.Vector3(0, 0.2, 0));
            const out = new T.Vector3(Math.sin(rot[side]), 0, Math.cos(rot[side])).multiplyScalar(1.4);
            lp.add(out).applyAxisAngle(new T.Vector3(0, 1, 0), yaw).add(new T.Vector3(at[0], at[1], at[2]));
            this.addLight(scene, [lp.x, lp.y, lp.z], this.glowColor(glow), 2.5, 9, true);
          }
        }
        g.position.set(at[0], at[1], at[2]); g.rotation.y = yaw;
        keep([at[0], at[1] + s[1] / 2, at[2]], s);
        scene.add(g);
        return;
      }
      case "gate": {
        const w = p.width ?? 4, h = p.height ?? 4;
        const style = p.style ?? "torii";
        const mat = this.material(p.material ?? (style === "torii" ? "red_lacquer" : "stone"));
        for (const x of [-w / 2 + 0.2, w / 2 - 0.2]) {
          const post = this.mesh(new T.CylinderGeometry(0.17, 0.2, h, 16), mat);
          post.position.set(x, h / 2, 0); g.add(post); solid.push(post);
        }
        if (style === "arch") {
          const arc = this.mesh(new T.TorusGeometry(w / 2 - 0.2, 0.18, 10, 24, Math.PI), mat);
          arc.position.set(0, h, 0); g.add(arc); solid.push(arc);
        } else {
          const top = this.box([w + (style === "torii" ? 1.0 : 0.2), 0.3, 0.45], mat);
          top.position.set(0, h + 0.1, 0); g.add(top); solid.push(top);
          if (style === "torii") { const nuki = this.box([w - 0.2, 0.2, 0.3], mat); nuki.position.set(0, h * 0.78, 0); g.add(nuki); solid.push(nuki); }
        }
        g.position.set(at[0], at[1], at[2]); g.rotation.y = yaw;
        keep([at[0], at[1] + h / 2, at[2]], [w, h, 0.5]);
        scene.add(g);
        return;
      }
      case "post": {
        const h = p.height ?? 3, r = p.radius ?? 0.2;
        const m = this.mesh(new T.CylinderGeometry(r, r * 1.1, h, 16), this.material(p.material, "wood"));
        m.position.set(at[0], at[1] + h / 2, at[2]); g.add(m); solid.push(m);
        keep([at[0], at[1] + h / 2, at[2]], [r * 2, h, r * 2]);
        break;
      }
      case "tree": {
        for (const pt of p.points ?? []) {
          const h = p.height ?? 9;
          const kind = p.kind ?? "conifer";
          const trunk = this.mesh(new T.CylinderGeometry(0.22, 0.32, h * 0.75, 10), this.material("wood"));
          const t = new T.Group();
          trunk.position.set(0, h * 0.375, 0); t.add(trunk);
          const leaf = this.material("foliage");
          if (kind === "conifer") {
            for (let i = 0; i < 4; i++) {
              const r = (h * 0.22) * (1.25 - i * 0.22);
              const c = this.mesh(new T.ConeGeometry(r, h * 0.3, 9), leaf);
              c.position.set(0, h * 0.42 + i * h * 0.15, 0); t.add(c);
            }
          } else if (kind === "palm") {
            for (let i = 0; i < 6; i++) {
              const f = this.mesh(new T.ConeGeometry(0.35, 2.4, 5), leaf);
              f.position.set(0, h * 0.75, 0); f.rotation.set(1.1, (i * Math.PI) / 3, 0); t.add(f);
            }
          } else if (kind !== "bare") {
            const c = this.mesh(new T.IcosahedronGeometry(h * 0.28, 1), leaf);
            c.position.set(0, h * 0.72, 0); t.add(c);
          }
          t.position.set(pt[0], (p.at?.[1] as number) ?? this.groundY(pt[0], pt[1]), pt[1]);
          g.add(t);
          t.traverse((o: any) => { if (o.isMesh) solid.push(o); });
        }
        scene.add(g);
        return;
      }
      case "lamp": {
        const kind = p.kind ?? "stone_lantern";
        const glow = this.glowColor(p.glow ?? "warm");
        const h = p.height ?? (kind === "street" ? 3.5 : kind === "stone_lantern" ? 1.3 : 1.0);
        if (kind === "stone_lantern") {
          const base = this.box([0.45, h * 0.55, 0.45], this.material("stone"));
          base.position.set(0, h * 0.275, 0); g.add(base);
          const fire = this.box([0.4, h * 0.22, 0.4], new T.MeshStandardMaterial({ color: this.col(glow), emissive: this.col(glow), emissiveIntensity: 0.8 }));
          fire.position.set(0, h * 0.66, 0); g.add(fire);
          const cap = this.mesh(new T.ConeGeometry(0.42, h * 0.25, 4), this.material("stone"));
          cap.position.set(0, h * 0.89, 0); cap.rotation.y = Math.PI / 4; g.add(cap);
        } else {
          if (kind === "street") { const pole = this.mesh(new T.CylinderGeometry(0.06, 0.08, h, 8), this.material("metal")); pole.position.set(0, h / 2, 0); g.add(pole); }
          const bulb = this.mesh(new T.SphereGeometry(kind === "candle" ? 0.05 : 0.2, 16, 12), new T.MeshStandardMaterial({ color: this.col(glow), emissive: this.col(glow), emissiveIntensity: 2 }), false);
          bulb.position.set(0, h, 0); g.add(bulb);
        }
        g.position.set(at[0], at[1], at[2]); scene.add(g);
        g.traverse((o: any) => { if (o.isMesh) solid.push(o); });
        this.addLight(scene, [at[0], at[1] + h * 0.7, at[2]], glow, clampStrength(p.strength, kind === "street" ? 12 : 2.5, kind === "street" ? 20 : 5), kind === "street" ? 16 : 7);
        keep([at[0], at[1] + h / 2, at[2]], [0.5, h, 0.5]);
        return;
      }
      case "rail": {
        const a = new T.Vector3(...(p.from as Vec3)), b = new T.Vector3(...(p.to as Vec3));
        const h = p.height ?? 0.9;
        const mat = this.material(p.material, "wood");
        const len = a.distanceTo(b);
        const n = Math.max(2, Math.round(len / 1.5) + 1);
        for (let i = 0; i < n; i++) {
          const q = a.clone().lerp(b, i / (n - 1));
          const post = this.box([0.1, h, 0.1], mat); post.position.set(q.x, q.y + h / 2, q.z); g.add(post);
        }
        const top = this.box([0.08, 0.08, len], mat);
        top.position.copy(a).add(b).multiplyScalar(0.5).add(new T.Vector3(0, h, 0));
        top.rotation.y = Math.atan2(b.x - a.x, b.z - a.z); g.add(top);
        g.traverse((o: any) => { if (o.isMesh) solid.push(o); });
        keep([(a.x + b.x) / 2, (a.y + b.y) / 2 + h / 2, (a.z + b.z) / 2], [0.1, h, len]);
        break;
      }
      case "door": case "window": {
        const w = p.width ?? (p.type === "door" ? 1.1 : 1.2), h = p.height ?? (p.type === "door" ? 2.1 : 1.1);
        const glow = p.glow ? this.glowColor(p.glow) : null;
        const mat = glow ? new T.MeshStandardMaterial({ color: this.col(glow), emissive: this.col(glow), emissiveIntensity: 0.45, side: T.DoubleSide })
          : this.material(p.type === "door" ? "wood" : "glass");
        const frame = this.box([w + 0.16, h + 0.12, 0.12], this.material("wood"));
        frame.position.set(0, h / 2, -0.03); g.add(frame);
        const pane = this.mesh(new T.PlaneGeometry(w, h), mat, false); pane.position.set(0, h / 2, 0.035); g.add(pane);
        g.position.set(at[0], at[1], at[2]); g.rotation.y = yaw; scene.add(g);
        if (glow) {
          const lp = new T.Vector3(0, h / 2, 1.4).applyAxisAngle(new T.Vector3(0, 1, 0), yaw).add(new T.Vector3(at[0], at[1], at[2]));
          this.addLight(scene, [lp.x, lp.y, lp.z], glow, 2, 7);
        }
        keep([at[0], at[1] + h / 2, at[2]], [w, h, 0.1]);
        return;
      }
      case "furniture": {
        const kind = p.kind ?? "table";
        const mat = this.material(p.material, kind === "sofa" || kind === "bed" ? "fabric" : "wood");
        const dims: Record<string, number[]> = {
          table: [1.6, 0.75, 0.9], chair: [0.5, 0.9, 0.5], bed: [1.6, 0.55, 2.1], desk: [1.4, 0.75, 0.7], counter: [2.4, 1.0, 0.7],
          shelf: [1.2, 2.0, 0.4], bench: [1.6, 0.45, 0.45], crate: [0.7, 0.7, 0.7], barrel: [0.6, 0.9, 0.6], sofa: [2.0, 0.85, 0.9],
        };
        const s = p.size ?? dims[kind] ?? [1, 1, 1];
        if (kind === "table" || kind === "desk") {
          const top = this.box([s[0], 0.06, s[2]], mat); top.position.set(0, s[1], 0); g.add(top);
          for (const [x, z] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
            const leg = this.box([0.07, s[1], 0.07], mat); leg.position.set(x * (s[0] / 2 - 0.08), s[1] / 2, z * (s[2] / 2 - 0.08)); g.add(leg);
          }
        } else if (kind === "chair") {
          const seat = this.box([s[0], 0.06, s[2]], mat); seat.position.set(0, 0.45, 0); g.add(seat);
          const back = this.box([s[0], 0.45, 0.05], mat); back.position.set(0, 0.7, -s[2] / 2); g.add(back);
          for (const [x, z] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
            const leg = this.box([0.05, 0.45, 0.05], mat); leg.position.set(x * (s[0] / 2 - 0.05), 0.225, z * (s[2] / 2 - 0.05)); g.add(leg);
          }
        } else if (kind === "barrel") {
          const b = this.mesh(new T.CylinderGeometry(s[0] / 2, s[0] / 2 * 0.9, s[1], 16), mat); b.position.set(0, s[1] / 2, 0); g.add(b);
        } else {
          const b = this.box(s, mat); b.position.set(0, s[1] / 2, 0); g.add(b);
        }
        g.position.set(at[0], at[1], at[2]); g.rotation.y = yaw; scene.add(g);
        g.traverse((o: any) => { if (o.isMesh) solid.push(o); });
        keep([at[0], at[1] + s[1] / 2, at[2]], s);
        return;
      }
      case "vehicle": {
        const kind = p.kind ?? "car";
        const L = kind === "truck" ? 6.5 : kind === "boat" ? 5 : kind === "cart" ? 2.6 : 4.4;
        const W = kind === "truck" ? 2.4 : kind === "cart" ? 1.4 : 1.8;
        const body = this.box([W, kind === "boat" ? 0.9 : 0.8, L], this.material(p.material, kind === "cart" || kind === "boat" ? "wood" : "metal"));
        body.position.set(0, kind === "boat" ? 0.45 : 0.7, 0); g.add(body);
        if (kind === "car" || kind === "truck") {
          const cab = this.box([W * 0.9, 0.7, kind === "truck" ? 1.8 : L * 0.5], this.material("glass"));
          cab.position.set(0, 1.45, kind === "truck" ? L / 2 - 1.1 : -0.1); g.add(cab);
        }
        if (kind !== "boat") for (const [x, z] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
          const w = this.mesh(new T.CylinderGeometry(0.36, 0.36, 0.25, 16), this.material("dark"));
          w.rotation.z = Math.PI / 2; w.position.set(x * (W / 2), 0.36, z * (L / 2 - 0.8)); g.add(w);
        }
        g.position.set(at[0], at[1], at[2]); g.rotation.y = yaw; scene.add(g);
        g.traverse((o: any) => { if (o.isMesh) solid.push(o); });
        keep([at[0], at[1] + 0.8, at[2]], [W, 1.6, L]);
        return;
      }
      case "rock": {
        const s = (p.size?.[0] as number) ?? 1;
        const m = this.mesh(new T.DodecahedronGeometry(s / 2, 0), this.material(p.material, "stone"));
        m.position.set(at[0], at[1] + s * 0.35, at[2]); m.scale.set(1, 0.7, 1.1); g.add(m); walk.push(m); solid.push(m);
        keep([at[0], at[1] + s * 0.35, at[2]], [s, s * 0.7, s]);
        break;
      }
      case "water": {
        const s = p.size ?? [10, 10];
        const m = this.mesh(new T.PlaneGeometry(s[0], s[1] ?? s[0]), this.material("water"), false);
        m.rotation.x = -Math.PI / 2; m.position.set(at[0], at[1] + 0.02, at[2]); g.add(m);
        keep([at[0], at[1], at[2]], [s[0], 0, s[1] ?? s[0]]);
        break;
      }
      case "light": {
        this.addLight(scene, at, this.glowColor(p.glow ?? "white"), clampStrength(p.strength, 8, 20), 18);
        return;
      }
      case "glow": {
        const r = p.radius ?? 1;
        const c = this.glowColor(p.glow ?? "cold");
        const m = this.mesh(new T.SphereGeometry(r, 24, 16), new T.MeshStandardMaterial({ color: this.col(c), emissive: this.col(c), emissiveIntensity: 2.5 }), false);
        m.position.set(at[0], at[1] + r, at[2]); g.add(m);
        this.addLight(scene, [at[0], at[1] + r * 2, at[2]], c, clampStrength(p.strength, 30, 60), 25);
        keep([at[0], at[1] + r, at[2]], [r * 2, r * 2, r * 2]);
        break;
      }
    }
    scene.add(g);
  }

  // ---------------------------------------------------------------- people
  private poseJoints(pose: PoseName, height: number, at: Vec3, yawDeg: number): Record<Joint, any> {
    const T = this.T;
    const s = height / FIG, yaw = yawDeg * DEG, cs = Math.cos(yaw), sn = Math.sin(yaw);
    const out = {} as Record<Joint, any>;
    const tab = POSES[pose] ?? POSES.stand;
    for (const j of JOINTS) {
      const [x, y, z] = tab[j];
      out[j] = new T.Vector3(at[0] + (x * cs + z * sn) * s, at[1] + y * s, at[2] + (-x * sn + z * cs) * s);
    }
    return out;
  }

  /** Pose a base character from the joint table by aiming each bone at its child joint. */
  private posed(build: "woman" | "man", J: Record<Joint, any>, yawDeg: number, height: number) {
    const T = this.T, A = this.A;
    const root = A.SkeletonUtils.clone(this.chars[build]);
    const bone: Record<string, any> = {};
    root.traverse((o: any) => { if (o.isBone) bone[o.name] = o; });
    const wp = (o: any) => o.getWorldPosition(new T.Vector3());
    root.updateMatrixWorld(true);
    const leg = wp(bone.pelvis).y - wp(bone.foot_l).y;
    root.scale.setScalar((0.9 * height / FIG) / leg);
    root.rotation.y = yawDeg * DEG;
    root.updateMatrixWorld(true);
    // the figure's right is its -x: map our "_r" joints onto whichever bone side sits there
    const xr = new T.Vector3(-Math.cos(yawDeg * DEG), 0, Math.sin(yawDeg * DEG));
    const R = wp(bone.upperarm_r).sub(wp(bone.upperarm_l)).dot(xr) > 0 ? "_r" : "_l";
    const L = R === "_r" ? "_l" : "_r";
    const aim = (b: string, child: string, from: Joint, to: Joint) => {
      root.updateMatrixWorld(true);
      const cur = wp(bone[child]).sub(wp(bone[b])).normalize();
      const tgt = J[to].clone().sub(J[from]).normalize();
      const q = new T.Quaternion().setFromUnitVectors(cur, tgt);
      const nwq = q.multiply(bone[b].getWorldQuaternion(new T.Quaternion()));
      bone[b].quaternion.copy(bone[b].parent.getWorldQuaternion(new T.Quaternion()).invert().multiply(nwq));
    };
    aim("spine_01", "spine_03", "pelvis", "chest");
    aim("spine_03", "neck_01", "chest", "neck");
    aim("neck_01", "Head", "neck", "head");
    for (const [side, m] of [[R, "r"], [L, "l"]] as const) {
      aim("thigh" + side, "calf" + side, `hip_${m}` as Joint, `kn_${m}` as Joint);
      aim("calf" + side, "foot" + side, `kn_${m}` as Joint, `ft_${m}` as Joint);
      aim("upperarm" + side, "lowerarm" + side, `sh_${m}` as Joint, `el_${m}` as Joint);
      aim("lowerarm" + side, "hand" + side, `el_${m}` as Joint, `ha_${m}` as Joint);
    }
    root.updateMatrixWorld(true);
    root.position.add(J.pelvis.clone().sub(wp(bone.pelvis)));
    root.updateMatrixWorld(true);
    const at: Record<string, any> = { head: wp(bone.Head).add(new T.Vector3(0, 0.1 * height / FIG, 0)), neck: wp(bone.neck_01), chest: wp(bone.spine_03), pelvis: wp(bone.pelvis) };
    for (const [side, m] of [[R, "r"], [L, "l"]] as const) {
      at[`sh_${m}`] = wp(bone["upperarm" + side]); at[`el_${m}`] = wp(bone["lowerarm" + side]); at[`ha_${m}`] = wp(bone["hand" + side]);
      at[`hip_${m}`] = wp(bone["thigh" + side]); at[`kn_${m}`] = wp(bone["calf" + side]); at[`ft_${m}`] = wp(bone["foot" + side]);
    }
    return { root, at };
  }

  private dress(g: any, who: CastMember, at: Record<string, any>, hex: string, facing: number) {
    const T = this.T;
    const k = (who.height ?? 1.75) / 1.75;
    const u = at.neck.clone().sub(at.pelvis).normalize();
    const f = new T.Vector3(Math.sin(facing * DEG), 0, Math.cos(facing * DEG));
    const base = this.col(hex);
    const shade = (m: number) => new T.MeshStandardMaterial({ color: base.clone().multiplyScalar(m), roughness: 0.85 });
    const top = shade(1), low = shade(0.55), dark = new T.MeshStandardMaterial({ color: this.col([24, 24, 30]), roughness: 0.5 });
    const legs = (m: any, r1: number, r2: number, r3: number) => {
      for (const s of ["r", "l"]) {
        g.add(this.tube(at[`hip_${s}`], at[`kn_${s}`], r1 * k, r2 * k, m));
        g.add(this.tube(at[`kn_${s}`], at[`ft_${s}`].clone().add(new T.Vector3(0, 0.06 * k, 0)), r2 * k, r3 * k, m));
      }
    };
    const sleeves = (m: any, r1: number, r2: number, full: boolean) => {
      for (const s of ["r", "l"]) {
        g.add(this.tube(at[`sh_${s}`], at[`el_${s}`], r1 * k, r1 * k, m));
        if (full) g.add(this.tube(at[`el_${s}`], at[`ha_${s}`], r1 * k, r2 * k, m));
      }
    };
    const body = (m: any, below: number, rTop: number, rBot: number, open = false) => {
      const t = this.tube(at.pelvis.clone().addScaledVector(u, -below * k), at.neck.clone().addScaledVector(u, -0.04 * k), rBot * k, rTop * k, m, open);
      t.position.addScaledVector(f, 0.02 * k);
      g.add(t);
    };
    switch (who.outfit ?? "plain") {
      case "jacket": body(top, 0.14, 0.205, 0.2); sleeves(top, 0.065, 0.06, false); legs(low, 0.13, 0.16, 0.19); break;
      case "robe": body(top, 0.86, 0.18, 0.26); sleeves(top, 0.09, 0.12, true); break;
      case "coat": body(top, 0.62, 0.2, 0.3, true); sleeves(top, 0.075, 0.07, true); legs(low, 0.1, 0.09, 0.08); break;
      case "armor": { const a = new T.MeshPhysicalMaterial({ color: base, roughness: 0.4, clearcoat: 0.6 }); body(a, 0.1, 0.21, 0.19); sleeves(a, 0.075, 0.065, true); legs(a, 0.11, 0.09, 0.08); break; }
      case "dress": body(top, 0.55, 0.17, 0.32); sleeves(top, 0.06, 0.055, false); break;
      case "suit": body(top, 0.12, 0.2, 0.19); sleeves(top, 0.07, 0.06, true); legs(low, 0.1, 0.085, 0.075); break;
      case "cloak": body(top, 0.9, 0.24, 0.36, true); break;
      default: body(top, 0.08, 0.19, 0.18); sleeves(top, 0.065, 0.06, false); legs(low, 0.1, 0.085, 0.075);
    }
    const hair = who.hair ?? "short";
    const capR = 0.104 * k;
    const cap = (back: number, sc = 0.62) => {
      const c = this.mesh(new T.SphereGeometry(capR, 24, 16, 0, Math.PI * 2, 0, Math.PI * sc), dark);
      c.position.copy(at.head).addScaledVector(f, -back * k).addScaledVector(u, 0.012 * k);
      c.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), u.clone().addScaledVector(f, -0.35).normalize());
      g.add(c);
    };
    if (hair === "ponytail") { cap(0.03); g.add(this.tube(at.head.clone().addScaledVector(f, -0.11 * k), at.head.clone().addScaledVector(f, -0.16 * k).addScaledVector(u, -0.3 * k), 0.035 * k, 0.025 * k, dark)); }
    else if (hair === "short") cap(0.03);
    else if (hair === "long") { cap(0.03, 0.7); const back = this.tube(at.head.clone().addScaledVector(f, -0.07 * k), at.head.clone().addScaledVector(f, -0.1 * k).addScaledVector(u, -0.42 * k), 0.1 * k, 0.12 * k, dark); g.add(back); }
    else if (hair === "bun") { cap(0.03); const b = this.mesh(new T.SphereGeometry(0.05 * k, 12, 10), dark); b.position.copy(at.head).addScaledVector(f, -0.1 * k).addScaledVector(u, 0.07 * k); g.add(b); }
    else if (hair === "hood") { const h = this.mesh(new T.SphereGeometry(capR * 1.25, 24, 16, 0, Math.PI * 2, 0, Math.PI * 0.75), top); h.position.copy(at.head).addScaledVector(f, -0.03 * k); h.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), u.clone().addScaledVector(f, -0.5).normalize()); g.add(h); }
    else if (hair === "helmet") {
      const shell = this.mesh(new T.SphereGeometry(0.15 * k, 24, 16), new T.MeshPhysicalMaterial({ color: this.col([48, 52, 62]), roughness: 0.35, clearcoat: 0.6 }));
      shell.scale.set(1, 1.1, 1.15); shell.position.copy(at.head); g.add(shell);
      const slit = this.mesh(new T.BoxGeometry(0.2 * k, 0.025 * k, 0.05 * k), new T.MeshStandardMaterial({ color: this.col([200, 240, 255]), emissive: this.col([130, 210, 255]), emissiveIntensity: 5 }), false);
      slit.position.copy(at.head).addScaledVector(f, 0.15 * k).addScaledVector(u, 0.015 * k);
      slit.lookAt(slit.position.clone().add(f)); g.add(slit);
    }
    if (who.glow) {
      const c = this.mesh(new T.SphereGeometry(0.075 * k, 20, 14), new T.MeshStandardMaterial({ color: this.col([220, 245, 255]), emissive: this.col([140, 220, 255]), emissiveIntensity: 1.8 }), false);
      c.position.copy(at.chest).addScaledVector(f, 0.16 * k); g.add(c);
    }
  }

  private item(g: any, item: Item, hand: any, elbow: any | null, k: number) {
    const T = this.T;
    const along = elbow ? hand.clone().sub(elbow).normalize() : new T.Vector3(0, 0, 1);
    const mat = (rgb: [number, number, number], emissive = 0) =>
      new T.MeshStandardMaterial({ color: this.col(rgb), roughness: 0.5, ...(emissive ? { emissive: this.col(rgb), emissiveIntensity: emissive } : {}) });
    const stick = (len: number, r: number, m: any, dir = along) => g.add(this.tube(hand.clone(), hand.clone().addScaledVector(dir, len * k), r * k, r * k * 0.7, m));
    switch (item) {
      case "sword": stick(0.95, 0.025, mat([210, 215, 225])); break;
      case "blade": stick(1.0, 0.035, mat([200, 238, 255], 1.6)); break;
      case "knife": stick(0.3, 0.02, mat([210, 215, 225])); break;
      case "staff": g.add(this.tube(hand.clone().add(new T.Vector3(0, -0.9 * k, 0)), hand.clone().add(new T.Vector3(0, 0.9 * k, 0)), 0.025 * k, 0.025 * k, mat([150, 110, 70]))); break;
      case "spear": stick(2.0, 0.025, mat([150, 110, 70])); break;
      case "gun": stick(0.3, 0.035, mat([40, 40, 45])); break;
      case "torch": { stick(0.5, 0.03, mat([110, 80, 50])); const fl = this.mesh(new T.SphereGeometry(0.08 * k, 12, 10), mat([255, 170, 80], 3), false); fl.position.copy(hand).addScaledVector(along, 0.5 * k); g.add(fl); break; }
      case "umbrella": { g.add(this.tube(hand.clone(), hand.clone().add(new T.Vector3(0, 0.8 * k, 0)), 0.015 * k, 0.015 * k, mat([60, 60, 60]))); const c = this.mesh(new T.ConeGeometry(0.55 * k, 0.25 * k, 12, 1, true), mat([40, 40, 50])); c.position.copy(hand).add(new T.Vector3(0, 0.85 * k, 0)); g.add(c); break; }
      case "shield": { const s = this.mesh(new T.CylinderGeometry(0.3 * k, 0.3 * k, 0.04 * k, 20), mat([120, 110, 100])); s.position.copy(hand); s.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), along); g.add(s); break; }
      case "rope": { const t = this.mesh(new T.TorusGeometry(0.14 * k, 0.025 * k, 8, 20), mat([205, 182, 128])); t.position.copy(hand); g.add(t); break; }
      default: {
        const dims: Record<string, [number, number, number, [number, number, number]]> = {
          bowl: [0.14, 0.07, 0.14, [130, 66, 42]], cup: [0.08, 0.1, 0.08, [220, 220, 215]], bag: [0.3, 0.35, 0.15, [90, 60, 40]],
          book: [0.18, 0.24, 0.04, [120, 40, 40]], phone: [0.07, 0.14, 0.01, [20, 20, 22]], box: [0.35, 0.3, 0.35, [150, 120, 80]],
          bottle: [0.07, 0.28, 0.07, [60, 120, 80]], paper: [0.21, 0.29, 0.005, [235, 230, 220]], lantern: [0.18, 0.25, 0.18, [255, 180, 100]],
        };
        const [w, h, d, rgb] = dims[item] ?? [0.15, 0.15, 0.15, [150, 150, 150]];
        const m = this.mesh(new T.BoxGeometry(w * k, h * k, d * k), mat(rgb, item === "lantern" ? 1.5 : 0));
        m.position.copy(hand).add(new T.Vector3(0, item === "bag" || item === "lantern" ? -h * k * 0.5 : 0, 0)); g.add(m);
      }
    }
  }

  // ---------------------------------------------------------------- assemble one shot
  private build(layout: SceneLayout, shot: ShotLayout) {
    const T = this.T;
    const scene = new T.Scene();
    const w = layout.world;
    const sky = w.sky ?? "day";
    const preset = SKY[sky] ?? SKY.day;
    const fogCol = this.col(preset.fog);
    scene.fog = new T.FogExp2(fogCol, w.weather === "fog" ? preset.density * 2.2 : preset.density);
    scene.add(this.skyDome(preset));
    scene.add(new T.HemisphereLight(this.col(preset.hemiSky), this.col(preset.hemiGround), preset.hemi));
    if (preset.sun > 0) {
      const sun = new T.DirectionalLight(this.col(preset.sunColor), preset.sun);
      sun.position.set(...preset.sunAt); sun.target.position.set(0, 0, 0);
      sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
      Object.assign(sun.shadow.camera, { left: -22, right: 22, top: 22, bottom: -22, near: 1, far: 90 });
      sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.02;
      scene.add(sun, sun.target);
    }
    if (sky === "night") {
      const fill = new T.DirectionalLight(this.col([120, 185, 255]), 0.8);
      fill.position.set(2, -3, 30); scene.add(fill);
    }
    if (sky === "interior") this.addLight(scene, [0, 3.2, 0], [255, 236, 210], 14, 18, true);

    const ground = this.mesh(new T.PlaneGeometry(400, 400), this.material(w.ground ?? "dirt"), false);
    ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true;
    scene.add(ground);
    const walk: any[] = [ground], solid: any[] = [];
    const ids = new Map<string, { center: Vec3; size: number[]; yaw: number }>();
    for (const p of layout.set) if (p.type !== "tree") this.piece(scene, p, walk, solid, ids);
    scene.updateMatrixWorld(true);

    const ray = new T.Raycaster();
    const groundAt = (x: number, z: number) => {
      ray.set(new T.Vector3(x, 80, z), new T.Vector3(0, -1, 0));
      const hit = ray.intersectObjects(walk, false)[0];
      return hit ? hit.point.y : 0;
    };
    this.groundY = groundAt;
    for (const p of layout.set) if (p.type === "tree") this.piece(scene, p, walk, solid, ids);
    const colors = castColors(layout);

    // place everyone first so "toward:<name>" can see everyone else
    const placed = shot.people.map((p) => {
      const ground3 = p.at.length >= 3 ? p.at[1] : groundAt(p.at[0], p.at[1]);
      const x = p.at[0], z = p.at.length >= 3 ? p.at[2] : p.at[1];
      return { p, pos: [x, ground3, z] as Vec3 };
    });
    const pointOf = (ref: string): Vec3 | null => {
      const who = placed.find((q) => q.p.name === ref);
      if (who) return who.pos;
      const piece = ids.get(ref);
      return piece ? piece.center : null;
    };
    const facings = new Map<number, number>();
    placed.forEach((q, i) => {
      let yaw = typeof q.p.face === "number" ? q.p.face : 0;
      if (typeof q.p.face === "string") {
        const [mode, ref] = q.p.face.split(":");
        const tgt = ref ? pointOf(ref.trim()) : null;
        if (tgt) {
          yaw = Math.atan2(tgt[0] - q.pos[0], tgt[2] - q.pos[2]) / DEG;
          if (mode === "away") yaw += 180;
        }
      }
      facings.set(i, yaw);
    });

    const people: { name: string; at: Record<string, any>; yaw: number; height: number; ground: number; top: number;
      hold: { right?: string; left?: string } }[] = [];
    placed.forEach((q, i) => {
      const who = layout.cast[q.p.name] ?? {};
      const height = who.height ?? 1.75;
      const yaw = facings.get(i) ?? 0;
      const J = this.poseJoints(q.p.pose ?? "stand", height, q.pos, yaw);
      const build = who.build === "woman" || who.build === "girl" ? "woman" : "man";
      const { root, at } = this.posed(build, J, yaw, height);
      const hex = colors.get(q.p.name)?.hex ?? "#888888";
      root.traverse((o: any) => {
        if (!o.isMesh) return;
        o.frustumCulled = false; o.castShadow = o.receiveShadow = true;
        if (!/Eye/i.test(o.material?.name ?? "")) o.material = new T.MeshStandardMaterial({ color: this.col(hex), roughness: 0.72 });
      });
      scene.add(root);
      const g = new T.Group();
      this.dress(g, who, at, hex, yaw);
      if (q.p.hold?.right) this.item(g, q.p.hold.right, at.ha_r, at.el_r, height / 1.75);
      if (q.p.hold?.left) this.item(g, q.p.hold.left, at.ha_l, at.el_l, height / 1.75);
      scene.add(g);
      let top = -Infinity;
      for (const v of Object.values(at)) top = Math.max(top, (v as any).y);
      people.push({ name: q.p.name, at, yaw, height, ground: q.pos[1], top: top + 0.04 * height / 1.75, hold: q.p.hold ?? {} });
    });
    for (const pr of shot.props ?? []) {
      const g = new T.Group();
      this.item(g, pr.item, new T.Vector3(...pr.at), null, 1);
      g.rotation.y = (pr.yaw ?? 0) * DEG;
      scene.add(g);
    }
    if (w.weather === "rain" || w.weather === "snow") scene.add(this.weather(w.weather));

    // camera
    const size = shot.camera.size;
    const personSubject = (who: (typeof people)[number]): Subject => {
      if (size === "insert") return handSubject(who);
      const low = Math.min(who.ground, ...Object.values(who.at).map((v: any) => v.y));
      const h = Math.max(0.3, who.top - low);
      // A person's framing hangs from the top of their head, as a camera operator frames one: a little
      // headroom over the head, whatever the pose. Aiming at a fraction of their height (what this
      // did first) put a close-up's centre on the neck and cut the top of every head off, worst on a
      // tall figure in a helmet.
      let aimY = low + h * AIM[size];
      if (!GROUP_SIZES.has(size) || size === "full") {
        const frameH = COVER[size] * who.height;
        aimY = who.at.head.y + 0.07 * who.height + 0.08 * frameH - frameH / 2;
      }
      return { center: [who.at.chest.x, (low + who.top) / 2, who.at.chest.z], height: h, span: 0.6, ground: low,
        unit: who.height, aimY, facing: who.yaw };
    };
    /** An insert on a person is on what their hands are doing: the hand holding something, else the one
     *  reaching furthest from the chest. */
    const actingHand = (who: (typeof people)[number]) => {
      if (who.hold.right && !who.hold.left) return who.at.ha_r;
      if (who.hold.left && !who.hold.right) return who.at.ha_l;
      return who.at.ha_r.distanceTo(who.at.chest) >= who.at.ha_l.distanceTo(who.at.chest) ? who.at.ha_r : who.at.ha_l;
    };
    const handSubject = (who: (typeof people)[number]): Subject => {
      const p = actingHand(who), k = who.height / 1.74;
      return { center: [p.x, p.y, p.z], height: 0.3 * k, span: 0.35 * k, ground: p.y - 0.15 * k, unit: 0.9 * k,
        aimY: p.y, facing: who.yaw };
    };
    const shotProp = (name: string) => (shot.props ?? []).find((pr) => pr.item === name);
    const subjects: Subject[] = [];
    const subj = shot.camera.subject;
    const asList = Array.isArray(subj) && typeof subj[0] === "string" ? (subj as string[]) : typeof subj === "string" ? [subj] : null;
    if (asList) {
      for (const n of asList) {
        const all = people.filter((p) => p.name === n);
        if (all.length) { for (const who of all.slice(0, 3)) subjects.push(personSubject(who)); continue; }
        const prop = shotProp(n);
        if (prop) {
          subjects.push({ center: prop.at, height: 0.4, span: 0.5, ground: prop.at[1] - 0.1, unit: 0.9,
            aimY: prop.at[1] + 0.05, facing: prop.yaw });
          continue;
        }
        const piece = ids.get(n);
        if (piece) {
          const h = Math.max(0.3, piece.size[1] ?? 1);
          subjects.push({ center: piece.center, height: h, span: Math.max(piece.size[0] ?? 1, piece.size[2] ?? 1),
            ground: piece.center[1] - h / 2, unit: h, aimY: piece.center[1], facing: piece.yaw });
        }
      }
    } else if (Array.isArray(subj)) {
      const p = subj as Vec3;
      subjects.push({ center: p, height: 0.5, span: 0.5, ground: p[1] - 0.25, unit: 0.6, aimY: p[1] });
    }
    if (!subjects.length) {
      subjects.push(people[0] ? personSubject(people[0])
        : { center: [0, 1, 0], height: 2, span: 8, ground: 0, unit: 1.75, aimY: 1 });
    }
    const merged = mergeSubjects(subjects);
    const overWho = shot.camera.over ? people.find((p) => p.name === shot.camera.over) : undefined;
    const over = overWho ? { head: [overWho.at.head.x, overWho.at.head.y, overWho.at.head.z] as Vec3, facing: overWho.yaw } : undefined;
    const aspect = this.width / this.height;
    scene.updateMatrixWorld(true);
    // the points the camera must be able to see: each person's head and chest, a piece's middle
    const looks: any[] = [];
    if (asList) {
      for (const n of asList) {
        for (const who of people.filter((p) => p.name === n).slice(0, 3)) {
          if (size === "insert") looks.push(actingHand(who).clone());
          else looks.push(who.at.head.clone(), who.at.chest.clone());
        }
        const prop = shotProp(n);
        const piece = ids.get(n);
        if (prop && !people.some((p) => p.name === n)) looks.push(new T.Vector3(...prop.at));
        else if (piece && !people.some((p) => p.name === n)) looks.push(new T.Vector3(...piece.center));
      }
    } else if (Array.isArray(subj)) looks.push(new T.Vector3(...(subj as Vec3)));
    // a camera INSIDE a box sees nothing, and a ray cast from inside one does not hit its faces
    const volumes = solid.filter((m: any) => m.geometry?.type === "BoxGeometry").map((m: any) => new T.Box3().setFromObject(m).expandByScalar(-0.02));
    // People block a camera too. Everyone is a body the camera may not stand inside; anyone who is not
    // a subject (nor the shoulder an over-the-shoulder looks past) also blocks the view of the subject.
    const named = new Set(asList ?? []);
    const bodyBox = (who: (typeof people)[number]) => {
      const b = new T.Box3();
      for (const v of Object.values(who.at)) b.expandByPoint(v as any);
      return b.expandByScalar(0.12 * who.height / 1.74);
    };
    const bodies = people.map(bodyBox);
    const blockers = people.filter((p) => !named.has(p.name) && p.name !== shot.camera.over).map(bodyBox);
    const hitsBody = (r: any, far: number) => blockers.some((b: any) => {
      const p = r.intersectBox(b, new T.Vector3());
      return p && p.distanceTo(r.origin) < far;
    });
    const blocked = (eye: any) => {
      if (volumes.some((b: any) => b.containsPoint(eye)) || bodies.some((b: any) => b.containsPoint(eye))) return looks.length + 1;
      let n = 0;
      for (const pt of looks) {
        const d = pt.clone().sub(eye);
        const len = d.length();
        if (len < 0.05) continue;
        ray.set(eye, d.normalize());
        ray.far = len - 0.25;
        if (ray.intersectObjects(solid, false).length || hitsBody(ray.ray, len - 0.25)) n++;
      }
      ray.far = Infinity;
      return n;
    };
    // A view can see the subject and still be mostly a beam, a trunk or a wall in front of the lens: a
    // torii's crossbeam across a wide, a tree beside a low angle. Ground (anything walkable) in front of
    // the camera is normal and does not count.
    const walkSet = new Set(walk);
    const clutterSolids = solid.filter((m: any) => !walkSet.has(m));
    const probe = new T.PerspectiveCamera(50, aspect, 0.05, 900);
    const clutter = (eye: any, s: SolvedCamera) => {
      const tgt = new T.Vector3(...s.target);
      const near = eye.distanceTo(tgt) * 0.6;
      probe.fov = s.fovV; probe.position.copy(eye); probe.lookAt(tgt); probe.updateProjectionMatrix(); probe.updateMatrixWorld(true);
      let hit = 0, all = 0, midHit = 0, mid = 0;
      const ndc = new T.Vector2();
      // dense enough that a trunk or a post across the middle cannot fall between the samples
      for (let i = 0; i < 13; i++) for (let j = 0; j < 7; j++) {
        ndc.set(-0.9 + (1.8 * i) / 12, -0.9 + (1.8 * j) / 6);
        ray.setFromCamera(ndc, probe);
        ray.far = near;
        const centre = Math.abs(ndc.x) < 0.35 && Math.abs(ndc.y) < 0.5;
        const h = ray.intersectObjects(clutterSolids, false).length > 0 || hitsBody(ray.ray, near);
        all++; if (h) hit++;
        if (centre) { mid++; if (h) midHit++; }
      }
      ray.far = Infinity;
      // The middle of the frame is where the subject is: something across it (a trunk through the
      // centre, a beam across the middle) spoils the view, while trees down the edges are framing.
      const centre = midHit / Math.max(1, mid), overall = hit / all;
      return { bad: centre > 0.12 || overall > 0.35, score: centre + overall * 0.3 };
    };
    // a camera stands on whatever is under IT: a low angle is low over its own ground, and no camera
    // ends up inside a hillside or under a stair
    const settle = (e: Vec3): any => {
      const eye = new T.Vector3(...e);
      const under = groundAt(eye.x, eye.z);
      if (shot.camera.angle === "worm") eye.y = under + 0.2;
      else if (shot.camera.angle === "low") eye.y = Math.max(under + 0.5, Math.min(eye.y, merged.ground + 0.9));
      eye.y = Math.max(eye.y, under + 0.25);
      return eye;
    };
    let solved = solveCamera(shot.camera, merged, over, aspect);
    let eye: any = new T.Vector3(...solved.eye);
    const explicit = !!(shot.camera.eye && shot.camera.look_at);
    if (!explicit && shot.camera.side !== "over_shoulder") {
      // the first bearing (then height) from VIEW_SEARCH that sees every subject; the words' own
      // camera when it already does
      let best: { s: typeof solved; eye: any; n: number } | null = null;
      for (const t of VIEW_SEARCH) {
        const s2 = solveCamera(shot.camera, merged, over, aspect, t);
        const e2 = settle(s2.eye);
        let n = looks.length ? blocked(e2) : 0;
        if (n === 0) { const c = clutter(e2, s2); if (c.bad) n = 0.5 + Math.min(0.49, c.score * 0.4); }
        if (!best || n < best.n) best = { s: s2, eye: e2, n };
        if (n === 0) break;
      }
      if (best) { solved = best.s; eye = best.eye; }
      // still blocked: pull the camera in front of the first thing between it and the subject
      if (best && best.n >= 1) {
        const target = new T.Vector3(...solved.target);
        const dir = eye.clone().sub(target);
        const dist = dir.length();
        ray.set(target, dir.normalize());
        ray.far = dist;
        const hit = ray.intersectObjects(solid, false)[0];
        if (hit) eye.copy(target).addScaledVector(dir, Math.max(0.35, hit.distance - 0.2));
        ray.far = Infinity;
      }
    } else if (!explicit) {
      // over the shoulder: stand as far back as the shot wants, closer in when that spot is inside a
      // wall or something stands between the camera and the subject
      let best: { s: typeof solved; eye: any; n: number } | null = null;
      for (const back of [8, 5, 3, 1.8, 1.1]) {
        const s2 = solveCamera(shot.camera, merged, over, aspect, { back });
        const e2 = settle(s2.eye);
        const n = looks.length ? blocked(e2) : 0;
        if (!best || n < best.n) best = { s: s2, eye: e2, n };
        if (n === 0) break;
      }
      if (best) { solved = best.s; eye = best.eye; }
    }
    const target = new T.Vector3(...solved.target);
    const cam = new T.PerspectiveCamera(solved.fovV, this.width / this.height, 0.05, 900);
    cam.position.copy(eye); cam.lookAt(target);
    if (solved.roll) cam.rotateZ(solved.roll * DEG);
    // Who this frame actually SHOWS: a joint inside the picture with nothing of the set between it and
    // the lens. The colour key names only these people and the panel stages a sheet for each — a
    // figure the frame shows with no sheet behind it is drawn from its clay colour or invented (the
    // first live run drew Aiko twice in shot 10 for want of Oru-Tessek's sheet).
    cam.updateMatrixWorld(true); cam.updateProjectionMatrix();
    const visible: string[] = [];
    for (const who of people) {
      if (visible.includes(who.name)) continue;
      const seen = Object.values(who.at).some((v: any) => {
        const p = v.clone().project(cam);
        if (p.z < -1 || p.z > 1 || Math.abs(p.x) > 1 || Math.abs(p.y) > 1) return false;
        const d = v.clone().sub(cam.position);
        const len = d.length();
        ray.set(cam.position, d.normalize());
        ray.far = Math.max(0.01, len - 0.15);
        const hit = ray.intersectObjects(solid, false).length > 0;
        ray.far = Infinity;
        return !hit;
      });
      if (seen) visible.push(who.name);
    }
    return { scene, camera: cam, visible };
  }

  private skyDome(p: SkyPreset) {
    const T = this.T;
    const m = new T.ShaderMaterial({
      side: T.BackSide, depthWrite: false, fog: false,
      uniforms: { top: { value: this.col(p.top) }, mid: { value: this.col(p.mid) }, low: { value: this.col(p.low) } },
      vertexShader: "varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }",
      fragmentShader: "uniform vec3 top,mid,low; varying vec3 vP; void main(){ float h=vP.y; vec3 c = h>0.0? mix(mid,top,smoothstep(0.0,0.6,h)) : mix(mid,low,smoothstep(0.0,-0.4,h)); gl_FragColor=vec4(c,1.); }",
    });
    return new T.Mesh(new T.SphereGeometry(500, 32, 16), m);
  }

  private weather(kind: "rain" | "snow") {
    const T = this.T;
    let seed = 99;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const pos: number[] = [];
    const n = kind === "rain" ? 4000 : 2500;
    for (let i = 0; i < n; i++) {
      const x = (rnd() - 0.5) * 40, y = rnd() * 16, z = (rnd() - 0.5) * 40;
      if (kind === "rain") pos.push(x, y, z, x + 0.03, y - 0.55, z + 0.06);
      else pos.push(x, y, z);
    }
    const g = new T.BufferGeometry();
    g.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
    return kind === "rain"
      ? new T.LineSegments(g, new T.LineBasicMaterial({ color: this.col([170, 190, 215]), transparent: true, opacity: 0.15, depthWrite: false }))
      : new T.Points(g, new T.PointsMaterial({ color: 0xffffff, size: 0.05, transparent: true, opacity: 0.8 }));
  }

  private compose(scene: any, camera: any, layout: SceneLayout) {
    const T = this.T, A = this.A;
    const preset = SKY[layout.world.sky ?? "day"] ?? SKY.day;
    this.renderer.toneMappingExposure = preset.exposure;
    const rt = new T.WebGLRenderTarget(this.width, this.height, { type: T.HalfFloatType, samples: 4 });
    const comp = new A.EffectComposer(this.renderer, rt);
    comp.setPixelRatio(1); comp.setSize(this.width, this.height);
    comp.addPass(new A.RenderPass(scene, camera));
    const ao = new A.GTAOPass(scene, camera, this.width, this.height);
    ao.blendIntensity = 0.9;
    ao.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1.4, thickness: 1.0, scale: 1.0, samples: 16 });
    comp.addPass(ao);
    comp.addPass(new A.UnrealBloomPass(new T.Vector2(this.width, this.height), 0.5, 0.45, 1.05));
    comp.addPass(new A.OutputPass());
    return { render: () => { comp.render(); comp.dispose?.(); rt.dispose(); } };
  }
}

/** A model writes light strengths with no idea of the renderer's units; keep them in a range that lights a scene without blowing it out. */
function clampStrength(v: unknown, d: number, max: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(v, max) : d;
}

interface SkyPreset {
  top: [number, number, number]; mid: [number, number, number]; low: [number, number, number];
  fog: [number, number, number]; density: number;
  hemiSky: [number, number, number]; hemiGround: [number, number, number]; hemi: number;
  sunColor: [number, number, number]; sun: number; sunAt: [number, number, number];
  exposure: number;
}
const SKY: Record<string, SkyPreset> = {
  night: { top: [10, 14, 26], mid: [52, 66, 88], low: [90, 112, 138], fog: [58, 72, 94], density: 0.032,
    hemiSky: [120, 145, 190], hemiGround: [30, 32, 28], hemi: 1.5, sunColor: [200, 215, 245], sun: 1.8, sunAt: [-8, 22, -6], exposure: 1.2 },
  day: { top: [70, 130, 210], mid: [150, 190, 230], low: [200, 215, 225], fog: [180, 200, 220], density: 0.012,
    hemiSky: [200, 220, 255], hemiGround: [90, 85, 70], hemi: 1.4, sunColor: [255, 245, 225], sun: 3.0, sunAt: [10, 25, 8], exposure: 1.0 },
  overcast: { top: [120, 128, 140], mid: [165, 170, 178], low: [180, 184, 190], fog: [160, 165, 172], density: 0.02,
    hemiSky: [210, 215, 225], hemiGround: [80, 80, 78], hemi: 2.2, sunColor: [235, 235, 240], sun: 0.7, sunAt: [5, 25, 5], exposure: 1.0 },
  dusk: { top: [40, 40, 80], mid: [220, 120, 80], low: [240, 170, 120], fog: [180, 120, 100], density: 0.02,
    hemiSky: [255, 180, 140], hemiGround: [60, 45, 40], hemi: 1.1, sunColor: [255, 160, 100], sun: 2.2, sunAt: [-15, 6, 10], exposure: 1.1 },
  dawn: { top: [60, 80, 130], mid: [230, 170, 140], low: [240, 200, 170], fog: [200, 170, 160], density: 0.018,
    hemiSky: [240, 200, 180], hemiGround: [60, 55, 50], hemi: 1.2, sunColor: [255, 200, 150], sun: 2.0, sunAt: [15, 7, -10], exposure: 1.1 },
  interior: { top: [24, 24, 28], mid: [30, 30, 34], low: [20, 20, 22], fog: [30, 30, 34], density: 0.01,
    hemiSky: [230, 225, 215], hemiGround: [60, 55, 50], hemi: 1.1, sunColor: [255, 255, 255], sun: 0, sunAt: [0, 10, 0], exposure: 1.15 },
};
