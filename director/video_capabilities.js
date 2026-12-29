// THE VIDEO CAPABILITY CONTRACT (COSTU-20) — what each video model can be
// asked for: duration range, frame quantisation, input modes and reference
// media. One versioned JSON (video_capabilities.json) read by this module and
// its Python twin (worker/video_capabilities.py); both answer the SAME cases in
// video_capabilities.cases.json, so a disagreement fails a test in each
// language rather than shipping as two limits.
//
// Three sources, in this order of authority:
//   - Atlas endpoints: the vendor's own input schema (atlas_schemas.json),
//     re-verified against the live files on the date the contract records.
//     A family name or another supplier's advertised maximum is never used.
//   - Local ComfyUI models: the frame grid the model renders on (H3 17n+5,
//     LTX 2.5 8n+1), recognised from the model's own fps/frame_base/frame_rem.
//     The duration is DERIVED from frames — H3 local is not "15s".
//   - Everything else: the catalog row's own declared range, tagged as such.
//
// Limits only. An entry here is not proof a model renders well at its limit.
import contract from "./video_capabilities.json" with { type: "json" };
import schemas from "./atlas_schemas.json" with { type: "json" };

export const VIDEO_CAPABILITY_VERSION = contract.version;
export const ATLAS_MODES = Object.freeze({ ...contract.atlas_modes });
const SCHEMAS = /** @type {Record<string, {fields: Record<string, any>}>} */ (schemas);

/** A capability refusal: `code` says which limit, `detail` carries the numbers. */
export class CapabilityError extends Error {
  /** @param {string} code @param {string} message @param {object} [detail] */
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "CapabilityError";
    this.code = code;
    this.detail = detail;
  }
}

/** h3_timing.frames_to_ms: whole milliseconds, rounded. No count on these grids
 *  lands on a half millisecond (frames*1000/24 never ends in .5), so JS and
 *  Python rounding agree. */
export const framesToMs = (frames, fps = 24) => Math.round((frames * 1000) / fps);
/** The LONGEST whole-millisecond request that still maps to `frames` — FLOORED,
 *  because the worker re-derives the count with a ceiling (h3_timing
 *  ms_to_frames_ceil, resolve.frame_count). Rounding here would quote a length
 *  that comes back one grid step longer: 362 frames is 15083.33 ms, and 15084 ms
 *  pads to 379 frames. */
export const framesToMsFloor = (frames, fps = 24) => Math.floor((frames * 1000) / fps);
/** Frames covering a duration, rounded up (h3_timing.ms_to_frames_ceil). */
export const msToFramesCeil = (ms, fps = 24) => Math.ceil((ms * fps) / 1000);

/** The grid a model renders on, recognised from its OWN declared fields (a
 *  model_map entry or a catalog row). Null when it declares none. */
export function gridOf(entry) {
  if (!entry) return null;
  const fps = Number(entry.fps), base = Number(entry.frame_base), rem = Number(entry.frame_rem);
  for (const [id, g] of Object.entries(contract.grids)) {
    if (g.fps === fps && g.frame_base === base && g.frame_rem === rem) return id;
  }
  return null;
}

/**
 * Every limit a grid implies. `extended` lifts H3 to its experimental pass.
 *   clip_max_ms  — the longest standalone request that stays on the largest
 *                  legal frame count (no warmup, nothing trimmed);
 *   block_max_ms — an episode block's content ceiling: the planning cap less
 *                  the warmup the pass renders first (h3_timing.MAX_CONTENT_MS
 *                  for H3, pinned by a test).
 */
export function gridLimits(gridId, { extended = false } = {}) {
  const g = contract.grids[gridId];
  if (!g) return null;
  const ext = extended && !!g.extended_max_frames;
  const maxFrames = ext ? g.extended_max_frames : g.max_frames;
  const capFrames = ext ? g.extended_cap_frames : g.cap_frames;
  return {
    grid: gridId, fps: g.fps, frame_base: g.frame_base, frame_rem: g.frame_rem,
    min_frames: g.min_frames, max_frames: maxFrames, cap_frames: capFrames,
    warmup_frames: g.warmup_frames,
    clip_min_ms: framesToMsFloor(g.min_frames, g.fps),
    clip_max_ms: framesToMsFloor(maxFrames, g.fps),
    block_min_ms: g.block_min_ms,
    block_max_ms: framesToMs(capFrames - g.warmup_frames, g.fps),
  };
}

