// THE fal VIDEO REQUEST BODY — the browser twin of `worker/fal_video.py`.
//
// Two engines again, for the reason `mix.ts`/`mix.py` and `strip.py`/
// `previewStrip.ts` are twins: the same render is reachable on the POD (an
// `api_generate` job on the studio's key) and in the BROWSER (a `byok_gen` job
// on the user's own), and a disagreement between them is invisible — the same
// model, the same prompt, a different clip, with nothing saying which half was
// wrong. `falVideo.test.ts` pins them against each other.
//
// WHY A DIALECT TABLE RATHER THAN A FIXED BODY. fal splits a model's modes
// across SEPARATE ENDPOINTS with different field names: Seedance 2.5's
// `image-to-video` takes `image_url` + `end_image_url` (so a chain is
// expressible), while its `reference-to-video` takes `image_urls` /
// `video_urls` / `audio_urls` and no start frame at all. fal DROPS an input an
// endpoint does not declare rather than refusing it, so writing every url into
// every plausible field — which is what the first adapter did — renders a
// perfectly good clip of the wrong thing.
//
// And `duration` is not one TYPE across them: a STRING enum on Seedance
// ("auto", "4".."30"), "auto" plus INTEGER seconds on FLUX 3, an integer range
// on H3. The wrong type is a 422 at submit, so the dialect names it.

/** The dialect, from the catalog row's `local_files.fal`. */
export interface FalVideoSpec {
  /** mode -> endpoint. A mode absent here is a mode this model cannot do.
   *
   *  An entry may be a bare id, or an object that overrides the fields THAT
   *  endpoint speaks — see `falEndpoint`. */
  endpoints?: Record<string, string | FalEndpointEntry>;
  duration?: "string" | "int" | null;
  /** the enum, when the endpoint declares one */
  durations?: string[];
  resolutions?: string[];
  aspect?: boolean;
  /** What THIS endpoint takes for "match nothing / follow the input" —
   *  "auto" (the default when absent), "adaptive" on H3's reference endpoint,
   *  or `null` when its enum has no free value (H3's text-to-video): then the
   *  nearest ratio is always sent. See `falAspect`. */
  aspectFallback?: string | null;
  audioFlag?: string | null;
  negative?: string | null;
  start?: string | null;
  end?: string | null;
  images?: string | null;
  videos?: string | null;
  audios?: string | null;
  /** across every reference list */
  maxRefs?: number | null;
  /** per list — the endpoint's own `maxItems`, where it declares one. H3's
   *  reference endpoint takes 9 images, 3 videos and 3 audio clips. */
  maxImages?: number | null;
  maxVideos?: number | null;
  maxAudios?: number | null;
  /** `false` on an endpoint that declares no seed: sending one anyway is not
   *  an error at fal, it is DROPPED, and a render the studio believes is
   *  reproducible from its stored seed is not. */
  seed?: boolean;
  /** Values sent on EVERY request, after everything else — the provider's own
   *  default does something the studio must not allow. H3 on fal rewrites the
   *  prompt server-side unless `prompt_expansion_mode` is "disabled". */
  pin?: Record<string, unknown> | null;
}

/** What the caller staged, by ROLE. Roles rather than one list because the
 *  providers disagree about what a picture MEANS — a chain's closing frame in
 *  the reference pool reads as "another picture of this scene" instead of "end
 *  exactly here". */
export interface FalShot {
  start?: string | null;
  end?: string | null;
  images?: string[];
  videos?: string[];
  audio?: string[];
  /** Measured lengths of `videos` / `audio`, in order (null = not measured
   *  yet). Read by the capability check before a paid submit (COSTU-20). */
  videoMs?: (number | null)[];
  audioMs?: (number | null)[];
}

/** An endpoint that does not speak the model's own field names. */
export interface FalEndpointEntry extends Partial<Pick<
  FalVideoSpec, "start" | "end" | "images" | "videos" | "audios" | "maxRefs"
    | "maxImages" | "maxVideos" | "maxAudios" | "seed" | "pin"
    | "aspect" | "aspectFallback"
>> {
  id: string;
}

// `aspect` is per-endpoint because H3 on fal declares it on two of its three
// endpoints with two different enums — one model-level flag could only be
// right for one of them.
const ENDPOINT_FIELDS = ["start", "end", "images", "videos", "audios", "maxRefs",
  "maxImages", "maxVideos", "maxAudios", "seed", "pin",
  "aspect", "aspectFallback"] as const;

export const FAL_ASPECTS: [string, number][] = [
  ["21:9", 21 / 9], ["16:9", 16 / 9], ["4:3", 4 / 3],
  ["1:1", 1], ["3:4", 3 / 4], ["9:16", 9 / 16],
];

/** The declared ratio nearest the render's, or the endpoint's FREE value —
 *  `fal_video._aspect`.
 *
 *  A shape that matches nothing declared is better served by the free value
 *  ("auto", "adaptive") than by the nearest enum, which would letterbox or
 *  crop the picture. `fallback: null` means the enum HAS no free value (H3's
 *  text-to-video): the nearest ratio is then always sent — nothing is staged
 *  to crop, and an omitted field is the endpoint's own 16:9, which is how a
 *  portrait t2v came back landscape. With no size known, `null` (send nothing). */
