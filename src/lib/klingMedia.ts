// Kling's own API (api-singapore.klingai.com) — the request a stored key sends.
//
// Pure on purpose, the same way `minimaxVideo.ts` and `atlasVideo.ts` are: the
// adapter polls, this file decides the body, and a test can pin the body
// without a key. Field names are the ones Kling publishes for 4.0 and 4.0
// Flash (text-to-video, image-to-video, omni-video, image-generation), read
// 2026-12-18. A mode this file does not build is a mode the catalog must not
// claim — Flash image-to-video publishes `first_frame` only, so a closing
// frame on that row would be a 1201 after the shot was already queued.

import type { FalShot } from "./falVideo.ts";

export type KlingVideoModel = "kling-4.0" | "kling-4.0-flash";

export const KLING_MAX_SECONDS: Record<KlingVideoModel, number> = {
  "kling-4.0": 30,
  "kling-4.0-flash": 20,
};

/** No reference video. Official list price, USD per output second. */
const VIDEO_RATE: Record<KlingVideoModel, Record<string, number>> = {
  "kling-4.0": { "720p": 0.157, "1080p": 0.235, "4k": 0.549 },
  "kling-4.0-flash": { "720p": 0.094 },
};
/** With a reference video. Multiplied by output×2 when the reference is no
 *  longer than the output, otherwise by input + output. */
const VIDEO_WITH_INPUT: Record<KlingVideoModel, Record<string, number>> = {
  "kling-4.0": { "720p": 0.094, "1080p": 0.141, "4k": 0.329 },
  "kling-4.0-flash": { "720p": 0.063 },
};

const IMAGE_RATE: Record<string, number> = { "2k": 0.063, "4k": 0.094, "8k": 0.157 };
const IMAGE_REF_USD = 0.003;

const T2V_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const OMNI_RATIOS = [...T2V_RATIOS, "adaptive"];
const IMAGE_RATIOS = ["21:9", "16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16"];

const WATERMARK = { watermark_info: { enabled: false } };

const round = (n: number) => Math.round(n * 1e6) / 1e6;

export function klingSeconds(model: KlingVideoModel, seconds?: number | null): number {
  const n = Math.round(seconds || 5);
  return Math.max(3, Math.min(KLING_MAX_SECONDS[model], n));
}

export function klingVideoResolution(
  model: KlingVideoModel, width?: number | null, height?: number | null,
): string {
  if (model === "kling-4.0-flash") return "720p";
  const short = Math.min(width || 1080, height || 1080);
  if (short <= 800) return "720p";
  if (short <= 1440) return "1080p";
  return "4k";
}

export function klingAspect(
  kind: "t2v" | "omni" | "image",
  width?: number | null, height?: number | null,
): string {
  if (kind === "image") return nearestRatio([...IMAGE_RATIOS, "auto"], width, height, "auto");
  if (kind === "omni") return nearestRatio(OMNI_RATIOS, width, height, "adaptive");
  return nearestRatio(T2V_RATIOS, width, height, "16:9");
}

function nearestRatio(choices: string[], width?: number | null, height?: number | null, fallback = "16:9"): string {
  const numeric = choices.filter((c) => c.includes(":"));
  if (!width || !height || !numeric.length) {
    return choices.includes(fallback) ? fallback : numeric[0];
  }
  const want = Math.log(width / height);
  const gap = (r: string) => {
    const [a, b] = r.split(":").map(Number);
    return Math.abs(Math.log(a / b) - want);
  };
  const best = numeric.reduce((a, c) => (gap(c) < gap(a) ? c : a));
  if (gap(best) > 0.12 && choices.includes("adaptive")) return "adaptive";
  if (gap(best) > 0.12 && choices.includes("auto")) return "auto";
  return best;
}

export interface KlingCall {
  path: string;
  body: Record<string, unknown>;
  seconds: number;
  resolution: string;
  /** Measured reference-video seconds, when every clip had a length. */
  inputVideoSeconds: number | null;
}

function urls(list?: (string | null)[]): string[] {
  return (list ?? []).filter((u): u is string => !!u);
}

function measuredVideos(shot: FalShot): { seconds: number | null; count: number } {
  const videos = urls(shot.videos);
  if (!videos.length) return { seconds: 0, count: 0 };
  const ms = shot.videoMs ?? [];
  if (videos.some((_, i) => ms[i] == null)) return { seconds: null, count: videos.length };
  const seconds = videos.reduce((sum, _, i) => sum + (ms[i] as number) / 1000, 0);
  return { seconds, count: videos.length };
}

function sdr(model: KlingVideoModel): Record<string, string> {
  return model === "kling-4.0" ? { dynamic_range: "sdr" } : {};
}

/** The create call for one shot. Throws before anything is submitted when the
 *  mode cannot carry what was staged — a paid request that drops a frame is
 *  a different shot. */
