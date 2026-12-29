import schemas from '../../director/atlas_schemas.json' with { type: 'json' };
import type { FalShot } from './falVideo.ts';
import { checkAtlasMedia, VIDEO_CAPABILITY_VERSION } from '../../director/video_capabilities.js';
type Field = { enum?: (string | number)[]; minimum?: number; maximum?: number; maxItems?: number; default?: unknown };
// An unpriced endpoint (Kling 4 video-edit) carries no rate at all: the
// quote refuses it, and so does atlasCost below.
const SCHEMAS = schemas as unknown as Record<string, { fields: Record<string, Field>; usd_per_second?: number;
  usd_by_resolution?: Record<string, number>; min_seconds?: number; usd_per_input_image?: number;
  bills_reference_video_seconds?: boolean }>;
const MODES: Record<string,string> = {t2v:'text-to-video',i2v:'image-to-video',flf:'image-to-video',r2v:'reference-to-video',edit:'video-edit',extend:'video-extend'};
export function atlasBody(model: string, shot: FalShot, req: {prompt:string; mode?:string|null; seconds?:number|null; width?:number|null; height?:number|null; seed?:number|null}) {
  const mode = req.mode ?? 't2v', endpoint = model + '/' + (MODES[mode] ?? '');
  const spec = SCHEMAS[endpoint];
  if (!spec) throw new Error('Atlas model does not support this mode');
  if (!req.prompt.trim()) throw new Error('Atlas needs a prompt');
  const f = spec.fields, b: Record<string,unknown> = {model:endpoint,prompt:req.prompt};
  if (f.duration) {
    const d = f.duration;
    let n = Math.ceil(req.seconds || 5);
    if (n <= 0) throw new Error('Atlas requires an explicit positive duration');
    const choices = (d.enum ?? []).filter((v): v is number => typeof v === 'number' && v >= n);
    n = choices.length ? Math.min(...choices) : Math.max(d.minimum ?? 1,n);
    // The ceiling is the endpoint's own (an enum or a maximum), never a fixed 30.
    if ((d.enum && !d.enum.includes(n)) || n > (d.maximum ?? (d.enum ? Infinity : 30))) throw new Error('Atlas duration exceeds the endpoint limit');
    b.duration = n;
  }
  if (f.resolution) {
    const choices = (f.resolution.enum as string[]).filter(r => ['360p','480p','720p','1080p'].includes(r));
    const short = Math.min(req.width || 720,req.height || 720);
    b.resolution = choices.reduce((a,c) => Math.abs(parseInt(c)-short) < Math.abs(parseInt(a)-short) ? c : a);
  }
  const ratioKey = f.ratio ? 'ratio' : f.aspect_ratio ? 'aspect_ratio' : null;
  if (ratioKey) {
    const choices = f[ratioKey].enum as string[], numeric = choices.filter(r => r.includes(':'));
    const gap = (r:string) => Math.abs(Number(r.split(':')[0])/Number(r.split(':')[1]) - (req.width || 16)/(req.height || 9));
    b[ratioKey] = numeric.length ? numeric.reduce((a,c) => gap(c)<gap(a)?c:a) : choices[0];
  }
  const images = shot.images ?? [], videos = shot.videos ?? [], audio = shot.audio ?? [];
  if (mode === 'i2v' || mode === 'flf') {
    if (!shot.start || (mode === 'flf' && !shot.end)) throw new Error('Atlas first/last-frame mode needs its frames');
    if (images.length || videos.length || audio.length) throw new Error('Atlas frame mode cannot also carry references; use reference mode');
    b.image = shot.start;
    if (shot.end) b.last_image = shot.end;
  } else if (mode === 'r2v') {
    if (shot.start || shot.end) throw new Error('Atlas reference mode cannot also carry start/end frames');
    if (!images.length && !videos.length && !audio.length) throw new Error('Atlas reference mode needs media');
    if (f.refers) b.refers = [['image',images],['video',videos],['audio',audio]].flatMap(([type,urls]) => (urls as string[]).map(url=>({type,url})));
    else for (const [key,urls] of [['reference_images',images],['reference_videos',videos],['reference_audios',audio]] as const) if(urls.length) b[key] = urls;
  } else if (mode === 'edit' || mode === 'extend') {
    if (videos.length !== 1 || audio.length || shot.start || shot.end) throw new Error('Atlas video editing requires exactly one video and optional image references');
    b.video = videos[0];
    if(images.length) b.reference_images = images;
  } else if(images.length || videos.length || audio.length || shot.start || shot.end) throw new Error('Atlas text mode cannot silently discard media');
  if(req.seed != null && f.seed) b.seed = Math.trunc(req.seed);
  if(f.watermark) b.watermark = false;
  // PixVerse V7 renders silent unless asked, at the same price. The others
  // default to sound and are sent nothing.
  if(f.generate_audio?.default === false) b.generate_audio = true;
  for(const [key,value] of Object.entries(b)) {
    if(!f[key]) throw new Error('Atlas endpoint does not accept ' + key);
    if(Array.isArray(value) && value.length > (f[key].maxItems ?? 100)) throw new Error('Atlas too many ' + key);
    if(typeof value === 'number' && (value < (f[key].minimum ?? -Infinity) || value > (f[key].maximum ?? Infinity))) throw new Error('Atlas invalid ' + key);
  }
  return b;
}
/** The worker's `atlas_pricing.seconds_cost`, line for line: a tiered
 *  endpoint prices the tier the body asks for and refuses one with no verified
 *  rate; input pictures are added where the vendor bills them. */
