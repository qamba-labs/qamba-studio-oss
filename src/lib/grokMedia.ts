// Grok Imagine stills and video, on the same xAI key the director already spends.
//
// THE BILL IS ON THE RESPONSE. `usage.cost_in_usd_ticks` is what xAI charged:
// one dollar is 10,000,000,000 ticks (one cent is 100,000,000). That figure
// is booked when it is present. The rate tables below are only the fallback
// for a reply that omitted it — a successful render with no number at all
// used to vanish from the ledger, and a written zero would show as free.
//
// Rates read off xAI's pricing page on 2026-12-16. Image 2.0 is billed at
// medium quality when the request leaves `quality` off, which this request
// does — the published schema has no quality field to send. Video is per
// second of the resolution we asked for, plus $0.01 for each input image.

/** One dollar in ticks. */
const TICKS_PER_USD = 10_000_000_000;

const IMAGE_ASPECTS: [string, number][] = [
  ["1:1", 1], ["4:3", 4 / 3], ["3:4", 3 / 4], ["16:9", 16 / 9], ["9:16", 9 / 16],
  ["3:2", 3 / 2], ["2:3", 2 / 3], ["21:9", 21 / 9], ["2:1", 2], ["1:2", 1 / 2],
  ["19.5:9", 19.5 / 9], ["9:19.5", 9 / 19.5], ["20:9", 20 / 9], ["9:20", 9 / 20],
  ["5:2", 5 / 2],
];

const VIDEO_ASPECTS: [string, number][] = [
  ["1:1", 1], ["16:9", 16 / 9], ["9:16", 9 / 16], ["4:3", 4 / 3], ["3:4", 3 / 4],
  ["3:2", 3 / 2], ["2:3", 2 / 3], ["21:9", 21 / 9], ["5:2", 5 / 2],
];

/** Image 2.0, medium quality, dollars per generated image. */
const IMAGE_2_MEDIUM: Record<string, number> = { "1k": 0.06, "1.5k": 0.07, "2k": 0.08 };

const VIDEO_PER_SECOND: Record<string, Record<string, number>> = {
  "grok-imagine-video-1.5": { "480p": 0.08, "720p": 0.14, "1080p": 0.25 },
  "grok-imagine-video-1.5-lite": { "480p": 0.02, "720p": 0.03, "1080p": 0.14 },
};

const INPUT_IMAGE_USD = 0.01;
const IMAGE_REFS = 5;
const VIDEO_REFS = 14;
const VIDEO_AUDIOS = 3;
const POLL_MS = 5000;
const TIMEOUT_MS = 30 * 60 * 1000;