/** Round a frame count UP onto a grid, never below its shortest legal count. */
export function padFrames(gridId, frames) {
  const g = contract.grids[gridId];
  const n = Math.max(Math.ceil(frames), g.min_frames);
  return n + (((g.frame_rem - n) % g.frame_base) + g.frame_base) % g.frame_base;
}

/** The exact Atlas endpoint for a model and an input mode, or null. */
export function atlasEndpoint(apiModel, mode = "t2v") {
  const m = ATLAS_MODES[mode];
  if (!apiModel || !m) return null;
  const ep = `${apiModel}/${m}`;
  return SCHEMAS[ep] ? ep : null;
}

/** Durations the endpoint accepts, in whole seconds. The vendor's `-1` means
 *  "let the model choose" and is never a length a plan can rely on, so it is
 *  dropped here; an endpoint without a duration field (an edit follows its
 *  source) returns []. */
export function atlasDurations(endpoint) {
  const d = SCHEMAS[endpoint]?.fields?.duration;
  if (!d) return [];
  if (Array.isArray(d.enum)) {
    return [...new Set(d.enum.filter((n) => typeof n === "number" && Number.isInteger(n) && n > 0))]
      .sort((a, b) => a - b);
  }
  const lo = Math.max(1, Math.ceil(Number(d.minimum ?? 1))), hi = Math.floor(Number(d.maximum ?? 0));
  const out = [];
  for (let s = lo; s <= hi; s += 1) out.push(s);
  return out;
}

/** The whole seconds an Atlas endpoint renders for a request: the smallest
 *  accepted length that covers it. Null when nothing does (over the maximum). */
export function atlasRenderSeconds(endpoint, ms) {
  const want = Math.max(1, Math.ceil(ms / 1000));
  const ok = atlasDurations(endpoint).filter((s) => s >= want);
  return ok.length ? Math.min(...ok) : null;
}

/** The Atlas model a catalog row calls. `local_files` is withheld from members
 *  by model_catalog_visible, so the contract's own public map is the fallback. */
const apiModelOf = (row) => row?.local_files?.api_model
  ?? (row?.id && !row.id.startsWith("_") ? contract.atlas_models?.[row.id] : null) ?? null;

/**
 * What a catalog video row can be asked for, in one mode.
 * @returns {{model_id: string, version: string, source: string, min_ms: number|null,
 *   max_ms: number|null, choices_s: number[]|null, grid: string|null,
 *   endpoint: string|null, frame_base: number|null, frame_rem: number|null, fps: number|null,
 *   source_video_max_ms?: number}}
 */