export function atlasCost(body: Record<string,unknown>, refVideoMs: (number | null | undefined)[] = []) {
  const spec = SCHEMAS[String(body.model)];
  let rate = spec.usd_per_second;
  if (rate == null && !spec.usd_by_resolution) throw new Error(`Atlas ${String(body.model)} has no verified price`);
  if (spec.usd_by_resolution) {
    const r = spec.usd_by_resolution[String(body.resolution)];
    if (r == null) throw new Error(`Atlas ${String(body.model)} at ${String(body.resolution)} has no verified price`);
    rate = r;
  }
  let seconds = Math.max(Number(body.duration ?? 0), spec.min_seconds ?? 0);
  // Input video billed like output seconds (Seedance 2.6, HappyWan, Muse).
  if (spec.bills_reference_video_seconds) {
    seconds += Math.ceil(refVideoMs.reduce<number>((n, ms) => n + (ms || 0), 0) / 1000);
  }
  const pics = (Array.isArray(body.reference_images) ? body.reference_images.length : 0)
    + (body.image ? 1 : 0) + (body.last_image ? 1 : 0);
  return Math.round((seconds * (rate as number) + pics * (spec.usd_per_input_image ?? 0)) * 1e6) / 1e6;
}

/** The capability contract's media check for a request that is about to be
 *  paid for (COSTU-20): counts per kind, a combined ceiling, per-clip and total
 *  reference seconds, required companions. Throws with every problem named;
 *  returns the limits it could NOT check because a length is unmeasured (the
 *  provider checks those at submit, before any charge). The worker's twin is
 *  providers/atlas_video.check_media. */
export function atlasMediaCheck(endpoint: string, shot: FalShot, mode: string): string[] {
  const edit = mode === 'edit' || mode === 'extend';
  const videos = shot.videos ?? [], audio = shot.audio ?? [];
  const verdict = checkAtlasMedia(endpoint, {
    start: shot.start ?? null, end: shot.end ?? null,
    images: shot.images ?? [],
    videos: edit ? [] : videos.map((_, i) => ({ duration_ms: shot.videoMs?.[i] ?? null })),
    audio: audio.map((_, i) => ({ duration_ms: shot.audioMs?.[i] ?? null })),
    source_video: edit ? (videos.length ? { duration_ms: shot.videoMs?.[0] ?? null } : null) : null,
  });
  if (verdict.problems.length) {
    throw new Error(`${endpoint}: ${verdict.problems.join('; ')} (capability ${VIDEO_CAPABILITY_VERSION}; nothing was submitted)`);
  }
  return verdict.unverified;
}
