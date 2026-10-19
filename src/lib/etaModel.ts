// How long a render will take, learned from the renders that already ran.
//
// PURE — no Supabase, no DOM — so `node --test` can pin it. `eta.ts` loads the
// rows (the pod's `job_timings`, or this machine's own store on the desktop)
// and hands them here.
//
// WHY THIS IS NOT THE OLD ESTIMATOR WITH NEW DATA. The old one normalised by
// (megapixels x frames x steps) and returned null unless a row carried all
// three — and no master pass ever did (0 of 1,057 on 2026-09-25), so every
// ETA in the app was a constant: "~45m" for a three-block episode and for a
// thirty-block one. The worker now records what a render WAS (timing_facts),
// and a backfill derives it for the past from each take's asset. Three things
// the history then showed decided the shape here, measured read-only:
//
//   - WORK IS MEGAPIXELS x FRAMES, LINEAR. Fitting log(wall) against log(frames)
//     and log(MP) over ~1,050 master passes gave a frame exponent of 0.88-1.28
//     by model (pooled ~1.0) and an MP exponent the narrow 0.4-0.94 MP range
//     cannot pin down (0.54-1.1). An exponent borrowed from another engine's
//     attention stack would be precision this data cannot support.
//   - A MODEL IS NOT A STEP COUNT. Turbo samples 6 steps and PDD 8, yet turbo
//     measured ~1.9 s per MP-frame against PDD's ~1.0 and plain H3's ~2.5 (20
//     steps): the adapter bypass and the sampler differ, so scaling one model's
//     rate by a step ratio is wrong by 2x. Rates are learned PER MODEL; steps
//     only scale when a model has no history of its own.
//   - THE SPREAD IS WIDE (r^2 0.36-0.39 for plain H3 and PDD; 0.90 for turbo):
//     reference count, refine passes and dialogue synthesis at render time all
//     move a block's wall time. So every estimate carries a range and a
//     confidence, and "calibrating" says out loud when there is no history —
//     an over-confident number is worse than none.

export interface TimingRow {
  kind: string | null;
  model_id: string | null;
  mode?: string | null;
  width: number | null;
  height: number | null;
  frames: number | null;
  steps?: number | null;
  /** Sum of MP x frames over every graph the job ran (live capture). */
  mp_frames?: number | null;
  cold_load?: boolean | null;
  wall_seconds: number;
  load_seconds?: number | null;
  active_seconds?: number | null;
  facts_source?: string | null;
}

export interface EtaQuery {
  /** The job kind that will run: `master_pass` for an episode block,
   *  `clip_gen` for a free-standing clip. */
  kind: string;
  modelId: string;
  mode?: string | null;
  width: number;
  height: number;
  /** RENDER frames (on the model's grid, warmup included), not content. */
  frames: number;
  steps?: number | null;
  /** The first render after a model switch pays the load. */
  coldLoad?: boolean;
  /** The desktop's own history has no studio prior: a laptop is not a pod. */
  plane?: "pod" | "desktop";
}

export type EtaConfidence = "calibrating" | "low" | "medium" | "high";

export interface EtaEstimate {
  /** Best estimate, or null when nothing honest can be said. */
  seconds: number | null;
  low: number | null;
  high: number | null;
  confidence: EtaConfidence;
  /** One line for a tooltip: where the number came from. */
  basis: string;
  samples: number;
}

/** Measured on the studio's own pod (2026-09-25, read-only, ~1,050 master
 *  passes joined to their takes' assets): median wall seconds per
 *  megapixel-frame of RENDER frames, warm and cold mixed as they occur. Used
 *  only while a model has no history of its own, and labelled "calibrating". */
export const PRIOR_RATES: ReadonlyArray<readonly [RegExp, number]> = [
  [/pdd/, 1.0],
  [/lightx2v/, 1.2],
  [/turbo/, 1.94],
  // LTX 2.5 measured 0.13 of a full H3 pass on one matched shot (CLAUDE.md).
  [/^ltx/, 0.33],
  [/^h3/, 2.49],
];
const GENERIC_RATE = 2.0;
/** The recipe steps a prior was measured at, for scaling an unknown model. */
const PRIOR_STEPS = 20;
/** A model switch on the pod reloads from page cache: plain H3 and turbo both
 *  measured ~+130 s cold over warm. EBS-cold (first boot) is minutes more and
 *  is not modelled — it happens once per boot, not per episode. */