export function klingVideoCall(
  model: KlingVideoModel,
  shot: FalShot,
  req: { prompt: string; mode?: string | null; seconds?: number | null; width?: number | null; height?: number | null },
): KlingCall {
  const prompt = req.prompt?.trim() ?? "";
  if (!prompt) throw new Error("Kling needs a prompt");
  const mode = req.mode ?? "t2v";
  const seconds = klingSeconds(model, req.seconds);
  const resolution = klingVideoResolution(model, req.width, req.height);
  const images = urls(shot.images);
  const videos = urls(shot.videos);
  const audio = urls(shot.audio);
  const start = shot.start || null;
  const end = shot.end || null;
  const media = images.length + videos.length + audio.length + (start ? 1 : 0) + (end ? 1 : 0);

  if (mode === "t2v") {
    if (media) throw new Error("Kling text mode cannot carry pictures or clips; use image or reference mode");
    return {
      path: `/text-to-video/${model}`,
      seconds, resolution, inputVideoSeconds: 0,
      body: {
        prompt,
        settings: {
          duration: seconds, resolution,
          aspect_ratio: nearestRatio(T2V_RATIOS, req.width, req.height),
          ...sdr(model),
        },
        options: WATERMARK,
      },
    };
  }

  if (mode === "i2v" || mode === "flf") {
    if (model === "kling-4.0-flash" && (mode === "flf" || end)) {
      throw new Error("Kling 4.0 Flash image-to-video takes a first frame only");
    }
    if (!start || (mode === "flf" && !end)) throw new Error("Kling keyframe mode needs its frames");
    if (images.length || videos.length || audio.length) {
      throw new Error("Kling keyframe mode cannot also carry references; use reference mode");
    }
    const first: Record<string, string> = { type: "first_frame", url: start };
    if (end) first.id = "frame_1";
    const contents: Record<string, string>[] = [{ type: "prompt", text: prompt }, first];
    if (end) contents.push({ type: "last_frame", url: end, id: "last_frame" });
    return {
      path: `/image-to-video/${model}`,
      seconds, resolution, inputVideoSeconds: 0,
      body: {
        contents,
        settings: { duration: seconds, resolution, ...sdr(model) },
        options: WATERMARK,
      },
    };
  }

  if (mode === "r2v") {
    if (start || end) throw new Error("Kling reference mode cannot also carry start or end frames");
    if (audio.length) throw new Error("Kling references take images and videos, not audio clips");
    if (!images.length && !videos.length) throw new Error("Kling reference mode needs a picture or a clip");
    if (images.length > 10) throw new Error("Kling takes at most 10 reference images");
    if (videos.length > 5) throw new Error("Kling takes at most 5 reference videos");
    if (images.length + videos.length > 15) throw new Error("Kling takes at most 15 references");
    const contents: Record<string, string>[] = [{ type: "prompt", text: prompt }];
    images.forEach((url, i) => contents.push({ type: "refer_image", url, id: `image_${i + 1}` }));
    videos.forEach((url, i) => contents.push({ type: "feature_video", url, id: `video_${i + 1}` }));
    const measured = measuredVideos(shot);
    return {
      path: `/omni-video/${model}`,
      seconds, resolution, inputVideoSeconds: measured.seconds,
      body: {
        contents,
        settings: {
          duration: seconds, resolution,
          aspect_ratio: nearestRatio(OMNI_RATIOS, req.width, req.height, "adaptive"),
          ...sdr(model),
        },
        options: WATERMARK,
      },
    };
  }

  throw new Error(`Kling has no ${mode} mode`);
}

/** List price for the body we are about to send. Unmeasured reference video
 *  is quoted as output×2, which is the rate when the reference is no longer
 *  than the result — the common case, and the one that must not price as free. */
export function klingVideoCost(
  model: KlingVideoModel, resolution: string, seconds: number, inputVideoSeconds: number | null,
): number {
  // Null is "a reference video was sent and its length was not measured".
  // Quoting the no-input rate would book the shot as cheaper than it is.
  if (inputVideoSeconds == null) {
    return round((VIDEO_WITH_INPUT[model][resolution] ?? 0) * seconds * 2);
  }
  if (inputVideoSeconds <= 0) {
    return round((VIDEO_RATE[model][resolution] ?? 0) * seconds);
  }
  const rate = VIDEO_WITH_INPUT[model][resolution] ?? 0;
  const billed = inputVideoSeconds <= seconds ? seconds * 2 : inputVideoSeconds + seconds;
  return round(rate * billed);
}

export function klingImageResolution(width?: number | null, height?: number | null): string {
  if (!width || !height) return "2k";
  const px = width * height;
  const tiers: [string, number][] = [["2k", 2048 * 2048], ["4k", 4096 * 4096], ["8k", 8192 * 8192]];
  return tiers.find(([, area]) => area >= 0.75 * px)?.[0] ?? "8k";
}

export interface KlingImageCall {
  path: string;
  body: Record<string, unknown>;
  resolution: string;
  refs: number;
}

export function klingImageCall(req: {
  prompt: string; mode?: string | null; width?: number | null; height?: number | null; refs?: string[];
}): KlingImageCall {
  const prompt = req.prompt?.trim() ?? "";
  if (!prompt) throw new Error("Kling needs a prompt");
  const refs = urls(req.refs);
  const wantsRefs = req.mode === "edit" || req.mode === "r2i";
  if (wantsRefs && !refs.length) throw new Error("an edit needs at least one reference image");
  if (refs.length > 10) throw new Error("Kling Image takes at most 10 reference images");
  const resolution = klingImageResolution(req.width, req.height);
  const contents: Record<string, string>[] = [{ type: "prompt", text: prompt }];
  refs.forEach((url, i) => contents.push({ type: "refer_image", url, id: `image_${i + 1}` }));
  return {
    path: "/image-generation/kling-4.0",
    resolution, refs: refs.length,
    body: {
      contents,
      settings: {
        result_type: "single", n: 1, resolution,
        aspect_ratio: nearestRatio([...IMAGE_RATIOS, "auto"], req.width, req.height, "auto"),
      },
      options: WATERMARK,
    },
  };
}

export function klingImageCost(resolution: string, refs: number): number {
  return round((IMAGE_RATE[resolution] ?? IMAGE_RATE["2k"]) + refs * IMAGE_REF_USD);
}
