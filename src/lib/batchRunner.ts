// The batch CONTROLLER: everything useBatchGen does that is not React.
//
// Pulled out of the hook so it can be tested as BEHAVIOUR against fake
// dependencies — the same seam a /ui harness fixture drives.
//
// FOUR RULES, each a failure found in review:
//  1. ONE OWNER. Only the tab holding the batch's lock sends anything or
//     writes it to storage. A batch restored from storage starts PAUSED; the
//     user resumes it, which claims the lock (refused if another tab has it).
//     Two tabs restoring one stored batch otherwise both send its unsent
//     outputs — two renders of each.
//  2. THE JOB ID IS CHOSEN BEFORE THE INSERT and persisted with the item, so an
//     insert whose response was lost, or a tab that closed mid-insert, is
//     settled by LOOKING THE ID UP, and a re-send uses the same id (the
//     database refuses a second row: 23505).
//  3. STOP IS FINAL. An output Stopped while its insert was in flight stays
//     canceled when the insert lands, and that row is canceled on the server.
//     Renders already running are reported, not silently left to "finish".
//  4. A COPY IS ONLY EVER OF THIS BATCH'S OWN LOCAL RENDER. Checked on the row
//     itself (kind, lane, no hosted model key, no BYOK model, tagged with this
//     batch) — lane alone is not enough: BYOK and studio-hosted renders also
//     run on the local lane, and they cost money.
//
// Dependency-free apart from batchGen, so `node --test` reaches it.
import {
  type Batch, type BatchItem, type BatchTag, type JobSnap, applyJobs, cancelRemaining,
  hasPendingWork, markSendFailed, markSending, markSent, needsServerCancel, nextToSend,
  parseBatch, planBatch, prepareRetry, resolveSend, retrySource, serializeBatch, setPaused,
  storeKey, tagFor, templateJobId, unresolvedSends, validCloudBatch, retryable,
} from "./batchGen.ts";

export type BatchSend = (seed: number, tag: BatchTag, jobId: string) => Promise<{ id: string }>;

/** The row a copy is made from. Only what a clone reads. */
export interface JobTemplate {
  kind: string;
  lane: string;
  priority: number;
  project_id: string | null;
  episode_id: string | null;
  model_id: string | null;
  payload: Record<string, unknown>;
}

export interface NewJob {
  id: string;
  kind: string; lane: string; priority: number;
  project_id?: string; episode_id?: string; model_id?: string;
  payload: Record<string, unknown>;
}

export interface KeyValueStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** Exclusive ownership of one name across tabs. Resolves to a release
 *  function, null when another tab holds it, or "unsupported" when this
 *  browser has no cross-tab lock at all — in which case a batch is REFUSED:
 *  without exclusion two tabs could send the same outputs, and the promise
 *  here is that a batch never renders one output twice. */
export type Release = () => void;
export type ClaimLock = (name: string) => Promise<Release | null | "unsupported">;

export const UNSUPPORTED_NOTICE =
  "This browser can't keep two tabs from sending the same batch, so several outputs "
  + "at once are off here. One output per Generate still works.";

export interface RunnerDeps {
  loadJobs(ids: string[]): Promise<JobSnap[]>;
  loadTemplate(jobId: string): Promise<JobTemplate | null>;
  enqueue(job: NewJob): Promise<{ id: string }>;
  cancelJob(id: string): Promise<unknown>;
  store: KeyValueStore;
  claim: ClaimLock;
  /** A new batch id. */
  newId(): string;
  /** A new job id (a uuid on the real planes). */
  newJobId(): string;
  /** Quotes/reserves all jobs together. Persist through `beforeSubmit` FIRST. */
  enqueueBatch?(jobs: NewJob[], key: string, approvedMicro: number | null,
    beforeSubmit: (ceiling: number) => void): Promise<{job_ids: string[]}>;
}

