// Several outputs from ONE composer request (COSTU-23), as pure state.
//
// WHAT THIS IS: N ordinary jobs, one per output, each at its own seed, sent
// NOW and tagged with a shared batch id so they can be followed, compared and
// retried as a group. Every job is exactly the row a single Generate writes —
// nothing downstream had to learn a new shape.
//
// WHAT THIS IS NOT: a provider "Batch API" (a discounted, delayed-by-hours
// submission some vendors offer). Nothing in this studio submits one, so the
// panel says so rather than letting "batch" mean two things. See
// DELAYED_BATCH_NOTE.
//
// Cloud batches persist immutable recipes, quote the whole request and reserve
// it in one wallet transaction. Local batches keep their two-job dispatcher.
//
// EVERY SEND CARRIES A JOB ID CHOSEN HERE, before the insert. That is what
// makes the uncertain cases safe: a send whose response was lost, a tab that
// closed mid-insert, a job row this account can no longer read. Re-sending
// with the SAME id either writes the row or is refused as a duplicate (23505
// on both planes), so a retry can never produce a second render of one output.
//
// Dependency-free, so `node --test` can reach it.

/** Hard ceiling on outputs per request. A bound against a slip of the finger
 *  queueing a GPU-hour, not a judgement about how many takes anyone needs. */
export const MAX_OUTPUTS = 8;

/** How many of a batch's jobs may be in the queue (sending, queued or
 *  running) at once. The rest wait HERE, unsent, which is what makes "cancel
 *  what has not gone yet" free — a row never written costs nothing. */
export const MAX_IN_FLIGHT = 2;

/** Refreshes in a row in which a queued/running job's row did not come back
 *  before the item is called lost. More than one because a local project's
 *  store can lag a write by a save cycle. */
export const MISS_LIMIT = 3;

export const DELAYED_BATCH_NOTE =
  "Runs now as separate renders. Delayed provider batch processing "
  + "(discounted, results in hours) is not available in this build.";

export type ItemState =
  /** Not sent yet: no job row exists. Cancelling it just drops it. */
  | "unsent"
  /** Insert in flight (or its outcome unknown after a reload). The job id is
   *  already chosen — `pendingJobId` — so the outcome can be looked up. */
  | "sending"
  | "queued" | "running" | "done" | "error" | "canceled";

export interface BatchItem {
  /** 0-based position in the batch; stable across retries. */
  index: number;
  /** The seed this output renders at. A retry keeps it — the point of a retry
   *  is the output that was asked for, not a different roll. */
  seed: number;
  /** The CURRENT job for this item (a retry replaces it). */
  jobId: string | null;
  /** The id the next (or in-flight) insert will use. Kept after a send whose
   *  outcome is unknown so the retry re-uses it and cannot duplicate. */
  pendingJobId: string | null;
  /** The current failure's outcome is UNKNOWN (a lost response, an unreadable
   *  row): the job may exist. A retry then re-uses the same job id. */
  uncertain: boolean;
  /** Earlier jobs for this item that failed or were canceled. Kept so the
   *  history is traceable; never re-sent. */
  previousJobIds: string[];
  state: ItemState;
  error: string | null;
  outputAssetId: string | null;
  /** Consecutive refreshes in which this item's live job row was missing. */
  missCount: number;
}

export interface Batch {
  id: string;
  count: number;
  createdAt: number;
  /** What was asked for, once, for the whole group — the comparison view reads
   *  it and a retry re-sends it verbatim. */
  prompt: string;
  modelId: string;
  modelName: string;
  items: BatchItem[];
  /** Nothing is sent while paused. A batch RESTORED from storage starts
   *  paused: another tab may own it, and a page load must not spend anything
   *  on its own. Resuming is an explicit act that claims the batch. */
  paused: boolean;
  /** Paid requests survive reloads with their exact IDs, payloads and ceiling. */
  cloud?: CloudBatch;
}

