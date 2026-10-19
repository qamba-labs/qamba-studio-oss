// Fixtures for the multi-output group (COSTU-23), for the /ui harness.
//
// `?fixture=running|partial|failed` — the panel over a fixed state.
// `?fixture=live` — the REAL hook (useBatchGen -> BatchRunner), the real panel
//   and the real comparison view, over a FAKE job table that advances on a
//   timer. Output 2 fails once so Retry has something to do. Reloading the
//   page resumes the batch from this browser's storage, which is the reload
//   path under review.
//
// Nothing here reaches Supabase, the queue or a provider: every dependency is
// injected (RunnerDeps), so opening or clicking this screen spends nothing.
import { useMemo, useState } from "react";

import BatchPanel from "./BatchPanel";
import BatchCompare from "./BatchCompare";
import {
  type Batch, type OutputAsset, applyJobs, cancelRemaining, markSent, planBatch, prepareRetry,
} from "../../lib/batchGen";
import type { JobTemplate, NewJob, RunnerDeps } from "../../lib/batchRunner";
import { liveBatchDeps, useBatchGen } from "../../hooks/useBatchGen";

function fixture(kind: string): Batch {
  let b = planBatch({
    id: "demo", count: kind === "running" ? 6 : 4, firstSeed: 421337,
    prompt: "a lighthouse at dusk", modelId: "local:sdxl/base", modelName: "SDXL Base · this machine", now: 0,
  });
  for (const i of [0, 1, 2, 3]) b = markSent(b, i, `j${i}`);
  if (kind === "running") {
    return applyJobs(b, [
      { id: "j0", status: "done" }, { id: "j1", status: "done" },
      { id: "j2", status: "running" }, { id: "j3", status: "queued" },
    ]);
  }
  return applyJobs(b, [
    { id: "j0", status: "done" }, { id: "j1", status: "error", error_msg: "engine unreachable" },
    { id: "j2", status: "done" },
    { id: "j3", status: kind === "failed" ? "error" : "canceled", error_msg: "out of memory" },
  ]);
}

