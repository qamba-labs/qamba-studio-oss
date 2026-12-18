// Find the hard cuts in a video, in the browser, before it is uploaded.
//
// WHY HERE. An imported film is only workable shot by shot: a retake, an
// extend, the director and the takes bar all act on one shot, and a two-minute
// file laid on the timeline as one clip offers none of that. The worker could
// run ffmpeg's scene filter, but the file is still on this machine when the
// user picks it — sampling it here costs no upload, no pod and no job, and the
// clips land on the cut already split.
//
// HOW. Two passes over a hidden <video> fed from a blob URL (so the canvas is
// never tainted and every seek is local):
//   1. sample tiny greyscale frames at a few frames per second and score each
//      against the one before it (mean absolute luma difference, plus how far
//      the luma histogram moved — the histogram survives camera motion that a
//      pixel diff reads as a cut);
//   2. for each score that stands out, both absolutely and against its own
//      neighbourhood, bisect between the two samples to the frame the cut is on.
// Only the decision (`cutsFromScores`) is pure, so only it is unit-tested; the
// sampling is a loop of seeks and draws that a browser has to run.

export interface FrameScore { t: number; d: number }

export interface CutOptions {
  /** a shot shorter than this is folded into its neighbour (flashes, dissolves) */
  minShotSec?: number;
  /** below this a change is never a cut, however quiet the shot around it */
  abs?: number;
  /** ...and it must be this many times the median change near it */
  rel?: number;
  /** how many samples either side make up "near it" */
  window?: number;
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Cut times (seconds) from per-sample change scores. `scores[i].t` is the
 *  time of the LATER frame of the pair the score compares, so a cut reported at
 *  `t` means "a new shot is showing by t". Pure. */
export function cutsFromScores(scores: FrameScore[], opts: CutOptions = {}): number[] {
  const { minShotSec = 0.6, abs = 0.22, rel = 3, window = 6 } = opts;
  const cuts: number[] = [];
  for (let i = 0; i < scores.length; i++) {
    const { t, d } = scores[i];
    if (d < abs) continue;
    const near = scores
      .slice(Math.max(0, i - window), i + window + 1)
      .filter((_, j) => j !== Math.min(i, window))
      .map((s) => s.d);
    const base = median(near);
    if (d < rel * Math.max(base, 0.02)) continue;
    // A local maximum only: a cut spread over two samples (the cut landed
    // between them and both pairs moved) is still one cut.
    if (i > 0 && scores[i - 1].d > d) continue;
    if (i + 1 < scores.length && scores[i + 1].d > d) continue;
    const last = cuts[cuts.length - 1];
    if (last != null && t - last < minShotSec) continue;
    if (t < minShotSec) continue;
    cuts.push(t);
  }
  return cuts;
}

/** The shots a set of cuts makes of a video of `durationSec`, dropping a tail
 *  shorter than `minShotSec` into the shot before it. Pure. */
export function shotsFromCuts(cuts: number[], durationSec: number, minShotSec = 0.6): { inSec: number; outSec: number }[] {
  const edges = [0, ...cuts.filter((c) => c > 0 && c < durationSec), durationSec];
  const shots: { inSec: number; outSec: number }[] = [];
  for (let i = 0; i < edges.length - 1; i++) shots.push({ inSec: edges[i], outSec: edges[i + 1] });
  if (shots.length > 1 && shots[shots.length - 1].outSec - shots[shots.length - 1].inSec < minShotSec) {
    const tail = shots.pop()!;
    shots[shots.length - 1].outSec = tail.outSec;
  }
  return shots;
}

// ── browser half ──────────────────────────────────────────────────────────

const W = 48;
const H = 27;
const BINS = 16;

function seekTo(v: HTMLVideoElement, t: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error("the video could not be read")); };
    const timer = setTimeout(done, 3000);   // a seek that never reports still moves on
    const cleanup = () => {
      clearTimeout(timer);
      v.removeEventListener("seeked", done);
      v.removeEventListener("error", fail);
    };
    v.addEventListener("seeked", done, { once: true });
    v.addEventListener("error", fail, { once: true });
    v.currentTime = t;
  });
}