export interface BatchJobRecipe {
  id: string;
  kind: string; lane: string; priority: number;
  project_id?: string; episode_id?: string; model_id?: string;
  payload: Record<string, unknown>;
}
export interface CloudBatch {
  /** Original recipes, indexed by output. Never replace them with stamped jobs. */
  recipes: BatchJobRecipe[];
  request: {
    key: string;
    jobs: BatchJobRecipe[];
    approvedMicro: number | null;
    submitted: boolean;
    stopped: boolean;
  };
}

const CLOUD_RENDER_KINDS = new Set(["image_gen", "clip_gen", "music_gen", "api_generate"]);
export function validCloudBatch(b: Batch): boolean {
  const cloud = b.cloud;
  if (!cloud || !Array.isArray(cloud.recipes) || cloud.recipes.length !== b.items.length) return false;
  const project = cloud.recipes[0]?.project_id;
  const episode = cloud.recipes[0]?.episode_id;
  const validJob = (j: BatchJobRecipe) => {
    const tag = j?.payload?.batch as BatchTag | undefined;
    return typeof j?.id === "string" && !!project && j.project_id === project && j.episode_id === episode
      && CLOUD_RENDER_KINDS.has(j.kind) && ["local", "gpu", "api"].includes(j.lane)
      && typeof j.model_id === "string" && !j.model_id.startsWith("byok:")
      && !!tag && tag.id === b.id && tag.count === b.count
      && Number.isInteger(tag.index) && tag.index >= 0 && tag.index < b.count
      && j.payload.seed === b.items[tag.index]?.seed;
  };
  if (!cloud.recipes.every((j, i) => validJob(j) && (j.payload.batch as BatchTag).index === i)) return false;
  const r = cloud.request;
  return !!r && typeof r.key === "string" && r.key.length > 0 && r.key.length <= 200
    && typeof r.submitted === "boolean" && typeof r.stopped === "boolean"
    && (r.approvedMicro === null || (Number.isSafeInteger(r.approvedMicro) && r.approvedMicro >= 0))
    && Array.isArray(r.jobs) && r.jobs.length > 0 && r.jobs.length <= b.count && r.jobs.every(validJob)
    && new Set(r.jobs.map(j => j.id)).size === r.jobs.length
    && new Set(r.jobs.map(j => (j.payload.batch as BatchTag).index)).size === r.jobs.length;
}

/** What rides on each job's payload so the row names its batch. */
export interface BatchTag { id: string; index: number; count: number }

export function clampCount(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(MAX_OUTPUTS, Math.floor(n)));
}

/** Distinct seeds, deterministic from the first. A pinned seed stays exactly
 *  what was pinned for output 1 — so a one-output batch is byte-for-byte the
 *  single Generate it replaces — and the rest step away from it. The stride is
 *  a large odd prime so neighbouring batches do not share seeds. */
export function batchSeeds(first: number, count: number): number[] {
  const n = clampCount(count);
  const out: number[] = [];
  const seen = new Set<number>();
  let s = Math.abs(Math.floor(first)) % 1_000_000_000;
  for (let i = 0; out.length < n; i++) {
    if (!seen.has(s)) { out.push(s); seen.add(s); }
    s = (s + 104_729) % 1_000_000_000;
  }
  return out;
}

const blankItem = (index: number, seed: number): BatchItem => ({
  index, seed, jobId: null, pendingJobId: null, uncertain: false, previousJobIds: [],
  state: "unsent", error: null, outputAssetId: null, missCount: 0,
});

export function planBatch(opts: {
  id: string; count: number; firstSeed: number; prompt: string;
  modelId: string; modelName: string; now?: number;
}): Batch {
  const seeds = batchSeeds(opts.firstSeed, opts.count);
  return {
    id: opts.id,
    count: seeds.length,
    createdAt: opts.now ?? Date.now(),
    prompt: opts.prompt,
    modelId: opts.modelId,
    modelName: opts.modelName,
    items: seeds.map((seed, index) => blankItem(index, seed)),
    paused: false,
  };
}

export const tagFor = (b: Batch, it: BatchItem): BatchTag =>
  ({ id: b.id, index: it.index, count: b.count });

const inFlight = (s: ItemState) => s === "sending" || s === "queued" || s === "running";
const settled = (s: ItemState) => s === "done" || s === "error" || s === "canceled";