export const COLD_PRIOR_S = 120;

const HIGH_N = 20;
const MEDIUM_N = 8;
const MIN_N = 3;

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** A row's work in megapixel-frames, or null when it carries no size. */
export function rowWork(r: TimingRow): number | null {
  if (r.mp_frames != null && r.mp_frames > 0) return r.mp_frames;
  if (!r.width || !r.height || !r.frames) return null;
  const w = (r.width * r.height / 1e6) * r.frames;
  return w > 0 ? w : null;
}

export function queryWork(q: Pick<EtaQuery, "width" | "height" | "frames">): number {
  return Math.max(1e-6, (q.width * q.height / 1e6) * Math.max(1, q.frames));
}

export function priorRate(modelId: string): number {
  for (const [re, r] of PRIOR_RATES) if (re.test(modelId)) return r;
  return GENERIC_RATE;
}

function confidenceOf(n: number): EtaConfidence {
  return n >= HIGH_N ? "high" : n >= MEDIUM_N ? "medium" : n >= MIN_N ? "low" : "calibrating";
}

interface Fit { rate: number; lowRate: number; highRate: number; cold: number; n: number }

/** Rate (s per MP-frame) from a pool, warm rows preferred: a cold row's load
 *  is added back explicitly for the renders that will pay it, so counting it
 *  inside every rate as well would bill every block for the first one's load. */
function fit(pool: TimingRow[]): Fit | null {
  const usable = pool
    .map((r) => ({ r, w: rowWork(r) }))
    .filter((x): x is { r: TimingRow; w: number } => x.w != null && x.r.wall_seconds > 0);
  if (usable.length < MIN_N) return null;
  const warm = usable.filter((x) => !x.r.cold_load);
  const base = warm.length >= MIN_N ? warm : usable;
  const rates = base.map((x) => x.r.wall_seconds / x.w).sort((a, b) => a - b);
  // The cold premium: measured load difference where the live capture has it,
  // the prior otherwise. Never negative — a cold row that happened to be fast
  // is not evidence that loading saves time.
  const coldLoads = usable.filter((x) => x.r.cold_load && x.r.load_seconds != null)
    .map((x) => x.r.load_seconds as number).sort((a, b) => a - b);
  const warmLoads = warm.filter((x) => x.r.load_seconds != null)
    .map((x) => x.r.load_seconds as number).sort((a, b) => a - b);
  const cold = coldLoads.length >= MIN_N && warmLoads.length >= MIN_N
    ? Math.max(0, quantile(coldLoads, 0.5) - quantile(warmLoads, 0.5))
    : COLD_PRIOR_S;
  return {
    rate: quantile(rates, 0.5), lowRate: quantile(rates, 0.25), highRate: quantile(rates, 0.75),
    cold, n: base.length,
  };
}

const VIDEO_KINDS = new Set(["master_pass", "clip_gen", "video_edit", "patch_flf", "video"]);

/** Seconds for ONE render. Pools, most specific first: this kind + model +
 *  mode, this kind + model, any video kind + model, then the studio prior. */
