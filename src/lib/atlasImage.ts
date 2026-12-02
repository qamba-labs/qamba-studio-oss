// Images through Atlas Cloud (Seedream, Nano Banana, Kling Image) — the browser
// twin of worker/providers/atlas_image.py's pure half (`build_body` + `cost_usd`).
//
// Both validate against director/atlas_image_schemas.json, and
// scripts/gen_atlas_image_golden.py runs the REAL Python over shared cases and
// writes the fixture `atlasImage.test.ts` reads — so the two cannot drift into
// sending different requests for the same picture.
import schemas from "../../director/atlas_image_schemas.json" with { type: "json" };

type Field = { enum?: (string | number)[]; maxItems?: number; minItems?: number; minimum?: number; maximum?: number };
type Spec = {
  fields: Record<string, Field>;
  usd_per_image?: number; usd_per_image_above?: number; above_px?: number;
  usd_by_resolution?: Record<string, number>;
  usd_per_input_image?: number; usd_per_extra_image?: number;
};
const SCHEMAS = schemas as unknown as Record<string, Spec>;

export interface AtlasImageEndpoints { t2i?: string; edit?: string }
export interface AtlasImagePolicy { resolutions?: string[]; set_size?: number }

const DEFAULT_SIDE = 1536;
const TIER_PX: Record<string, number> = { "1k": 1024 * 1024, "2k": 2048 * 2048, "4k": 4096 * 4096, "8k": 8192 * 8192 };

/** The documented size nearest the requested one: closest ASPECT first, then
 *  closest area — the Python twin's key, compared on the same raw values. */
export function snapAtlasSize(choices: string[], width?: number | null, height?: number | null): string {
  const w = width || DEFAULT_SIDE, h = height || DEFAULT_SIDE;
  const want = Math.log(w / h);
  const key = (s: string): [number, number] => {
    const [cw, ch] = s.split("*").map(Number);
    return [Math.abs(Math.log(cw / ch) - want), Math.abs(cw * ch - w * h)];
  };
  return choices.reduce((best, s) => {
    const [a1, a2] = key(s), [b1, b2] = key(best);
    return a1 < b1 || (a1 === b1 && a2 < b2) ? s : best;
  });
}

function refKey(f: Record<string, Field>): string | null {
  return f.images ? "images" : f.reference_images ? "reference_images" : null;
}

function aspect(choices: string[], width?: number | null, height?: number | null): string {
  const numeric = choices.filter((c) => c.includes(":"));
  if (!width || !height || !numeric.length) return choices.includes("auto") ? "auto" : (numeric[0] ?? choices[0]);
  const want = Math.log(width / height);
  const gap = (r: string) => { const [a, b] = r.split(":").map(Number); return Math.abs(Math.log(a / b) - want); };
  return numeric.reduce((best, r) => (gap(r) < gap(best) ? r : best));
}

function tier(choices: string[], allowed: string[] | undefined, width?: number | null, height?: number | null): string {
  const tiers = choices.filter((t) => t in TIER_PX && (!allowed?.length || allowed.includes(t)))
    .sort((a, b) => TIER_PX[a] - TIER_PX[b]);
  if (!tiers.length) throw new Error("no allowed resolution tier on this endpoint");
  if (!width || !height) return tiers[0]; // unsized: the cheapest tier, which is what the quote prices
  const px = width * height;
  return tiers.find((t) => TIER_PX[t] >= 0.75 * px) ?? tiers[tiers.length - 1];
}

export function atlasImageBody(
  endpoints: AtlasImageEndpoints | undefined,
  req: { prompt: string; mode?: string | null; width?: number | null; height?: number | null; refs?: string[] },
  policy: AtlasImagePolicy = {},
): { endpoint: string; body: Record<string, unknown> } {
  const refs = (req.refs ?? []).filter(Boolean);
  const wantsRefs = refs.length > 0 || req.mode === "edit" || req.mode === "r2i";
  const served = wantsRefs && endpoints?.edit ? "edit" : "t2i";
  const endpoint = endpoints?.[served];
  if (!endpoint) throw new Error(`this Atlas image row declares no '${served}' endpoint`);
  const spec = SCHEMAS[endpoint];
  if (!spec) throw new Error(`Atlas image endpoint ${endpoint} is not in the schema snapshot`);
  if (!req.prompt?.trim()) throw new Error("Atlas needs a prompt");
  const f = spec.fields;
  const body: Record<string, unknown> = { model: endpoint, prompt: req.prompt };
  const rk = refKey(f);
  if (refs.length) {
    if (!rk) throw new Error(`${endpoint} takes no reference images`);
    const cap = f[rk].maxItems ?? 100;
    if (refs.length > cap) throw new Error(`${endpoint} takes at most ${cap} reference images, got ${refs.length}`);
    body[rk] = refs;
  } else if (wantsRefs) {
    throw new Error("an edit needs at least one reference image");
  }
  if (f.size?.enum) body.size = snapAtlasSize(f.size.enum as string[], req.width, req.height);
  if (f.aspect_ratio?.enum) body.aspect_ratio = aspect(f.aspect_ratio.enum as string[], req.width, req.height);
  if (f.resolution?.enum) body.resolution = tier(f.resolution.enum as string[], policy.resolutions, req.width, req.height);
  if (f.num_images) {
    const n = Math.trunc(policy.set_size ?? 1);
    const lo = f.num_images.minimum ?? 1, hi = f.num_images.maximum ?? 1;
    if (n < lo || n > hi) throw new Error(`${endpoint} makes ${lo}-${hi} images per request, not ${n}`);
    body.num_images = n;
  }
  if ((f.output_format?.enum ?? []).includes("png")) body.output_format = "png";
  for (const k of Object.keys(body)) if (!f[k]) throw new Error("Atlas endpoint does not accept " + k);
  return { endpoint, body };
}

export function atlasImageCost(body: Record<string, unknown>): number {
  const spec = SCHEMAS[String(body.model)];
  const n = Number(body.num_images ?? 1);
  let per: number;
  if (spec.usd_by_resolution) per = spec.usd_by_resolution[String(body.resolution)];
  else if (spec.above_px != null && body.size) {
    const [w, h] = String(body.size).split("*").map(Number);
    per = w * h > spec.above_px ? spec.usd_per_image_above! : spec.usd_per_image!;
  } else per = spec.usd_per_image!;
  const refs = ((body.images ?? body.reference_images) as string[] | undefined)?.length ?? 0;
  const extra = refs * (spec.usd_per_input_image ?? 0) + Math.max(0, refs - 1) * (spec.usd_per_extra_image ?? 0);
  return Math.round((n * per + extra) * 1e6) / 1e6;
}