/** Which unsent items may be sent now, oldest first, under the in-flight cap.
 *  None while paused. */
export function nextToSend(b: Batch, cap = MAX_IN_FLIGHT): BatchItem[] {
  if (b.paused || b.cloud) return [];
  const busy = b.items.filter((i) => inFlight(i.state)).length;
  const room = Math.max(0, cap - busy);
  return b.items.filter((i) => i.state === "unsent").slice(0, room);
}

export const setPaused = (b: Batch, paused: boolean): Batch =>
  (b.paused === paused ? b : { ...b, paused });

/** The insert is about to go out with job id `jobId`. Recorded FIRST (and
 *  persisted by the caller) so its outcome can be found later whatever
 *  happens to this page. */
export function markSending(b: Batch, index: number, jobId: string): Batch {
  return mapItem(b, index, (it) => (it.state === "unsent"
    ? { ...it, state: "sending", pendingJobId: jobId, error: null, uncertain: false }
    : it));
}

/** The insert succeeded. An item Stopped while its insert was in flight STAYS
 *  canceled — the job id is recorded so the caller cancels that row on the
 *  server (see `needsServerCancel`); it is never resurrected to `queued`. */
export function markSent(b: Batch, index: number, jobId: string): Batch {
  return mapItem(b, index, (it) => {
    if (it.state === "canceled") return { ...it, jobId, pendingJobId: null };
    if (it.state === "done") return it;
    return { ...it, jobId, pendingJobId: null, state: "queued", error: null, uncertain: false, missCount: 0 };
  });
}

/** The insert failed on this side. The row MAY have been written (a timeout,
 *  a dropped response), so the item keeps its pending id and is marked
 *  uncertain: a retry re-uses the id and cannot create a second row. A Stopped
 *  item stays canceled. */
export function markSendFailed(b: Batch, index: number, error: string): Batch {
  return mapItem(b, index, (it) => (it.state === "canceled"
    ? it
    : { ...it, state: "error", error, uncertain: !!it.pendingJobId }));
}

/** Items canceled locally whose job row exists (or may) and has not been
 *  canceled on the server — the ids to send to request_job_cancel. */
export function needsServerCancel(b: Batch, alreadyCanceled: ReadonlySet<string> = new Set()): string[] {
  return b.items
    .filter((i) => i.state === "canceled" && i.jobId && !alreadyCanceled.has(i.jobId))
    .map((i) => i.jobId as string);
}

/** The subset of a jobs row this module reads. */
export interface JobSnap {
  id: string;
  status: string;
  error_msg?: string | null;
  output_asset_id?: string | null;
}

/** Fold the latest job rows in. `asked` is the ids the rows were fetched for:
 *  a live item whose row did not come back is counted missing, and after
 *  MISS_LIMIT refreshes it is marked lost instead of spinning forever. A row
 *  for a job that is no longer the item's current one (a retry replaced it)
 *  is ignored, so a late echo cannot overwrite the retry. */
export function applyJobs(b: Batch, jobs: JobSnap[], asked?: string[]): Batch {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const askedSet = asked ? new Set(asked) : null;
  let changed = false;
  const items = b.items.map((it) => {
    if (!it.jobId) return it;
    const j = byId.get(it.jobId);
    if (!j) {
      if (!askedSet?.has(it.jobId) || (it.state !== "queued" && it.state !== "running")) return it;
      changed = true;
      const missCount = it.missCount + 1;
      return missCount < MISS_LIMIT ? { ...it, missCount } : {
        ...it, missCount, state: "error" as const, uncertain: true, pendingJobId: it.jobId,
        error: "job not found — deleted, or not readable from this account",
      };
    }
    const state = toState(j.status);
    if (!state) return it;
    // Stopped locally: the row's own status is the server catching up (or the
    // cancel not landing yet) — it does not un-cancel the item.
    if (it.state === "canceled" && state !== "done" && !b.cloud) return it;
    const next: BatchItem = {
      ...it, state, missCount: 0,
      error: state === "error" ? (j.error_msg ?? "failed") : null,
      uncertain: false,
      outputAssetId: j.output_asset_id ?? it.outputAssetId,
    };
    if (next.state !== it.state || next.error !== it.error || next.missCount !== it.missCount
      || next.outputAssetId !== it.outputAssetId) { changed = true; return next; }
    return it;
  });
  return changed ? { ...b, items } : b;
}