export interface GrokGenReq {
  model: string;
  prompt: string;
  width?: number | null;
  height?: number | null;
  seconds?: number | null;
  mode?: string | null;
  start?: string | null;
  end?: string | null;
  images?: string[];
  audios?: string[];
  note?: (pct: number, text: string) => void;
  canceled?: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

type Http = <T = unknown>(
  provider: string, path: string,
  init?: { method?: string; body?: unknown },
) => Promise<T>;

export interface GrokOutput {
  kind: "image" | "video";
  b64?: string;
  url?: string;
  contentType: string;
  costUsd: number;
  meta: Record<string, unknown>;
}

const usd = (n: number) => Math.round(n * 1e6) / 1e6;

/** Dollars from `cost_in_usd_ticks`, or null when the field is missing. */
export function xaiUsdFromTicks(ticks: unknown): number | null {
  const n = typeof ticks === "number" ? ticks : Number(ticks);
  if (!Number.isFinite(n) || n <= 0) return null;
  return usd(n / TICKS_PER_USD);
}

function nearest(table: [string, number][], w?: number | null, h?: number | null): string | null {
  if (!w || !h) return null;
  const r = w / h;
  let best = table[0][0];
  let gap = Infinity;
  for (const [name, ratio] of table) {
    const d = Math.abs(Math.log(r / ratio));
    if (d < gap) { gap = d; best = name; }
  }
  return best;
}

export function grokImageAspect(w?: number | null, h?: number | null): string | null {
  return nearest(IMAGE_ASPECTS, w, h);
}

export function grokVideoAspect(w?: number | null, h?: number | null): string | null {
  return nearest(VIDEO_ASPECTS, w, h);
}

/** `1k` is the API default. The long side picks the tier the request will ask for. */
export function grokImageResolution(w?: number | null, h?: number | null): "1k" | "1.5k" | "2k" {
  const long = Math.max(w || 0, h || 0);
  if (long >= 1800) return "2k";
  if (long >= 1400) return "1.5k";
  return "1k";
}

export function grokVideoResolution(w?: number | null, h?: number | null): "480p" | "720p" | "1080p" {
  const short = Math.min(w || 0, h || 0);
  if (!short) return "720p";
  if (short <= 560) return "480p";
  if (short <= 900) return "720p";
  return "1080p";
}

/** Whole seconds in the range the endpoint accepts. Missing means its default, 8. */
export function grokDuration(seconds?: number | null): number {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return 8;
  return Math.max(1, Math.min(15, Math.round(seconds)));
}

export function grokVideoSupportsRefs(model: string): boolean {
  return model === "grok-imagine-video-1.5";
}

/** Fallback dollars when the reply omitted ticks. Image 2.0 at medium. */
export function grokImageEstimate(model: string, resolution: string, refs: number): number {
  const out = model.startsWith("grok-imagine-image-2")
    ? (IMAGE_2_MEDIUM[resolution] ?? IMAGE_2_MEDIUM["1k"])
    : 0.02;
  const perIn = model.startsWith("grok-imagine-image-2") ? INPUT_IMAGE_USD : 0.002;
  return usd(out + perIn * Math.max(0, refs));
}

export function grokVideoEstimate(
  model: string, resolution: string, seconds: number, inputImages: number,
): number {
  const table = model.includes("lite")
    ? VIDEO_PER_SECOND["grok-imagine-video-1.5-lite"]
    : VIDEO_PER_SECOND["grok-imagine-video-1.5"];
  const per = table[resolution] ?? table["720p"];
  return usd(per * seconds + INPUT_IMAGE_USD * Math.max(0, inputImages));
}

function imageUrls(urls: string[]): { url: string }[] {
  return urls.filter(Boolean).map((url) => ({ url }));
}

function ticksOf(body: unknown): number | null {
  const u = (body as { usage?: { cost_in_usd_ticks?: number } } | null)?.usage;
  return xaiUsdFromTicks(u?.cost_in_usd_ticks);
}

/** Generate, or edit when references are staged. One image comes back. */
export async function grokImage(req: GrokGenReq, http: Http): Promise<GrokOutput> {
  const prompt = req.prompt.trim();
  if (!prompt) throw new Error("Grok Imagine needs a prompt.");
  const model = req.model || "grok-imagine-image-2.0";
  const resolution = grokImageResolution(req.width, req.height);
  const refs = (req.images ?? []).filter(Boolean).slice(0, IMAGE_REFS);
  if ((req.images ?? []).filter(Boolean).length > IMAGE_REFS) {
    req.note?.(0, `Grok Imagine keeps ${IMAGE_REFS} reference images — the rest were left out.`);
  }
  const aspect = grokImageAspect(req.width, req.height);
  const body: Record<string, unknown> = {
    model, prompt, resolution, response_format: "url", n: 1,
  };
  // A single-image edit detects its own ratio. Setting one is for a
  // multi-image edit, where there is no single source frame to copy.
  if (refs.length !== 1 && aspect) body.aspect_ratio = aspect;
  const path = refs.length ? "/v1/images/edits" : "/v1/images/generations";
  if (refs.length === 1) body.image = { url: refs[0] };
  else if (refs.length > 1) body.images = imageUrls(refs);

  const reply = await http<{ data?: { url?: string | null; b64_json?: string | null; mime_type?: string | null }[]; usage?: { cost_in_usd_ticks?: number } }>(
    "xai", path, { method: "POST", body });
  const first = reply.data?.[0];
  if (!first?.url && !first?.b64_json) throw new Error("Grok Imagine returned no image.");
  const costUsd = ticksOf(reply) ?? grokImageEstimate(model, resolution, refs.length);
  return {
    kind: "image",
    url: first.url ?? undefined,
    b64: first.b64_json ?? undefined,
    contentType: first.mime_type || "image/jpeg",
    costUsd,
    meta: { provider: "xai", hosted_model: model, resolution, refs: refs.length },
  };
}

interface VideoPoll {
  status?: string;
  response?: {
    status?: string;
    video?: { url?: string | null; duration?: number };
    usage?: { cost_in_usd_ticks?: number };
    error?: { message?: string };
  };
  video?: { url?: string | null; duration?: number };
  usage?: { cost_in_usd_ticks?: number };
  error?: { message?: string };
}

function videoResult(body: VideoPoll): {
  url?: string | null; duration?: number; ticks?: number; error?: string; status: string;
} {
  const inner = body.response ?? body;
  return {
    url: inner.video?.url,
    duration: inner.video?.duration,
    ticks: inner.usage?.cost_in_usd_ticks ?? body.usage?.cost_in_usd_ticks,
    error: inner.error?.message ?? body.error?.message,
    status: (body.status ?? inner.status ?? "").toLowerCase(),
  };
}

/** Text, a first frame, or reference images. Video 1.5 Lite is text or a still only. */
export async function grokVideo(req: GrokGenReq, http: Http): Promise<GrokOutput> {
  const model = req.model || "grok-imagine-video-1.5";
  const mode = req.mode || "t2v";
  if (mode === "flf" || req.end) {
    throw new Error("Grok Imagine Video cannot end on a given frame — describe the ending in the prompt.");
  }
  const refsOk = grokVideoSupportsRefs(model);
  if (!refsOk && mode === "r2v") {
    throw new Error("Grok Imagine Video 1.5 Lite takes a prompt or one still, not reference images.");
  }
  if (!refsOk && ((req.images ?? []).some(Boolean) || (req.audios ?? []).some(Boolean))) {
    req.note?.(0, "Video 1.5 Lite ignores reference images — only the opening frame is used.");
  }
  const prompt = req.prompt.trim();
  const start = req.start || null;
  if (mode === "i2v" && !start) throw new Error("Image-to-video needs an opening frame.");
  if ((mode === "t2v" || mode === "r2v") && !prompt) throw new Error("Grok Imagine Video needs a prompt.");

  const resolution = grokVideoResolution(req.width, req.height);
  const duration = grokDuration(req.seconds);
  const refs = refsOk ? (req.images ?? []).filter(Boolean).slice(0, VIDEO_REFS) : [];
  const audios = refsOk ? (req.audios ?? []).filter(Boolean).slice(0, VIDEO_AUDIOS) : [];
  const body: Record<string, unknown> = { model, duration, resolution };
  if (prompt) body.prompt = prompt;
  // Image-to-video derives the ratio from the still. Sending one fights it.
  if (!start) {
    const aspect = grokVideoAspect(req.width, req.height);
    if (aspect) body.aspect_ratio = aspect;
  } else {
    body.image = { url: start };
  }
  // A still is the first frame. Reference images are extra, and sending any
  // is what selects reference-to-video. Text-to-video stays a prompt alone.
  if (refsOk && mode !== "t2v" && refs.length) body.reference_images = imageUrls(refs);
  if (refsOk && mode !== "t2v" && audios.length) body.reference_audios = imageUrls(audios);

  const submitted = await http<{ request_id?: string }>(
    "xai", "/v1/videos/generations", { method: "POST", body });
  const id = submitted.request_id;
  if (!id) throw new Error("Grok Imagine Video returned no request id — do not submit it again.");

  const sleep = req.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + TIMEOUT_MS;
  const inputImages = (start ? 1 : 0) + refs.length;
  while (Date.now() < deadline) {
    if (await req.canceled?.()) throw new Error("canceled");
    const polled = await http<VideoPoll>("xai", `/v1/videos/${encodeURIComponent(id)}`);
    const got = videoResult(polled);
    if (got.status === "done") {
      if (!got.url?.startsWith("https://")) {
        throw new Error("Grok Imagine Video finished without a video url.");
      }
      const seconds = got.duration && got.duration > 0 ? got.duration : duration;
      const costUsd = xaiUsdFromTicks(got.ticks)
        ?? grokVideoEstimate(model, resolution, seconds, inputImages);
      return {
        kind: "video", url: got.url, contentType: "video/mp4", costUsd,
        meta: {
          provider: "xai", hosted_model: model, request_id: id,
          resolution, seconds, mode,
        },
      };
    }
    if (got.status === "failed" || got.status === "expired") {
      throw new Error(got.error || `Grok Imagine Video ${got.status} (${id}).`);
    }
    req.note?.(0.4, "Grok Imagine Video " + id);
    await sleep(POLL_MS);
  }
  throw new Error(`Grok Imagine Video did not finish within 30 minutes (${id}).`);
}