/** A picture per seed, so outputs of one batch look different. */
function swatch(seed: number): string {
  const h = seed % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360">`
    + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`
    + `<stop offset="0" stop-color="hsl(${h},55%,42%)"/><stop offset="1" stop-color="hsl(${(h + 60) % 360},60%,18%)"/>`
    + `</linearGradient></defs><rect width="640" height="360" fill="url(#g)"/>`
    + `<text x="24" y="336" font-family="monospace" font-size="22" fill="#fff" opacity=".8">seed ${seed}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/** A fake `jobs` + `assets` table. Jobs advance queued -> running -> done
 *  every tick; the first attempt of output 2 fails. Lives in sessionStorage so
 *  a page reload sees the jobs it wrote, the way the real table would. */
function fakeStudio(): { deps: RunnerDeps; assets: () => OutputAsset[] } {
  const KEY = "qamba.batchdemo.jobs";
  type Row = JobTemplate & { id: string; status: string; output_asset_id: string | null; error_msg: string | null; failedOnce?: boolean };
  const load = (): Record<string, Row> => {
    try { return JSON.parse(sessionStorage.getItem(KEY) ?? "{}"); } catch { return {}; }
  };
  const save = (r: Record<string, Row>) => { try { sessionStorage.setItem(KEY, JSON.stringify(r)); } catch { /* */ } };
  const tick = () => {
    const rows = load();
    let running=Object.values(rows).filter(r=>r.status==="running").length;
    for (const r of Object.values(rows)) {
      const idx = (r.payload.batch as { index?: number } | undefined)?.index;
      if (r.status === "queued") {r.status="running";running++;}
      else if (r.status === "running") {
        running--;
        const group = (r.payload.batch as {id?: string} | undefined)?.id;
        if (idx === 1 && !Object.values(rows).some((x) => x.failedOnce
          && (x.payload.batch as {id?: string} | undefined)?.id === group)) {
          r.status = "error"; r.error_msg = "engine unreachable (fixture)"; r.failedOnce = true;
        } else { r.status = "done"; r.output_asset_id = `asset-${r.id}`; }
      }
    }
    save(rows);
  };
  const deps: RunnerDeps = {
    async loadJobs(ids) { tick(); const rows = load(); return ids.map((id) => rows[id]).filter(Boolean); },
    async loadTemplate(id) { return load()[id]; },
    async enqueue(j: NewJob) {
      const rows = load();
      const id = j.id;
      if (rows[id]) throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
      rows[id] = { id, kind: j.kind, lane: j.lane, priority: j.priority, project_id: j.project_id ?? null,
        episode_id: j.episode_id ?? null, model_id: j.model_id ?? null, payload: j.payload,
        status: "queued", output_asset_id: null, error_msg: null };
      save(rows);
      return { id };
    },
    async cancelJob(id) { const rows = load(); if (rows[id]) rows[id].status = "canceled"; save(rows); },
    store: {
      get: (k) => localStorage.getItem(k),
      set: (k, v) => localStorage.setItem(k, v),
      remove: (k) => localStorage.removeItem(k),
    },
    // The REAL cross-tab lock: open this screen in two tabs to review the
    // one-owner rule. It locks a fixture-only name, not a project's.
    claim: liveBatchDeps.claim,
    newId: () => crypto.randomUUID(),
    newJobId: () => `fx-${crypto.randomUUID().slice(0, 8)}`,
  };
  const assets = (): OutputAsset[] => Object.values(load())
    .filter((r) => r.status === "done" && r.output_asset_id)
    .map((r) => ({
      id: r.output_asset_id!, kind: "image", b2_key: `fixture/${r.id}.svg`,
      meta: { prompt: r.payload.prompt, seed: r.payload.seed, family: "sdxl", variant: "base", batch: r.payload.batch },
    }));
  return { deps, assets };
}

function LiveDemo() {
  const studio = useMemo(()=>fakeStudio(), []);
  const g = useBatchGen("fixture", "ui-demo", studio.deps, { pollMs: 900, realtime: false });
  const [comparing, setComparing] = useState<string | null>(null);
  const send = (seed: number, tag: { id: string; index: number; count: number }, id: string) => studio.deps.enqueue({
    id, kind: "image_gen", lane: "local", priority: 10, model_id: "local:sdxl/base",
    payload: { prompt: "a lighthouse at dusk", seed, batch: tag, label: `SDXL · a lighthouse · #${tag.index + 1}/${tag.count}` },
  });
  return (
    <div style={{ maxWidth: 560 }}>
      {!g.batch && (
        <button className="bt-btn" onClick={() => {
          void g.start({count:4,firstSeed:421337,prompt:"a lighthouse at dusk",
            modelId:"local:sdxl/base",modelName:"SDXL Base · this machine",send});
        }}>Generate 4 (fixture)</button>
      )}
      {g.batch && (
        <BatchPanel batch={g.batch}
                    thumbFor={(id) => {
                      const a = studio.assets().find((x) => x.id === id);
                      return a ? swatch(Number(a.meta?.seed)) : null;
                    }}
                    owner={g.owner}
                    notice={g.notice}
                    onResume={() => { void g.resume(); }}
                    onCancel={() => { void g.cancel(); }}
                    onRetry={() => { void g.retry(); }}
                    onDismiss={g.dismiss}
                    onCompare={() => setComparing(g.batch!.id)} />
      )}
      {comparing && (
        <BatchCompare batchId={comparing} assets={studio.assets()}
                      urlFor={(a) => swatch(Number(a.meta?.seed))}
                      onClose={() => setComparing(null)} />
      )}
    </div>
  );
}

export default function BatchPanelDemo() {
  const kind = new URLSearchParams(location.search).get("fixture") ?? "running";
  const [b, setB] = useState<Batch | null>(() => (kind === "live" ? null : fixture(kind)));
  if (kind === "live") return <LiveDemo />;
  if (!b) return <div className="v2-empty">Dismissed.</div>;
  return (
    <div style={{ maxWidth: 560 }}>
      <BatchPanel batch={b}
                  onCancel={() => setB(cancelRemaining(b).batch)}
                  onRetry={() => setB(prepareRetry(b))}
                  onDismiss={() => setB(null)} />
    </div>
  );
}