function toState(status: string): ItemState | null {
  switch (status) {
    case "queued": case "running": case "done": case "error": case "canceled":
      return status;
    default: return null;
  }
}

/** Items whose send outcome is unknown after a reload (`sending`) — the ids to
 *  look up before anything is sent again. */
export const unresolvedSends = (b: Batch): { index: number; jobId: string }[] =>
  b.items.filter((i) => i.state === "sending" && i.pendingJobId)
    .map((i) => ({ index: i.index, jobId: i.pendingJobId as string }));

/** Settle a `sending` item whose outcome was looked up: the row exists ->
 *  sent; it does not -> back to unsent, KEEPING the id so the resend is the
 *  same row if the first insert was merely slow. */
export function resolveSend(b: Batch, index: number, exists: boolean): Batch {
  return mapItem(b, index, (it) => {
    if (it.state !== "sending" || !it.pendingJobId) return it;
    return exists
      ? { ...it, jobId: it.pendingJobId, pendingJobId: null, state: "queued" }
      : { ...it, state: "unsent" };
  });
}

/** Stop the batch's remainder. Unsent items are dropped here; items mid-send
 *  are canceled here and their row is canceled on the server when the insert
 *  resolves; queued jobs are returned for the server cancel. RUNNING renders
 *  are left alone and reported (`running`): they are already on the engine,
 *  and finished outputs are never touched. */
export function cancelRemaining(b: Batch): { batch: Batch; cancelJobIds: string[]; running: number } {
  const cancelJobIds: string[] = [];
  let running = 0;
  const items = b.items.map((it) => {
    if (it.state === "unsent" || it.state === "sending") {
      return { ...it, state: "canceled" as const, error: null };
    }
    if (it.state === "queued" && it.jobId) {
      cancelJobIds.push(it.jobId);
      return { ...it, state: "canceled" as const, error: null };
    }
    if (it.state === "running") running++;
    return it;
  });
  return { batch: { ...b, items }, cancelJobIds, running };
}

/** Items a retry re-sends: failed or canceled ones ONLY, at their own seed.
 *  A done item is never re-sent — duplicating a successful output is the one
 *  thing a retry must not do. */
export function retryable(b: Batch): BatchItem[] {
  return b.items.filter((i) => i.state === "error" || i.state === "canceled");
}

/** Put the retryable items back to `unsent`, keeping their seed. A failure
 *  whose outcome is unknown keeps its pending job id, so the resend is the
 *  same row; a known failure moves its job into history and gets a new id. */
export function prepareRetry(b: Batch): Batch {
  const again = new Set(retryable(b).map((i) => i.index));
  if (!again.size) return b;
  return {
    ...b,
    items: b.items.map((it) => {
      if (!again.has(it.index)) return it;
      const history = it.jobId && !it.uncertain ? [...it.previousJobIds, it.jobId] : it.previousJobIds;
      return {
        ...it, state: "unsent", error: null, missCount: 0,
        previousJobIds: history,
        pendingJobId: it.uncertain ? (it.pendingJobId ?? it.jobId) : null,
        jobId: it.uncertain ? it.jobId : null,
        uncertain: false,
      };
    }),
  };
}

export interface BatchSummary {
  total: number;
  done: number; failed: number; canceled: number;
  running: number; queued: number; sending: number; unsent: number;
  /** Nothing left that will change on its own. */
  finished: boolean;
  /** Finished with some but not all outputs. */
  partial: boolean;
}