export function videoLimits(row, mode = "t2v") {
  if (!row || row.kind !== "video") throw new CapabilityError("not_video", "A video model is required.");
  if (Array.isArray(row.modes) && row.modes.length && !row.modes.includes(mode)) {
    throw new CapabilityError("mode_unsupported",
      `${row.display_name || row.id} does not support ${mode}.`, { model_id: row.id, mode });
  }
  const base = { model_id: row.id, version: VIDEO_CAPABILITY_VERSION, choices_s: null, grid: null,
    endpoint: null, frame_base: null, frame_rem: null, fps: Number(row.fps) || null };
  if (row.provider === "atlas") {
    const endpoint = atlasEndpoint(apiModelOf(row), mode);
    if (!endpoint) {
      throw new CapabilityError("no_endpoint",
        `No verified Atlas schema for ${row.id} in ${mode}.`, { model_id: row.id, mode });
    }
    const media = contract.atlas_media[endpoint] ?? {};
    const choices = atlasDurations(endpoint);
    const out = { ...base, source: "atlas_schema", endpoint, frame_base: 24, frame_rem: 0, fps: 24,
      min_ms: choices.length ? choices[0] * 1000 : null,
      max_ms: choices.length ? choices[choices.length - 1] * 1000 : null,
      choices_s: choices.length ? choices : null };
    if (media.source_video) out.source_video_max_ms = media.source_video.max_s * 1000;
    return out;
  }
  const grid = row.provider === "local" ? gridOf(row) : null;
  if (grid) {
    const g = gridLimits(grid);
    return { ...base, source: "grid", grid, frame_base: g.frame_base, frame_rem: g.frame_rem,
      fps: g.fps, min_ms: g.clip_min_ms, max_ms: g.clip_max_ms };
  }
  if (row.provider === "minimax") {
    const h = contract.hosted.minimax;
    const choices = [];
    for (let s = h.min_seconds; s <= h.max_seconds; s += 1) choices.push(s);
    return { ...base, source: "hosted", min_ms: h.min_seconds * 1000, max_ms: h.max_seconds * 1000,
      choices_s: choices };
  }
  const min = Number(row.capabilities?.min_seconds);
  const max = Number(row.max_seconds);
  return { ...base, source: "catalog",
    min_ms: Number.isFinite(min) && min > 0 ? min * 1000 : null,
    max_ms: Number.isFinite(max) && max > 0 ? max * 1000 : null };
}

/**
 * The length a render will actually have, or a refusal. Over the maximum is
 * always a refusal (`over_max`, needs a split or a re-plan) — never a silent
 * clamp. An Atlas request below the endpoint's minimum renders at that minimum
 * (the quote charges the same seconds); a local grid rounds UP onto its grid.
 */
export function videoWindow(row, durationMs, { mode = "t2v" } = {}) {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) {
    throw new CapabilityError("bad_duration", "A video duration must be a positive number of milliseconds.");
  }
  const cap = videoLimits(row, mode);
  if (cap.max_ms != null && durationMs > cap.max_ms) {
    throw new CapabilityError("over_max",
      `${(durationMs / 1000).toFixed(2)}s is longer than ${row.display_name || row.id} renders in one pass `
      + `(${(cap.max_ms / 1000).toFixed(3).replace(/\.?0+$/, "")}s). Split it or re-plan before rendering.`,
      { needs_replan: true, requested_ms: durationMs, max_ms: cap.max_ms, model_id: row.id, mode });
  }
  if (cap.source === "atlas_schema" || cap.source === "hosted") {
    if (!cap.choices_s) throw new CapabilityError("no_duration", "This endpoint takes its length from its source video.");
    const want = Math.max(1, Math.ceil(durationMs / 1000));
    const seconds = cap.choices_s.find((s) => s >= want);
    return { requested_ms: durationMs, render_ms: seconds * 1000, seconds, frames: null,
      padded: seconds * 1000 > durationMs, capability: cap };
  }
  if (cap.source === "grid") {
    const frames = padFrames(cap.grid, (durationMs * cap.fps) / 1000);
    const renderMs = framesToMs(frames, cap.fps);
    return { requested_ms: durationMs, render_ms: renderMs, seconds: null, frames,
      padded: renderMs > durationMs, capability: cap };
  }
  if (cap.min_ms != null && durationMs < cap.min_ms) {
    throw new CapabilityError("under_min",
      `${row.display_name || row.id} renders at least ${cap.min_ms / 1000}s.`,
      { requested_ms: durationMs, min_ms: cap.min_ms, model_id: row.id, mode });
  }
  return { requested_ms: durationMs, render_ms: durationMs, seconds: null, frames: null,
    padded: false, capability: cap };
}

/**
 * h3_timing.plan_block on ANY contract grid: render long (warmup + content +
 * cooldown), padded UP onto the grid, shedding cooldown then warmup to stay
 * under the model's largest legal count; an H3 pass keeps its 90-frame floor.
 * Field names are the worker's TimingPlan, so both twins answer the same golden
 * cases. Throws `over_max` when the content alone cannot fit one pass.
 */