export function falAspect(
  w?: number | null, h?: number | null, fallback: string | null = "auto",
): string | null {
  if (!w || !h) return fallback;
  const want = w / h;
  let best: string | null = fallback;
  let gap = Infinity;
  for (const [name, val] of FAL_ASPECTS) {
    const d = Math.abs(val - want);
    if (d < gap) { best = name; gap = d; }
  }
  return gap <= 0.12 || fallback === null ? best : fallback;
}

/** A resolution label as the SHORT edge it stands for — `fal_video._tier_px`.
 *
 *  "480p" is 480 and "768P" is 768, but "2K" and "4k" are not 2 and 4, which is
 *  what reading the digits alone made them: every K tier sorted BELOW 480p and
 *  the ladder could never choose one. */
export function falTierPx(label: string): number {
  const t = String(label ?? "").trim().toLowerCase();
  const n = parseInt(t.replace(/\D/g, ""), 10) || 0;
  if (t.endsWith("k")) {
    return ({ 1: 1080, 2: 1440, 4: 2160, 8: 4320 } as Record<number, number>)[n] ?? n * 540;
  }
  return n;
}

/** The tier THIS endpoint declares that is nearest the render's SHORT edge.
 *
 *  Clamped to what it serves rather than passed through: FLUX 3 starts at
 *  720p and Seedance 2.0 Fast tops out at the 1080p its row offers, so one
 *  shared tier would be a rejected request on one of them. Short edge, not
 *  height — that is what makes one label right on a portrait cut too
 *  (`renderOutput`'s own rule). */
export function falResolution(
  spec: FalVideoSpec, w?: number | null, h?: number | null,
): string | null {
  const tiers = spec.resolutions ?? [];
  if (!tiers.length) return null;
  const short = Math.min(w || 0, h || 0) || 720;
  const ladder = tiers
    .map((t) => [falTierPx(t), t] as [number, string])
    .sort((a, b) => a[0] - b[0]);
  for (const [px, name] of ladder) if (short <= px + 80) return name;
  return ladder[ladder.length - 1][1];
}

/** `duration` in the shape this endpoint declares, or nothing.
 *
 *  Snapped onto the enum: an unlisted "7" is a 422, and sending nothing
 *  instead would render the endpoint's own default length into a slot cut for
 *  something else. */
export function falDuration(
  spec: FalVideoSpec, seconds?: number | null,
): string | number | null {
  if (!spec.duration || !seconds) return null;
  if (spec.duration === "int") {
    // An integer field can have a RANGE — H3 on fal takes 5..15, and a 3s
    // chain asked for 3, a 422 at submit — so the enum is snapped onto
    // exactly as the string form is.
    const n = Math.round(seconds);
    const allowed = (spec.durations ?? []).filter((d) => /^\d+$/.test(d)).map(Number);
    if (allowed.length && !allowed.includes(n)) {
      return allowed.reduce((a, b) => (Math.abs(a - seconds) <= Math.abs(b - seconds) ? a : b));
    }
    return n;
  }
  const n = String(Math.round(seconds));
  const nums = (spec.durations ?? []).filter((d) => /^\d+$/.test(d));
  if (nums.length && !nums.includes(n)) {
    return nums.reduce((a, b) =>
      Math.abs(+a - seconds) <= Math.abs(+b - seconds) ? a : b);
  }
  return n;
}

/** The endpoint for a mode, and the mode actually served.
 *
 *  Falling back is better than failing, but only DOWNWARD and only visibly: a
 *  chain on a model with no `flf` endpoint is an extend, which is a worse
 *  answer and not a wrong one. Doing it silently is how a picker ends up
 *  offering a mode the render never performs. */
export function falEndpoint(spec: FalVideoSpec, mode: string):
  { endpoint: string; mode: string; degraded: boolean; spec: FalVideoSpec } | null {
  const eps = spec.endpoints ?? {};
  // FIELD AVAILABILITY IS PER-ENDPOINT, NOT PER-MODEL. Seedance 2.5 declares
  // `image_urls` on `reference-to-video` and NOT on `image-to-video`, so a
  // model-level `images` field writes a reference list into an i2v request
  // that fal then drops — and the extend renders without the identity sheets
  // that were staged for it, which is the very failure this module exists to
  // stop one level down.
  const merge = (entry: string | FalEndpointEntry): { id: string; spec: FalVideoSpec } => {
    if (typeof entry === "string") return { id: entry, spec };
    const out: FalVideoSpec = { ...spec };
    for (const k of ENDPOINT_FIELDS) {
      if (k in entry) (out as Record<string, unknown>)[k] = entry[k];
    }
    return { id: entry.id, spec: out };
  };
  if (eps[mode]) {
    const m = merge(eps[mode]);
    return { endpoint: m.id, mode, degraded: false, spec: m.spec };
  }
  for (const alt of ["i2v", "r2v", "t2v"]) {
    if (eps[alt]) {
      const m = merge(eps[alt]);
      return { endpoint: m.id, mode: alt, degraded: true, spec: m.spec };
    }
  }
  return null;
}

