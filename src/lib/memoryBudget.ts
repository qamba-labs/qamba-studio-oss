// Will this render fit, asked BEFORE it is submitted — the desktop's twin of
// `worker/memory_budget.py`. The arithmetic and the constants are the
// Python's, pinned by a golden fixture both suites read
// (`__fixtures__/memory_budget_cases.json`); the reasoning behind every number
// is in that file's docstring and is not repeated here, because two copies of
// a calibration argument drift like two copies of the calibration.
//
// PURE. The desktop-specific half — which catalogue rung a model is, what this
// machine has — is `renderPreflight.ts`.

export type MemoryProfile = "h3" | "ltx" | "wan5b" | "wan14b" | "wan1b";
export type MemoryVerdict = "ok" | "tight" | "stream" | "over";

export const OK_FRAC = 0.8;
export const STREAM_FRAC = 0.85;

export const PROFILES: Record<MemoryProfile, {
  act: number; image_frames: number; ref_video_scale: number; measured: boolean;
}> = {
  h3: { act: 0.068, image_frames: 4, ref_video_scale: 0.5, measured: true },
  ltx: { act: 0.012, image_frames: 1, ref_video_scale: 1.0, measured: false },
  wan5b: { act: 0.039, image_frames: 1, ref_video_scale: 1.0, measured: false },
  wan14b: { act: 0.26, image_frames: 1, ref_video_scale: 1.0, measured: false },
  wan1b: { act: 0.078, image_frames: 1, ref_video_scale: 1.0, measured: false },
};

/** The shape the desktop tier benchmark measured every H3 floor at. A rung's
 *  `vram_gb` is the smallest card THIS clip rendered on, so the weight slice
 *  it keeps on the card is that floor less this clip's activations. */
export const H3_CALIBRATION = { width: 864, height: 480, frames: 73 } as const;

export interface Footprint {
  mpxf: number;
  activation_gb: number;
  resident_gb: number;
  stream_gb: number;
  ram_need_gb: number | null;
  measured: boolean;
}

export interface MemoryCheck extends Footprint {
  verdict: MemoryVerdict;
  need_gb: number;
  card_gb: number;
  ram_short: boolean;
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function profileFor(model: string | null | undefined): MemoryProfile | null {
  const m = (model ?? "").toLowerCase();
  if (m.includes("h3") || m.includes("minimax")) return "h3";
  if (m.startsWith("ltx") || m.includes(":ltx")) return "ltx";
  if (m.includes("wan")) {
    if (m.includes("5b")) return "wan5b";
    return m.includes("1.3b") || m.includes("1b") ? "wan1b" : "wan14b";
  }
  return null;
}

/** The effective sequence in MILLIONS of pixel-frames. */
export function pixelFramesM(
  profile: MemoryProfile, width: number, height: number, frames: number,
  images = 0, refVideoFrames: number[] = [],
): number {
  const p = PROFILES[profile];
  const px = (width * height) / 1e6;
  let seq = px * (frames + images * p.image_frames);
  const s = p.ref_video_scale;
  for (const rf of refVideoFrames) seq += px * s * s * rf;
  return seq;
}

export function footprint(
  profile: MemoryProfile, width: number, height: number, frames: number,
  o: { weights_gb: number; slice_gb: number; images?: number; ref_video_frames?: number[];
       ram_need_gb?: number | null },
): Footprint {
  const mpxf = pixelFramesM(profile, width, height, frames, o.images ?? 0, o.ref_video_frames ?? []);
  const act = PROFILES[profile].act * mpxf;
  return {
    mpxf: r3(mpxf),
    activation_gb: r2(act),
    resident_gb: r2(o.weights_gb + act),
    stream_gb: r2(o.slice_gb + act),
    ram_need_gb: o.ram_need_gb ?? null,
    measured: PROFILES[profile].measured,
  };
}

export function judge(fp: Footprint, vramGb: number, ramGb: number | null = null): MemoryCheck {
  const card = Math.max(0.1, vramGb);
  const { resident_gb: resident, stream_gb: stream } = fp;
  const ramShort = ramGb != null && fp.ram_need_gb != null && fp.ram_need_gb > ramGb;
  let v: MemoryVerdict;
  if (resident <= OK_FRAC * card) v = "ok";
  else if (resident <= card) v = "tight";
  else if (stream <= STREAM_FRAC * card && !ramShort) v = "stream";
  else if (stream <= card && !ramShort) v = "tight";
  else v = "over";
  // An estimate never says "over" (engineCatalog.fitNote's rule for downloads).
  if (v === "over" && !fp.measured) v = "tight";
  const need = (v === "ok" || v === "tight") && resident <= card ? resident : stream;
  return { ...fp, verdict: v, need_gb: r1(need), card_gb: r1(card), ram_short: ramShort };
}

/** Frame counts on a model's grid (base*n + rem), largest first. */
export function legalFrames(base: number, rem: number, lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let f = hi - ((hi - rem) % base); f >= lo; f -= base) out.push(f);
  return out;
}

export function maxFrames(
  profile: MemoryProfile, width: number, height: number,
  o: { weights_gb: number; slice_gb: number; vram_gb: number; ram_gb?: number | null;
       images?: number; grid?: [number, number]; lo?: number; hi?: number;
       accept?: MemoryVerdict[]; ram_need_gb?: number | null },
): number | null {
  const [base, rem] = o.grid ?? [17, 5];
  const accept = o.accept ?? ["ok", "stream"];
  for (const f of legalFrames(base, rem, o.lo ?? 5, o.hi ?? 719)) {
    const fp = footprint(profile, width, height, f, {
      weights_gb: o.weights_gb, slice_gb: o.slice_gb, images: o.images ?? 0,
      ram_need_gb: o.ram_need_gb ?? null,
    });
    if (accept.includes(judge(fp, o.vram_gb, o.ram_gb ?? null).verdict)) return f;
  }
  return null;
}

/** One sentence a person can act on, or null when there is nothing to say. */
export function memoryNote(c: MemoryCheck, o: { frames: number; maxFrames?: number | null;
  fps?: number } = { frames: 0 }): string | null {
  const est = c.measured ? "" : "estimated · ";
  const shorter = o.maxFrames && o.maxFrames < o.frames
    ? ` — up to ${o.maxFrames} frames (${(o.maxFrames / (o.fps ?? 24)).toFixed(1)}s) fit here`
    : "";
  switch (c.verdict) {
    case "ok": return null;
    case "stream":
      return `${est}needs ~${c.need_gb}GB with weights streamed from RAM — it runs, slower`;
    case "tight":
      return `${est}needs ~${c.need_gb}GB of ${c.card_gb}GB — near the ceiling, may run out of memory${shorter}`;
    case "over":
      return c.ram_short
        ? `needs ~${c.ram_need_gb}GB of system RAM to stream this model — this machine has less`
        : `needs ~${c.need_gb}GB of graphics memory; this machine has ${c.card_gb}GB${shorter}`;
  }
}
