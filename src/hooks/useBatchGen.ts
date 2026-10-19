// React wrapper over BatchRunner (src/lib/batchRunner.ts), which holds every
// decision: what to send and when, who may send it (one tab), how a batch
// survives a reload, what a retry may copy. This file only supplies the real
// dependencies and keeps the component in step.
//
// `deps` is the fixture seam: a /ui harness screen passes fake job loaders, a
// fake enqueue and in-memory locks so the real runner and the real panel can
// be reviewed with nothing queued and nothing spent. Production passes nothing.
import { useCallback, useEffect, useMemo, useState } from "react";

import { BatchRunner, type BatchSend, type Release, type RunnerDeps, type RunnerState } from "../lib/batchRunner";
import { supabase } from "../lib/supabase";
import { cancelJob, enqueueJob } from "../lib/db/jobs";
import type { JobLane } from "../lib/db/types";
import { invalidateTables, subscribeTables } from "./useLiveQuery";

export type { BatchSend };

const POLL_MS = 2500;

/** Exclusive across tabs through the Web Locks API. `ifAvailable` answers at
 *  once instead of queueing: a second tab is told the batch is running
 *  elsewhere rather than silently waiting to double it. The lock is held
 *  until released or the tab goes away (the browser frees it then). Every
 *  engine this ships to has it; without it a batch is refused ("unsupported")
 *  rather than run without exclusion. One output per Generate is unaffected. */
export function webLock(name: string): Promise<Release | null | "unsupported"> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks?.request) return Promise.resolve("unsupported");
  return new Promise((resolve) => {
    locks.request(name, { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(null); return undefined; }
      return new Promise<void>((release) => resolve(() => release()));
    }).catch(() => resolve(null));
  });
}

export const liveBatchDeps: RunnerDeps = {
  async loadJobs(ids) {
    if (!ids.length) return [];
    const { data, error } = await supabase.from("jobs")
      .select("id,status,error_msg,output_asset_id").in("id", ids);
    if (error) throw error;
    return data ?? [];
  },
  async loadTemplate(id) {
    const { data, error } = await supabase.from("jobs")
      .select("kind,lane,priority,project_id,episode_id,model_id,payload").eq("id", id).maybeSingle();
    if (error) throw error;
    return data;
  },
  async enqueue(j) {
    const job = await enqueueJob({ ...j, lane: j.lane as JobLane });
    invalidateTables(["jobs"]);
    return job;
  },
  async cancelJob(id) { await cancelJob(id); invalidateTables(["jobs"]); },
  store: {
    get: (k) => localStorage.getItem(k),
    set: (k, v) => localStorage.setItem(k, v),
    remove: (k) => localStorage.removeItem(k),
  },
  claim: webLock,
  newId: () => crypto.randomUUID(),
  newJobId: () => crypto.randomUUID(),
};

export function useBatchGen(account: string | null | undefined, project: string | null | undefined,
                            deps: RunnerDeps = liveBatchDeps,
                            opts: { pollMs?: number; realtime?: boolean } = {}) {
  // A runner per account + project. Leaving one disposes it: nothing new is
  // sent, and inserts already in flight still record their job ids.
  const runner = useMemo(() => new BatchRunner(deps, account, project), [deps, account, project]);
  const [st, setSt] = useState<RunnerState>(runner.state);
  useEffect(() => {
    setSt(runner.state);
    const off = runner.subscribe(setSt);
    return () => { off(); runner.dispose(); };
  }, [runner]);

  const batch = st.batch;
  // Follow the rows while any are live — realtime is the fast path, the poll
  // the floor — and once for a restored batch, whose stored states may be stale.
  const live = !!batch?.items.some((i) => i.state === "queued" || i.state === "running" || i.state === "sending");
  const pollMs = opts.pollMs ?? POLL_MS;
  const realtime = opts.realtime ?? true;
  useEffect(() => {
    if (!batch) return;
    let dead = false;
    const refresh = () => { if (!dead) runner.refresh().catch(() => { /* next tick */ }); };
    refresh();
    if (!live) return () => { dead = true; };
    const t = setInterval(refresh, pollMs);
    const off = realtime ? subscribeTables(["jobs"], refresh) : () => {};
    return () => { dead = true; clearInterval(t); off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runner, batch?.id, live, pollMs, realtime]);

  const start = useCallback(async (o: Parameters<BatchRunner["start"]>[0]) => {
    const b = await runner.start(o);
    return b ? { ok: true as const } : { ok: false as const, why: runner.state.notice };
  }, [runner]);
  const resume = useCallback(() => runner.resume(), [runner]);
  const cancel = useCallback(() => runner.cancel(), [runner]);
  const retry = useCallback(() => runner.retry(), [runner]);
  const dismiss = useCallback(() => runner.dismiss(), [runner]);
  return { batch, owner: st.owner, notice: st.notice, start, resume, cancel, retry, dismiss };
}