export function planRender(gridId, contentMs, { warmupF = null, cooldownF = 6, extended = false } = {}) {
  const g = gridLimits(gridId, { extended });
  const grid = contract.grids[gridId];
  if (!(typeof contentMs === "number" && Number.isFinite(contentMs) && contentMs > 0)) {
    throw new CapabilityError("bad_duration", "content_ms must be positive");
  }
  let warmup = warmupF ?? g.warmup_frames, cooldown = cooldownF;
  const contentF = msToFramesCeil(contentMs, g.fps);
  if (contentF > g.max_frames) {
    throw new CapabilityError("over_max", `content ${contentMs}ms needs ${contentF}f > ${g.max_frames}f max`,
      { needs_replan: true, requested_ms: contentMs, max_frames: g.max_frames, grid: gridId });
  }
  let renderF = padFrames(gridId, contentF + warmup + cooldown);
  while (renderF > g.max_frames && cooldown > 0) renderF = padFrames(gridId, contentF + warmup + --cooldown);
  while (renderF > g.max_frames && warmup > 0) renderF = padFrames(gridId, contentF + --warmup + cooldown);
  if (renderF > g.max_frames) {
    throw new CapabilityError("over_max", `content ${contentMs}ms cannot fit a single pass`,
      { needs_replan: true, requested_ms: contentMs, grid: gridId });
  }
  if (grid.trained_min_frames && renderF < grid.trained_min_frames) {
    renderF = padFrames(gridId, grid.trained_min_frames);
  }
  const warmupMs = framesToMs(warmup, g.fps), renderMs = framesToMs(renderF, g.fps);
  return { content_ms: Math.trunc(contentMs), warmup_f: warmup, cooldown_f: cooldown,
    content_f: contentF, render_f: renderF, render_ms: renderMs, trim_start_ms: warmupMs,
    trim_ms: Math.trunc(contentMs), audio_offset_ms: -warmupMs, audio_ms: renderMs };
}

/** Block (episode) limits for the model an episode renders on: only models
 *  with a known grid can be planned into blocks. Null otherwise. */
export function blockLimits(entry, { extended = false } = {}) {
  const grid = gridOf(entry);
  return grid ? gridLimits(grid, { extended: extended && grid === "h3" }) : null;
}

/** The endpoint mode a storyboard block uses on an Atlas model: references
 *  first (that is where the cast, the place and the recorded lines go), then an
 *  opening frame, then text. */
const HOSTED_BLOCK_MODES = ["r2v", "i2v", "t2v"];
const NATIVE_TIERS = ["360p", "480p", "720p", "1080p"];

/** Is this block model a supplier's model rather than one the studio's own
 *  GPUs render? A block's `params.model_key` is then the CATALOG id. */
export function isHostedBlockModel(modelId) {
  return typeof modelId === "string" && !modelId.startsWith("_") && !!contract.atlas_models[modelId];
}

/**
 * Block (episode) limits for a hosted Atlas video model, read off the vendor's
 * own schema: how long one pass may be and what it can be handed. Null for
 * anything that is not one. A model that renders longer tomorrow needs a new
 * schema snapshot and nothing here.
 */