function grab(ctx: CanvasRenderingContext2D, v: HTMLVideoElement): { px: Float32Array; hist: Float32Array } {
  ctx.drawImage(v, 0, 0, W, H);
  const d = ctx.getImageData(0, 0, W, H).data;
  const px = new Float32Array(W * H);
  const hist = new Float32Array(BINS);
  for (let i = 0, j = 0; i < d.length; i += 4, j++) {
    const y = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
    px[j] = y;
    hist[Math.min(BINS - 1, Math.floor(y * BINS))] += 1 / (W * H);
  }
  return { px, hist };
}

function change(a: { px: Float32Array; hist: Float32Array }, b: { px: Float32Array; hist: Float32Array }) {
  let pd = 0;
  for (let i = 0; i < a.px.length; i++) pd += Math.abs(a.px[i] - b.px[i]);
  pd /= a.px.length;
  let hd = 0;
  for (let i = 0; i < BINS; i++) hd += Math.abs(a.hist[i] - b.hist[i]);
  hd /= 2;   // 0..1
  // A cut moves both; a pan moves pixels and barely moves the histogram.
  return Math.sqrt(pd * hd) * 2;
}

export interface DetectProgress { phase: "reading" | "sampling" | "refining"; done: number; total: number }

/** Find the cuts in a local video file. Resolves with cut times in seconds and
 *  the duration it measured. Cancels cleanly through `signal`. Browser only. */
export async function detectSceneCuts(file: Blob, opts: CutOptions & {
  onProgress?: (p: DetectProgress) => void;
  signal?: AbortSignal;
  /** frame rate to bisect a cut to; 24 if unknown */
  fps?: number;
} = {}): Promise<{ cuts: number[]; durationSec: number }> {
  const url = URL.createObjectURL(file);
  const v = document.createElement("video");
  v.muted = true; v.preload = "auto"; v.playsInline = true; v.src = url;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const abort = () => { if (opts.signal?.aborted) throw new DOMException("cancelled", "AbortError"); };
  try {
    opts.onProgress?.({ phase: "reading", done: 0, total: 1 });
    await new Promise<void>((resolve, reject) => {
      if (v.readyState >= 1) return resolve();
      v.addEventListener("loadedmetadata", () => resolve(), { once: true });
      v.addEventListener("error", () => reject(new Error("this browser cannot read that video")), { once: true });
    });
    const durationSec = Number.isFinite(v.duration) ? v.duration : 0;
    if (durationSec < 2) return { cuts: [], durationSec };
    // ~4 samples a second, capped at 900 seeks whatever the length.
    const step = Math.max(0.25, durationSec / 900);
    const times: number[] = [];
    for (let t = 0; t < durationSec - 0.05; t += step) times.push(t);
    const scores: FrameScore[] = [];
    let prev: ReturnType<typeof grab> | null = null;
    for (let i = 0; i < times.length; i++) {
      abort();
      await seekTo(v, times[i]);
      const f = grab(ctx, v);
      if (prev) scores.push({ t: times[i], d: change(prev, f) });
      prev = f;
      if (i % 8 === 0) opts.onProgress?.({ phase: "sampling", done: i, total: times.length });
    }
    const rough = cutsFromScores(scores, opts);
    // Bisect each to the frame: the cut is somewhere in (t - step, t].
    const frame = 1 / (opts.fps ?? 24);
    const exact: number[] = [];
    for (let k = 0; k < rough.length; k++) {
      abort();
      opts.onProgress?.({ phase: "refining", done: k, total: rough.length });
      let lo = Math.max(0, rough[k] - step);
      let hi = rough[k];
      await seekTo(v, lo);
      const before = grab(ctx, v);
      while (hi - lo > frame) {
        const mid = (lo + hi) / 2;
        await seekTo(v, mid);
        const m = grab(ctx, v);
        // Far from the last frame of the old shot = already the new shot.
        if (change(before, m) > 0.5 * (opts.abs ?? 0.22)) hi = mid; else lo = mid;
      }
      exact.push(Math.round(hi / frame) * frame);
    }
    return { cuts: exact, durationSec };
  } finally {
    v.removeAttribute("src"); v.load();
    URL.revokeObjectURL(url);
  }
}