export function summarize(b: Batch): BatchSummary {
  const c = (s: ItemState) => b.items.filter((i) => i.state === s).length;
  const done = c("done"), failed = c("error"), canceled = c("canceled");
  const running = c("running"), queued = c("queued"), sending = c("sending"), unsent = c("unsent");
  const finished = b.items.every((i) => settled(i.state));
  return {
    total: b.items.length, done, failed, canceled, running, queued, sending, unsent,
    finished, partial: finished && done > 0 && done < b.items.length,
  };
}

export function summaryLine(s: BatchSummary): string {
  const parts = [`${s.done} of ${s.total} done`];
  if (s.running) parts.push(`${s.running} rendering`);
  if (s.queued + s.sending) parts.push(`${s.queued + s.sending} queued`);
  if (s.unsent) parts.push(`${s.unsent} waiting to send`);
  if (s.failed) parts.push(`${s.failed} failed`);
  if (s.canceled) parts.push(`${s.canceled} canceled`);
  return parts.join(" · ");
}

function mapItem(b: Batch, index: number, f: (it: BatchItem) => BatchItem): Batch {
  let changed = false;
  const items = b.items.map((it) => {
    if (it.index !== index) return it;
    const n = f(it);
    if (n !== it) changed = true;
    return n;
  });
  return changed ? { ...b, items } : b;
}

// ── Where a send comes from, so a batch survives a reload ────────────────────
//
// The composer's own send closure is gone after a reload, and the settings on
// screen may have changed since — so a send AFTER a reload (an unsent item, or
// a retry) CLONES A JOB THIS BATCH ALREADY WROTE, changing only the seed, the
// tag and the job id. The recipe is then exactly the one the batch was asked
// for, which is the provenance a retry is supposed to keep.

/** The job a retry of this item copies: its own last attempt, if it had one. */
export function retrySource(it: BatchItem): string | null {
  return it.previousJobIds[it.previousJobIds.length - 1] ?? null;
}

/** Any job the batch has written — the template for an item never sent. */
export function templateJobId(b: Batch): string | null {
  for (const it of b.items) {
    if (it.jobId && !it.uncertain) return it.jobId;
    const prev = retrySource(it);
    if (prev) return prev;
  }
  return null;
}

// ── Persistence ──────────────────────────────────────────────────────────────

export const BATCH_STORE_PREFIX = "qamba.batch.";

/** Per ACCOUNT and per project: another account signing in on this browser
 *  must not restore (and clone from) somebody else's batch, and each project
 *  has its own. A composer with no project gets its own slot per account. */
export const storeKey = (account: string | null | undefined, project: string | null | undefined) =>
  `${BATCH_STORE_PREFIX}${account || "anon"}.${project || "noproject"}`;

const STATES: ItemState[] = ["unsent", "sending", "queued", "running", "done", "error", "canceled"];

export function serializeBatch(b: Batch): string {
  return JSON.stringify({ v: b.cloud ? 3 : 2, batch: b });
}

/** Reads back what `serializeBatch` wrote, or null. Validates the shape
 *  field by field — this is localStorage, and a malformed item that reaches
 *  the dispatcher could send a job. A restored batch comes back PAUSED. */
export function parseBatch(raw: string | null): Batch | null {
  if (!raw) return null;
  let o: unknown;
  try { o = JSON.parse(raw); } catch { return null; }
  const b = (o as { v?: number; batch?: Batch })?.batch;
  const version = (o as { v?: number })?.v;
  if (![2,3].includes(version ?? 0) || !b || typeof b.id !== "string") return null;
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > MAX_OUTPUTS) return null;
  const str = (v: unknown) => v === null || typeof v === "string";
  for (const it of b.items) {
    if (typeof it.index !== "number" || typeof it.seed !== "number") return null;
    if (!STATES.includes(it.state)) return null;
    if (!str(it.jobId) || !str(it.pendingJobId)) return null;
    if (!Array.isArray(it.previousJobIds)) return null;
    if (typeof it.missCount !== "number" || typeof it.uncertain !== "boolean") return null;
  }
  if (version === 3 && (!b.cloud || !validCloudBatch(b))) return null;
  if (version === 2 && b.cloud) return null;
  return { ...b, count: b.items.length, paused: true };
}