export interface FalBodyInput {
  prompt: string;
  negative?: string | null;
  mode: string;
  seconds?: number | null;
  width?: number | null;
  height?: number | null;
  seed?: number | null;
  audio?: boolean | null;
  extra?: Record<string, unknown>;
}

/** The request body. Pure — this is what the twin test pins. */
export function falVideoBody(
  spec: FalVideoSpec, shot: FalShot, req: FalBodyInput,
): Record<string, unknown> {
  const body: Record<string, unknown> = { prompt: req.prompt ?? "" };
  if (req.negative && spec.negative) body[spec.negative] = req.negative;
  if (req.seed != null && spec.seed !== false) body.seed = req.seed & 0x7fffffff;
  const dur = falDuration(spec, req.seconds);
  if (dur != null) body.duration = dur;
  const res = falResolution(spec, req.width, req.height);
  if (res) body.resolution = res;
  if (spec.aspect) {
    // ABSENT means "auto"; an explicit null means no free value — so not `??`,
    // which would turn that null back into "auto" and a 422.
    const ratio = falAspect(req.width, req.height,
      spec.aspectFallback === undefined ? "auto" : spec.aspectFallback);
    if (ratio != null) body.aspect_ratio = ratio;
  }
  if (spec.audioFlag && req.audio != null) body[spec.audioFlag] = !!req.audio;

  const cap = spec.maxRefs ?? 0;
  let used = 0;
  const put = (field: string | null | undefined,
               urls: (string | null | undefined)[], single = false,
               per?: number | null) => {
    if (!field) return;
    let list = urls.filter((u): u is string => !!u);
    // Two ceilings and the tighter wins: `maxRefs` across every list,
    // `max<Kind>` for this list alone.
    if (per) list = list.slice(0, per);
    if (cap) list = list.slice(0, Math.max(0, cap - used));
    if (!list.length) return;
    used += list.length;
    body[field] = single ? list[0] : list;
  };

  if (req.mode === "i2v" || req.mode === "flf") {
    put(spec.start, [shot.start], true);
    if (req.mode === "flf") put(spec.end, [shot.end], true);
    // An i2v endpoint that ALSO declares a reference list takes the rest; one
    // that does not simply never gets them, which is honest — the alternative
    // is writing them into a field fal will drop.
    put(spec.images, shot.images ?? [], false, spec.maxImages);
  } else {
    put(spec.images, shot.images ?? [], false, spec.maxImages);
  }
  put(spec.videos, shot.videos ?? [], false, spec.maxVideos);
  put(spec.audios, shot.audio ?? [], false, spec.maxAudios);
  // The pins LAST, so an `extra` cannot switch a provider-side rewrite back on.
  return { ...body, ...(req.extra ?? {}), ...(spec.pin ?? {}) };
}

/** A row's published fal prices — see `falPriceUsd`. */
export interface FalPricing {
  unit?: string;
  usd?: number;
  /** Per-second price by the `resolution` label the body sends. */
  by_resolution?: Record<string, number>;
  /** Each image reference past `free` costs `usd` (H3 r2v, a Seedream edit). */
  ref_images?: { free?: number; usd?: number };
  /** An image row's larger-size tier: `usd_above` once the area passes `above_px`. */
  usd_above?: number;
  above_px?: number;
}

/**
 * What fal bills for this request, from the row's published prices — the twin
 * of `fal_video.price_usd`, and pinned with it to
 * `__fixtures__/fal_price_cases.json`.
 *
 * fal reports no cost, so this is what the ledger books. It used to be one
 * flat `usd` times the seconds, and fal prices by RESOLUTION: a 720p
 * Seedance 2.5 second is $0.473 and a 1080p one $1.164, where that flat rate
 * booked $0.05 (COSTU-40, read off fal's own model pages). Seconds are the
 * ones the body SENDS when it sends a number — the dialect snaps a request
 * onto the endpoint's grid and fal bills what it renders.
 */
export function falPriceUsd(
  pricing: FalPricing | null | undefined,
  body: Record<string, unknown>,
  seconds?: number | null,
  areaPx?: number | null,
): number {
  const p = pricing ?? {};
  const sent = body.duration;
  if (typeof sent === "number" || (typeof sent === "string" && /^\d+$/.test(sent))) {
    seconds = Number(sent);
  }
  let per = p.by_resolution?.[String(body.resolution ?? "")];
  if (per == null) per = p.usd ?? 0;
  if (p.unit !== "second" && p.usd_above != null && areaPx && areaPx > (p.above_px ?? 0)) {
    per = p.usd_above;
  }
  let cost = p.unit === "second" ? per * (seconds || 6) : per;
  const extra = p.ref_images;
  if (extra) {
    let n = 0;
    for (const [k, v] of Object.entries(body)) {
      if (k.endsWith("image_urls") && Array.isArray(v)) n += v.length;
    }
    cost += Math.max(0, n - (extra.free ?? 0)) * (extra.usd ?? 0);
  }
  return Math.round(cost * 1e6) / 1e6;
}