export function hostedBlockLimits(modelId) {
  if (!isHostedBlockModel(modelId)) return null;
  const apiModel = contract.atlas_models[modelId];
  const mode = HOSTED_BLOCK_MODES.find((m) => atlasEndpoint(apiModel, m) && atlasDurations(atlasEndpoint(apiModel, m)).length);
  if (!mode) return null;
  const endpoint = atlasEndpoint(apiModel, mode);
  const seconds = atlasDurations(endpoint);
  const refs = contract.atlas_media[endpoint]?.refs ?? null;
  const frames = contract.atlas_media[atlasEndpoint(apiModel, "i2v") ?? ""]?.frames ?? null;
  const offered = (SCHEMAS[endpoint].fields.resolution?.enum ?? []).filter((r) => NATIVE_TIERS.includes(r));
  return {
    plane: "hosted", model_id: modelId, api_model: apiModel, mode, endpoint, grid: null,
    block_min_ms: Math.max(contract.grids.h3.block_min_ms, seconds[0] * 1000),
    block_max_ms: seconds[seconds.length - 1] * 1000,
    max_images: refs ? (refs.images?.max ?? refs.combined_max ?? 0) : 0,
    max_audio: refs ? (refs.audio?.max ?? refs.combined_max ?? 0) : 0,
    audio_total_max_ms: refs?.audio?.total_max_s != null ? refs.audio.total_max_s * 1000 : null,
    opens_on_frame: !!frames, ends_on_frame: !!frames?.end,
    tiers: offered.length ? offered.slice().sort((a, b) => parseInt(a, 10) - parseInt(b, 10)) : ["720p"],
    prompt_max_chars: contract.atlas_media[endpoint]?.prompt_max_chars ?? null,
  };
}

/** The size a hosted block is asked for: the episode's own shape at the
 *  smallest tier that is not SMALLER than the episode, else the largest the
 *  model has. The quote and the adapter both take the tier nearest the short
 *  edge, so asking for a tier's exact edge is what makes them agree. */
export function hostedRenderSize(modelId, width, height) {
  const lim = hostedBlockLimits(modelId);
  if (!lim) return null;
  const w = Number(width) > 0 ? Number(width) : 1280, h = Number(height) > 0 ? Number(height) : 720;
  const short = Math.min(w, h), long = Math.max(w, h);
  // 704 is the 720p family's own height on the studio's grid.
  const tier = lim.tiers.find((t) => parseInt(t, 10) >= short - 16) ?? lim.tiers[lim.tiers.length - 1];
  const edge = parseInt(tier, 10);
  const other = Math.floor((long * edge) / short / 2 + 0.5) * 2;
  return w >= h ? { tier, width: other, height: edge } : { tier, width: edge, height: other };
}

/**
 * Check the media an Atlas request would carry against the endpoint's
 * documented limits BEFORE anything is paid for.
 * @param {string} endpoint
 * @param {{start?: unknown, end?: unknown, images?: Array<{duration_ms?: number|null}|string>,
 *   videos?: Array<{duration_ms?: number|null}|string>, audio?: Array<{duration_ms?: number|null}|string>,
 *   source_video?: {duration_ms?: number|null}|null}} media
 * @returns {{problems: string[], unverified: string[]}} `unverified` names limits that
 *   could not be checked because a duration is unknown — the provider checks those.
 */