/** Is there anything a resume would do? */
export const hasPendingWork = (b: Batch): boolean =>
  b.items.some((i) => i.state === "unsent" || i.state === "sending")
  || (!!b.cloud && !b.cloud.request.submitted && b.cloud.request.approvedMicro !== null);

// ── Grouping finished outputs for comparison ─────────────────────────────────
//
// The durable record of a group is `meta.batch` on each OUTPUT ASSET (written
// by the local runner), not the batch in localStorage — that one is per
// machine and is replaced by the next batch. So comparison reads assets.

/** The subset of an assets row grouping reads. */
export interface OutputAsset {
  id: string;
  kind: string;
  b2_key: string;
  created_at?: string;
  meta?: Record<string, unknown> | null;
}

export interface OutputContext {
  batchId: string | null;
  index: number | null;
  count: number | null;
  seed: number | null;
  prompt: string;
  /** The checkpoint — or, for an imported graph, the workflow — that ran. */
  model: string;
  provider: string;
  endpoint: string;
}

/** What made this output, read off its own meta. Missing fields read as
 *  unknown rather than inherited from the group: two outputs of one batch
 *  that disagree on the prompt is a fact worth seeing, not smoothing over. */
export function outputContext(a: OutputAsset): OutputContext {
  const m = (a.meta ?? {}) as Record<string, unknown>;
  const b = (m.batch ?? null) as Partial<BatchTag> | null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    batchId: b && typeof b.id === "string" ? b.id : null,
    index: num(b?.index),
    count: num(b?.count),
    seed: num(m.seed),
    prompt: typeof m.prompt === "string" ? m.prompt : "",
    model: typeof m.model_id === "string" ? m.model_id
      : typeof m.api_model === "string" ? m.api_model
      : typeof m.workflow === "string" ? m.workflow
      : typeof m.variant === "string" && typeof m.family === "string" ? `${m.family}/${m.variant}`
      : typeof m.model === "string" ? m.model : "",
    provider: typeof m.provider === "string" ? m.provider : "",
    endpoint: typeof m.api_model === "string" ? m.api_model : "",
  };
}

export interface OutputGroup {
  batchId: string;
  /** Outputs in batch order (index), not arrival order — output 3 finishing
   *  first must not become "#1" in a comparison. */
  outputs: OutputAsset[];
  /** The declared size of the batch; outputs.length may be smaller. */
  count: number;
}

/** Group assets that carry a batch tag. Untagged assets are left out. */
export function groupByBatch(assets: OutputAsset[]): OutputGroup[] {
  const by = new Map<string, OutputAsset[]>();
  for (const a of assets) {
    const c = outputContext(a);
    if (!c.batchId) continue;
    (by.get(c.batchId) ?? by.set(c.batchId, []).get(c.batchId)!).push(a);
  }
  const groups: OutputGroup[] = [];
  for (const [batchId, outs] of by) {
    const seen = new Set<number>();
    const sorted = outs
      .slice()
      .sort((x, y) => (outputContext(x).index ?? 1e9) - (outputContext(y).index ?? 1e9))
      // A position rendered twice (a retry that also succeeded late) shows once.
      .filter((a) => {
        const i = outputContext(a).index;
        if (i == null) return true;
        if (seen.has(i)) return false;
        seen.add(i); return true;
      });
    const count = Math.max(sorted.length, ...sorted.map((a) => outputContext(a).count ?? 0));
    groups.push({ batchId, outputs: sorted, count });
  }
  return groups;
}

// ── Picking outputs to compare ───────────────────────────────────────────────

export const selectionKey = (batchId: string) => `qamba.batchsel.${batchId}`;

/** A stored selection, kept only where it still names an output of the group
 *  — an id that is no longer there (deleted, or never finished) is dropped
 *  rather than leaving a "2 selected" that shows one. */
export function parseSelection(raw: string | null, outputIds: string[]): string[] {
  if (!raw) return [];
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(v)) return [];
  const have = new Set(outputIds);
  return [...new Set(v.filter((x): x is string => typeof x === "string" && have.has(x)))];
}

export function toggleSelection(sel: string[], id: string): string[] {
  return sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id];
}