export interface RunnerState {
  batch: Batch | null;
  /** This tab owns the batch (holds its lock). */
  owner: boolean;
  /** Something the user should read: a refusal, what Stop left running. */
  notice: string | null;
}

/** The job kinds the composer's LOCAL branch writes. */
const LOCAL_RENDER_KINDS = new Set(["image_gen", "clip_gen", "music_gen"]);

/** Why `src` may not be copied for `batchId`, or null. */
export function cloneRefusal(src: JobTemplate | null, batchId: string): string | null {
  if (!src) return "the job to copy is gone";
  const p = src.payload ?? {};
  const tag = p.batch as Partial<BatchTag> | undefined;
  if (src.lane !== "local" || !LOCAL_RENDER_KINDS.has(src.kind)) return "only local renders can be batched";
  // The studio-hosted path writes `model_key`; BYOK writes `byok_model` and
  // its own kind. The local path writes neither.
  if ("model_key" in p || "byok_model" in p || String(src.model_id ?? "").startsWith("byok:")) {
    return "only local renders can be batched";
  }
  if (!tag || tag.id !== batchId) return "the job to copy is not part of this batch";
  return null;
}

/** Build the copy of `src` for one output: same recipe, new seed, tag and id. */
export function cloneFor(src: JobTemplate, seed: number, tag: BatchTag, jobId: string): NewJob {
  const why = cloneRefusal(src, tag.id);
  if (why) throw new Error(why);
  const base = String(src.payload?.label ?? src.kind).replace(/ · #\d+\/\d+$/, "");
  return {
    id: jobId,
    kind: src.kind, lane: src.lane, priority: src.priority,
    project_id: src.project_id ?? undefined, episode_id: src.episode_id ?? undefined,
    model_id: src.model_id ?? undefined,
    payload: { ...src.payload, seed, batch: tag, label: `${base} · #${tag.index + 1}/${tag.count}` },
  };
}

/** A duplicate-key refusal: the row with this id already exists, i.e. an
 *  earlier attempt DID land. That is success, not failure. */
export function isDuplicate(e: unknown): boolean {
  const x = e as { code?: string; message?: string } | null;
  return x?.code === "23505" || /duplicate key/i.test(String(x?.message ?? e ?? ""));
}

const lockName = (key: string) => `qamba-batch:${key}`;

export class BatchRunner {
  private deps: RunnerDeps;
  private key: string;
  private batch: Batch | null;
  private release: Release | null = null;
  private notice: string | null = null;
  private send: { batchId: string; fn: BatchSend } | null = null;
  private sending = new Set<number>();
  private serverCanceled = new Set<string>();
  private disposed = false;
  private listeners = new Set<(s: RunnerState) => void>();
  private pending = new Set<Promise<unknown>>();

  constructor(deps: RunnerDeps, account: string | null | undefined, project: string | null | undefined) {
    this.deps = deps;
    this.key = storeKey(account, project);
    this.batch = this.readStored();
  }

  get state(): RunnerState {
    return { batch: this.batch, owner: !!this.release, notice: this.notice };
  }

  subscribe(fn: (s: RunnerState) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Start a new batch. Claims ownership first; refuses (and sends nothing)
   *  when another tab is running a batch for the same account and project. */
  async start(opts: {
    count: number; firstSeed: number; prompt: string; modelId: string; modelName: string;
    send: BatchSend;
  }): Promise<Batch | null> {
    // Replacing a batch that still has outputs to send would strand an insert
    // in flight (its id could no longer be recorded) and silently drop the
    // unsent ones. Finish, Stop or dismiss it first.
    const cur = this.batch;
    if (cur && (hasPendingWork(cur) || this.sending.size)) {
      this.notice = "The last batch still has outputs to send — stop it or let it finish first.";
      this.emit();
      return null;
    }
    if (!(await this.own())) return null;
    const b = planBatch({ ...opts, id: this.deps.newId() });
    this.send = { batchId: b.id, fn: opts.send };
    this.sending = new Set();
    this.notice = null;
    this.set(b);
    this.dispatch();
    return b;
  }

  /** A cloud request persists every immutable recipe before showing its total
   * quote, then reserves/queues all outputs atomically. Local dispatch never
   * sees these items. Uncertain responses retain the original key and ceiling. */
  async startCloud(opts: {
    count: number; firstSeed: number; prompt: string; modelId: string; modelName: string;
    prepare: (seed: number, tag: BatchTag, jobId: string) => NewJob;
  }): Promise<Batch | null> {
    if (!this.deps.enqueueBatch) throw new Error("Cloud batch reservations are unavailable.");
    if (this.batch && (hasPendingWork(this.batch) || this.pending.size
        || this.batch.items.some(i => i.state === "queued" || i.state === "running"))) {
      this.notice = "Finish or stop the current batch before starting another.";
      this.emit(); return null;
    }
    if (!await this.own()) return null;
    let b = planBatch({...opts, id: this.deps.newId()});
    const jobs = b.items.map(it => opts.prepare(it.seed, tagFor(b,it), this.deps.newJobId()));
    b = {...b, cloud: {recipes: structuredClone(jobs), request: {
      key: `batch:${b.id}:${this.deps.newId()}`, jobs: structuredClone(jobs),
      approvedMicro: null, submitted: false, stopped: false,
    }}};
    if (!validCloudBatch(b)) throw new Error("Invalid cloud batch recipe.");
    b = {...b, items:b.items.map((it,i)=>({...it,pendingJobId:jobs[i].id}))};
    this.send = null;
    this.notice = null;
    this.saveCloud(b);
    await this.submitCloud();
    return this.batch;
  }

  /** Resume a restored (paused) batch in this tab: re-read the stored copy,
   *  claim it, settle any send whose outcome is unknown, then send. */
  async resume(): Promise<boolean> {
    const stored = this.readStored();
    if (stored) this.batch = stored;
    if (!this.batch) return false;
    if (!(await this.own())) return false;
    if (this.batch.cloud) {
      if (!this.batch.cloud.request.submitted) await this.submitCloud();
      else this.set(setPaused(this.batch, false));
      await this.cancelOnServer();
      await this.refresh();
      return true;
    }
    await this.reconcileSends();
    this.notice = null;
    this.set(setPaused(this.batch!, false));
    await this.cancelOnServer();
    this.dispatch();
    return true;
  }

  /** Send whatever the in-flight cap allows. Safe to call on every change. */
  dispatch(): void {
    const b = this.batch;
    if (!b || b.cloud || !this.release || this.disposed) return;
    for (const it of nextToSend(b)) {
      if (this.sending.has(it.index)) continue;
      this.sending.add(it.index);
      const jobId = it.pendingJobId ?? this.deps.newJobId();
      const tag = tagFor(b, it);
      this.update(b.id, (x) => markSending(x, it.index, jobId));   // persisted BEFORE the insert
      const p = this.sendItem(b, it, tag, jobId)
        .then((job) => job.id, (e) => (isDuplicate(e) ? jobId : Promise.reject(e)))
        .then((id) => {
          this.update(tag.id, (x) => markSent(x, it.index, id));
          const now = this.batch?.items[it.index];
          // Stopped while the insert was in flight: cancel the row it wrote.
          if (this.batch?.id === tag.id && now?.state === "canceled") return this.cancelIds([id], true);
        })
        .catch((e) => this.update(tag.id,
          (x) => markSendFailed(x, it.index, String((e as Error)?.message ?? e).slice(0, 120))))
        .finally(() => { this.sending.delete(it.index); this.pending.delete(p); this.dispatch(); });
      this.pending.add(p);
    }
  }

  /** Pull the batch's live job rows and fold them in; a missing row counts
   *  toward "lost". Then send what that frees. Any tab may refresh; only the
   *  owner persists what it learned. */
  async refresh(): Promise<void> {
    const b = this.batch;
    if (!b) return;
    const ids = b.items
      .filter((i) => i.jobId && (b.cloud || i.state !== "canceled"))
      .map((i) => i.jobId as string);
    if (!ids.length) return;
    const rows = await this.deps.loadJobs(ids);
    this.update(b.id, (x) => applyJobs(x, rows, ids));
    this.dispatch();
  }

  /** Stop what has not started. Returns how many renders were already running
   *  and will finish — said in the notice rather than implied. */
  async cancel(): Promise<{ running: number } | null> {
    if (!this.batch) return null;
    if (!(await this.own())) return null;
    const { batch, cancelJobIds, running } = cancelRemaining(this.batch);
    this.notice = running
      ? `Stopped. ${running} output${running === 1 ? " is" : "s are"} already rendering and will finish.`
      : "Stopped. Nothing further will be sent.";
    if (batch.cloud) {
      const stopped = {...batch, cloud: {...batch.cloud, request: {...batch.cloud.request, stopped: true}}};
      this.saveCloud(stopped);
      this.notice = running
        ? `Stop requested. ${running} output${running === 1 ? " is" : "s are"} already rendering and may finish.`
        : "Stop requested for queued outputs. Finished outputs stay in the Library.";
      this.emit();
    } else this.set(batch);
    await this.cancelIds(cancelJobIds);
    await this.cancelOnServer();
    return { running };
  }

  async retry(): Promise<boolean> {
    if (!this.batch) return false;
    if (!(await this.own())) return false;
    if (this.batch.cloud) {
      // First recover an uncertain RPC using its exact saved request. Never
      // turn a lost response into a new reservation or regenerate success.
      if (!this.batch.cloud.request.submitted && this.batch.cloud.request.approvedMicro !== null) {
        await this.submitCloud(); await this.refresh(); return true;
      }
      await this.refresh();
      const possible = retryable(this.batch);
      const ids = possible.map(i=>i.jobId).filter((id):id is string=>!!id);
      const rows = ids.length ? await this.deps.loadJobs(ids) : [];
      this.update(this.batch.id,b=>applyJobs(b,rows,ids));
      if (possible.some(it=>it.jobId && !rows.some(j=>j.id===it.jobId))) {
        this.notice = "Some job statuses are unreadable. Restore access before retrying; no new outputs were sent.";
        this.emit(); return false;
      }
      if (this.batch.items.some(i => i.uncertain)) {
        this.notice = "Some job statuses are unreadable. Restore access before retrying; no new outputs were sent.";
        this.emit(); return false;
      }
      const retry = retryable(this.batch);
      if (!retry.length) return false;
      const recipes = this.batch.cloud.recipes;
      let next = setPaused(prepareRetry(this.batch), false);
      const jobs = retry.map(it => ({...structuredClone(recipes[it.index]), id: this.deps.newJobId()}));
      next = {...next, cloud: {recipes, request: {
        key: `batch:${next.id}:${this.deps.newId()}`, jobs,
        approvedMicro: null, submitted: false, stopped: false,
      }}};
      for (const j of jobs) next = markSending(next,(j.payload.batch as BatchTag).index,j.id);
      this.notice = null;
      this.saveCloud(next);
      await this.submitCloud();
      return true;
    }
    this.notice = null;
    this.set(setPaused(prepareRetry(this.batch), false));
    this.dispatch();
    return true;
  }

  /** Hide the batch. The owner forgets it; any other tab only stops showing it. */
  dismiss(): void {
    if (this.batch?.cloud && (hasPendingWork(this.batch) || this.pending.size)) {
      this.notice = "Resolve this batch's request before hiding it.";
      this.emit(); return;
    }
    this.send = null;
    this.notice = null;
    if (this.release) {
      try { this.deps.store.remove(this.key); } catch { /* */ }
    }
    this.batch = null;
    this.emit();
  }

  /** Leave: stop sending new outputs and hand the lock back. Inserts already
   *  in flight still record their job ids to storage — nothing is orphaned. */
  dispose(): void {
    this.disposed = true;
    const r = this.release;
    const flush = () => { r?.(); if (this.release === r) this.release = null; };
    if (this.pending.size) void Promise.allSettled([...this.pending]).then(flush);
    else flush();
  }

  /** Wait for every send in flight. For tests and fixtures. */
  async settle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private async own(): Promise<boolean> {
    if (this.release) return true;
    const release = await this.deps.claim(lockName(this.key));
    if (release === "unsupported") {
      this.notice = UNSUPPORTED_NOTICE;
      this.emit();
      return false;
    }
    if (!release) {
      this.notice = "This batch is running in another tab or window — stop or resume it there.";
      this.emit();
      return false;
    }
    this.release = release;
    this.disposed = false;
    return true;
  }

  /** A `sending` item restored from storage: its insert may or may not have
   *  landed. Look the id up; found -> sent, absent -> resend with the same id. */
  private async reconcileSends() {
    const b = this.batch;
    if (!b) return;
    const open = unresolvedSends(b);
    if (!open.length) return;
    const rows = await this.deps.loadJobs(open.map((o) => o.jobId));
    const found = new Set(rows.map((r) => r.id));
    let next = b;
    for (const o of open) next = resolveSend(next, o.index, found.has(o.jobId));
    this.batch = next;
  }

  private async cancelOnServer() {
    const b = this.batch;
    if (!b) return;
    // Canceled items whose row exists or MAY exist (an unresolved send).
    const ids = [
      ...needsServerCancel(b, this.serverCanceled),
      ...b.items.filter((i) => i.state === "canceled" && !i.jobId && i.pendingJobId)
        .map((i) => i.pendingJobId as string),
    ];
    await this.cancelIds(ids);
  }

  private async cancelIds(ids: string[], force = false) {
    const todo = ids.filter((id) => force || !this.serverCanceled.has(id));
    const results = await Promise.allSettled(todo.map((id) => this.deps.cancelJob(id)));
    results.forEach((r,i) => { if (r.status === "fulfilled") this.serverCanceled.add(todo[i]); });
    if (results.some(r => r.status === "rejected")) {
      this.notice = "Some cancellations could not be confirmed. Resume to check their status and retry cancellation.";
      this.emit();
    }
  }

  private async submitCloud(): Promise<void> {
    const b = this.batch;
    if (!b?.cloud || !this.deps.enqueueBatch || this.pending.size) return;
    const request = b.cloud.request;
    if (request.stopped && request.approvedMicro === null) return;
    const p = this.deps.enqueueBatch(request.jobs, request.key, request.approvedMicro, ceiling => {
      const current = this.batch;
      if (!current?.cloud || current.id !== b.id || current.cloud.request.key !== request.key
          || this.disposed || (current.cloud.request.stopped && request.approvedMicro === null)) {
        throw new Error("Not queued — batch was stopped before submission.");
      }
      let next = current;
      if (current.cloud.request.approvedMicro === null) {
        for (const j of request.jobs) next = markSending(next,(j.payload.batch as BatchTag).index,j.id);
      }
      this.saveCloud({...next, cloud: {...next.cloud!,
        request: {...next.cloud!.request, approvedMicro: ceiling}}});
    }).then(async receipt => {
      if (receipt.job_ids.length !== request.jobs.length
          || receipt.job_ids.some((id,i) => id !== request.jobs[i].id)) throw new Error("Invalid batch receipt.");
      const current = this.batch;
      if (!current?.cloud || current.id !== b.id) return;
      let next = current;
      for (const j of request.jobs) {
        const index = (j.payload.batch as BatchTag).index;
        const it = next.items[index];
        if (it.state === "sending" || it.uncertain || it.state === "canceled") next = markSent(next,index,j.id);
      }
      next = {...next, paused:false, cloud:{...next.cloud!, request:{...next.cloud!.request,submitted:true}}};
      this.set(next);
      if (next.cloud!.request.stopped) await this.cancelIds(request.jobs.map(j => j.id),true);
    }).catch(e => {
      const current = this.batch;
      if (!current?.cloud || current.id !== b.id) return;
      let next = current;
      const uncertain = current.cloud.request.approvedMicro !== null;
      for (const j of request.jobs) {
        const index = (j.payload.batch as BatchTag).index;
        if (next.items[index].state !== "canceled") next = markSendFailed(next,index,String((e as Error)?.message ?? e).slice(0,120));
      }
      if (!uncertain) next = {...next, items:next.items.map(it => ({...it, uncertain:false, pendingJobId:null}))};
      this.notice = uncertain
        ? "Submission could not be confirmed. Resume checks the original request; it does not create another batch."
        : String((e as Error)?.message ?? e);
      this.set({...next, paused:true});
    }).finally(() => { this.pending.delete(p); });
    this.pending.add(p);
    await p;
  }

  /** Storage failure before a paid RPC is a refusal, never an ignored warning.
   * Verify readback too: the intent and ceiling must survive a lost response. */
  private saveCloud(b: Batch) {
    const value = serializeBatch(b);
    this.deps.store.set(this.key,value);
    if (this.deps.store.get(this.key) !== value) throw new Error("Cannot save this batch safely. Nothing was submitted.");
    this.batch = b;
    this.emit();
  }

  private sendItem(b: Batch, it: BatchItem, tag: BatchTag, jobId: string): Promise<{ id: string }> {
    const own = retrySource(it);
    if (own) return this.clone(own, it.seed, tag, jobId);                // a retry: its own recipe
    if (this.send?.batchId === b.id) return this.send.fn(it.seed, tag, jobId);
    const tpl = templateJobId(b);
    if (tpl) return this.clone(tpl, it.seed, tag, jobId);                // after a reload
    return Promise.reject(new Error(
      "cannot resend after a reload — no output of this batch reached the queue. Generate again."));
  }

  private async clone(sourceId: string, seed: number, tag: BatchTag, jobId: string) {
    const src = await this.deps.loadTemplate(sourceId);
    return this.deps.enqueue(cloneFor(src as JobTemplate, seed, tag, jobId));
  }

  private readStored(): Batch | null {
    try { return parseBatch(this.deps.store.get(this.key)); } catch { return null; }
  }

  private update(id: string, f: (b: Batch) => Batch) {
    const b = this.batch;
    if (!b || b.id !== id) {
      // This runner's batch was replaced or dismissed while an insert was in
      // flight. The row it wrote must not be lost: record it in STORAGE if the
      // stored batch is still that one.
      const stored = this.readStored();
      if (stored && stored.id === id && this.release) {
        this.write(f(stored));
      }
      return;
    }
    const next = f(b);
    if (next !== b) this.set(next);
  }

  private set(b: Batch | null) {
    this.batch = b;
    if (b && this.release) this.write(b);
    this.emit();
  }

  private write(b: Batch) {
    try { this.deps.store.set(this.key, serializeBatch(b)); } catch { /* blocked storage */ }
  }

  private emit() { const s = this.state; for (const fn of this.listeners) fn(s); }
}

export { hasPendingWork };

/** A Map-backed store, for tests and fixtures. */
export function memoryStore(init: Record<string, string> = {}): KeyValueStore & { data: Map<string, string> } {
  const data = new Map(Object.entries(init));
  return {
    data,
    get: (k) => data.get(k) ?? null,
    set: (k, v) => { data.set(k, v); },
    remove: (k) => { data.delete(k); },
  };
}

/** An in-process lock table shared by several runners — "tabs" — in a test. */
export function memoryLocks(): ClaimLock & { held: Set<string> } {
  const held = new Set<string>();
  const claim = (async (name: string) => {
    if (held.has(name)) return null;
    held.add(name);
    return () => { held.delete(name); };
  }) as ClaimLock & { held: Set<string> };
  claim.held = held;
  return claim;
}