export function estimateRender(rows: TimingRow[], q: EtaQuery): EtaEstimate {
  const work = queryWork(q);
  const same = rows.filter((r) => r.model_id === q.modelId);
  const pools: Array<[TimingRow[], string]> = [];
  if (q.mode) {
    pools.push([same.filter((r) => r.kind === q.kind && r.mode === q.mode),
                `${q.mode} renders of this model`]);
  }
  pools.push([same.filter((r) => r.kind === q.kind), "renders of this model"]);
  if (VIDEO_KINDS.has(q.kind)) {
    pools.push([same.filter((r) => VIDEO_KINDS.has(r.kind ?? "")), "renders of this model"]);
  }
  for (const [pool, label] of pools) {
    const f = fit(pool);
    if (!f) continue;
    const cold = q.coldLoad ? f.cold : 0;
    const where = q.plane === "desktop" ? " on this machine" : "";
    return {
      seconds: Math.round(f.rate * work + cold),
      low: Math.round(f.lowRate * work + cold),
      high: Math.round(f.highRate * work + cold),
      confidence: confidenceOf(f.n),
      basis: `learned from ${f.n} ${label}${where}`,
      samples: f.n,
    };
  }
  if (q.plane === "desktop") {
    // A pod's pace says nothing about a laptop's — 10-50x apart — so there is
    // no number to give until this machine has rendered this model once.
    return { seconds: null, low: null, high: null, confidence: "calibrating",
             basis: "no renders of this model on this machine yet", samples: 0 };
  }
  // The studio prior. An unknown model is scaled by its steps against the
  // prior's recipe — the one place a step ratio is better than nothing.
  let rate = priorRate(q.modelId);
  const known = PRIOR_RATES.some(([re]) => re.test(q.modelId));
  if (!known && q.steps) rate *= q.steps / PRIOR_STEPS;
  const cold = q.coldLoad ? COLD_PRIOR_S : 0;
  return {
    seconds: Math.round(rate * work + cold),
    low: Math.round(rate * 0.8 * work + cold),
    high: Math.round(rate * 1.6 * work + cold),
    confidence: "calibrating",
    basis: known
      ? "calibrating — the studio's measured pace for this model family, until it has renders of its own"
      : "calibrating — a generic pace, until this model has renders of its own",
    samples: 0,
  };
}

/** A set of renders (an episode's blocks). The first pays the cold load; the
 *  sum's confidence is the weakest item's, and it is null if any item is. */
export function estimateBatch(rows: TimingRow[], qs: EtaQuery[]): EtaEstimate {
  let seconds = 0, low = 0, high = 0, samples = Infinity;
  let conf: EtaConfidence = "high";
  const rank: EtaConfidence[] = ["calibrating", "low", "medium", "high"];
  let basis = "";
  for (let i = 0; i < qs.length; i++) {
    const e = estimateRender(rows, { ...qs[i], coldLoad: i === 0 && qs[i].coldLoad !== false });
    if (e.seconds == null) {
      return { seconds: null, low: null, high: null, confidence: "calibrating",
               basis: e.basis, samples: 0 };
    }
    seconds += e.seconds; low += e.low ?? e.seconds; high += e.high ?? e.seconds;
    if (rank.indexOf(e.confidence) < rank.indexOf(conf)) { conf = e.confidence; basis = e.basis; }
    if (!basis) basis = e.basis;
    samples = Math.min(samples, e.samples);
  }
  if (!qs.length) {
    return { seconds: 0, low: 0, high: 0, confidence: "calibrating", basis: "nothing to render", samples: 0 };
  }
  return { seconds, low, high, confidence: conf, basis, samples: Number.isFinite(samples) ? samples : 0 };
}

export function fmtEta(seconds: number | null): string {
  if (seconds == null) return "—";
  if (seconds < 90) return `~${Math.max(1, Math.round(seconds))}s`;
  const m = Math.round(seconds / 60);
  if (m < 90) return `~${m}m`;
  return `~${(m / 60).toFixed(1)}h`;
}

/** "~42m" or "~42m · calibrating" — the confidence rides along only when it
 *  is weak enough to change how the number should be read. */
export function fmtEstimate(e: EtaEstimate): string {
  if (e.seconds == null) return e.confidence === "calibrating" ? "calibrating" : "—";
  const n = fmtEta(e.seconds);
  return e.confidence === "high" || e.confidence === "medium" ? n : `${n} · ${e.confidence}`;
}

/** Remaining seconds as the queue shows them: "~40s", "~6m". Never "~0m". */
export function fmtRemaining(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds)) return null;
  return fmtEta(Math.max(1, seconds));
}

/** Wall-clock completion, "around 14:32". Never a time in the past: an
 *  estimate that has run over is reported as imminent, not as late. */
export function finishClock(seconds: number, now: Date = new Date()): string {
  const at = new Date(now.getTime() + Math.max(60, seconds) * 1000);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  // An overnight render names its day, or "02:42" reads as two hours away.
  return at.toDateString() === now.toDateString()
    ? time : `${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
}