export function checkAtlasMedia(endpoint, media = {}) {
  const spec = contract.atlas_media[endpoint];
  const fields = SCHEMAS[endpoint]?.fields;
  const problems = [], unverified = [];
  if (!spec || !fields) return { problems: [`no verified media limits for ${endpoint}`], unverified };
  const list = (x) => (Array.isArray(x) ? x : []);
  const ms = (x) => (x && typeof x === "object" && Number.isFinite(Number(x.duration_ms))
    && x.duration_ms != null ? Number(x.duration_ms) : null);
  const images = list(media.images), videos = list(media.videos), audio = list(media.audio);
  if (spec.frames) {
    if (!media.start) problems.push("a start frame is required");
    if (media.end && !spec.frames.end) problems.push("this endpoint has no last-frame input");
  } else if (media.start || media.end) {
    problems.push("this endpoint has no start/last-frame input");
  }
  const refs = spec.refs;
  if (!refs) {
    if (images.length || videos.length || audio.length) problems.push("this endpoint takes no reference media");
  } else {
    if (refs.combined_max != null && images.length + videos.length + audio.length > refs.combined_max) {
      problems.push(`at most ${refs.combined_max} references in total`);
    }
    for (const [kind, items] of [["images", images], ["videos", videos], ["audio", audio]]) {
      const r = refs[kind] ?? {};
      if (r.max != null && items.length > r.max) {
        problems.push(r.max === 0 ? `this endpoint takes no reference ${kind}`
          : `at most ${r.max} reference ${kind}`);
      }
      const lengths = items.map(ms);
      if (r.min_s != null || r.max_s != null || r.total_max_s != null) {
        if (lengths.some((v) => v == null) && items.length) unverified.push(`reference ${kind} durations`);
        for (const v of lengths) {
          if (v == null) continue;
          if (r.min_s != null && v < r.min_s * 1000) problems.push(`each reference ${kind === "audio" ? "audio" : "video"} must be at least ${r.min_s}s`);
          if (r.max_s != null && v > r.max_s * 1000) problems.push(`each reference ${kind === "audio" ? "audio" : "video"} must be at most ${r.max_s}s`);
        }
        const known = lengths.filter((v) => v != null);
        if (r.total_max_s != null && known.reduce((a, b) => a + b, 0) > r.total_max_s * 1000) {
          problems.push(`reference ${kind} must total at most ${r.total_max_s}s`);
        }
      }
      if (r.needs_visual && items.length && !images.length && !videos.length) {
        problems.push("reference audio needs at least one reference image or video");
      }
    }
    if (endpoint.endsWith("/reference-to-video") && !images.length && !videos.length && !audio.length) {
      problems.push("reference mode needs at least one reference");
    }
  }
  if (spec.source_video) {
    const v = media.source_video ?? null;
    if (!v) problems.push("a source video is required");
    else {
      const d = ms(v);
      if (d == null) unverified.push("source video duration");
      else if (d > spec.source_video.max_s * 1000) problems.push(`the source video must be at most ${spec.source_video.max_s}s`);
    }
  }
  return { problems: [...new Set(problems)], unverified: [...new Set(unverified)] };
}

/** Which inputs the endpoint bills for, as the contract records them. */
export const atlasBillable = (endpoint) => [...(contract.atlas_media[endpoint]?.billable ?? [])];

/** Human text for a model's pass and block limits, for the Director's persona
 *  and guide. `null` fields are simply not stated. */
export function describeLimits(row) {
  try {
    const cap = videoLimits(row, Array.isArray(row?.modes) && row.modes.length ? row.modes[0] : "t2v");
    const grid = cap.grid ? gridLimits(cap.grid) : null;
    return {
      passSeconds: cap.max_ms != null ? cap.max_ms / 1000 : null,
      blockSeconds: grid ? grid.block_max_ms / 1000 : cap.max_ms != null ? cap.max_ms / 1000 : null,
      minSeconds: cap.min_ms != null ? cap.min_ms / 1000 : null,
      choices: cap.choices_s,
      source: cap.source,
    };
  } catch {
    return null;
  }
}

/**
 * Reference tags a prompt names that the request does not actually stage
 * (COSTU-20). A written `<Video_1>` or `@Video1` with no video attached is not
 * a bound continuation — the provider receives words, and the model invents
 * what the tag was meant to carry. Picture/Image tags count the start and end
 * frames as well as the reference images.
 * @param {string} prompt
 * @param {{images?: number, videos?: number, audio?: number, frames?: number}} staged
 * @returns {string[]} the unbound tags, in order of first appearance
 */
export function unboundReferenceTags(prompt, staged = {}) {
  const have = {
    picture: (staged.images ?? 0) + (staged.frames ?? 0),
    video: staged.videos ?? 0,
    audio: staged.audio ?? 0,
  };
  const out = [];
  const re = /<\s*(Picture|Image|Video|Audio)[_\s]*(\d+)\s*>|@(Image|Picture|Video|Audio)[_\s]*(\d+)|\[(Image|Picture|Video|Audio)[_\s]*(\d+)\]/gi;
  for (const m of String(prompt ?? "").matchAll(re)) {
    const kind = (m[1] || m[3] || m[5]).toLowerCase();
    const n = Number(m[2] || m[4] || m[6]);
    const pool = kind === "image" || kind === "picture" ? "picture" : kind;
    if (n > have[pool] && !out.includes(m[0])) out.push(m[0]);
  }
  return out;
}
