// The Activity popover (top bar chip) and, behind "See everything", the full
// Activity view.
//
// The short view answers the question the chip asks — is anything rendering,
// and for how long — and the long view keeps every capability the old queue
// list had: a live preview of what is rendering, what is next and what
// finished, cancel, retry with the reason, the prompt a row was or will be
// rendered from, and the weight downloads running beside it.
import React, { useEffect, useMemo, useState } from "react";
import {
  Activity, Check, ChevronLeft, ChevronRight, Film, HardDrive, Image as ImageIcon,
  Loader2, Music, PauseCircle, PlayCircle, RotateCcw, Sparkles, X,
} from "lucide-react";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { useJobCancel } from "../../hooks/useJobCancel";
import { useJobRetry, isRetryable } from "../../hooks/useJobRetry";
import {
  useActiveDownloads, usePausedDownloads, type DownloadRow, type PausedDownload,
} from "../../hooks/useActiveDownloads";
import { loadRecentJobs } from "../../lib/db/jobs";
import { mediaUrl, supabase } from "../../lib/supabase";
import type { Asset, GenerationBlock, Job } from "../../lib/db/types";
import { jobLabel, ST } from "../../lib/jobMeta";
import { earlyFrameUrl, stillIdOf, thumbKind } from "../../lib/assetThumb";
import JobPreview from "./JobPreview";
import JobPromptModal, { JobPromptButton } from "./JobPromptModal";
import { fmtRemaining } from "../../lib/etaModel";
import OomRemedies from "./OomRemedies";
import { blockRef } from "../../../director/refs.js";
import "../../styles/qs-pages.css";

const gb = (bytes: number) => bytes >= 1 << 30
  ? `${(bytes / (1 << 30)).toFixed(1)} GB`
  : `${Math.round(bytes / (1 << 20))} MB`;

const isToday = (iso: string | null | undefined) => {
  if (!iso) return false;
  const d = new Date(iso), n = new Date();
  return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
};
const clock = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "";

/** The small picture at the head of a row: the output a finished job made,
 *  or the kind of thing a queued one will make. Never a broken image.
 *  When a finished output asset exists, clicking the thumbnail opens it large. */
function JobThumb({ job, assets, onOpen }: {
  job: Job;
  assets: Map<string, Asset>;
  onOpen?: (assetId: string) => void;
}) {
  const a = job.output_asset_id ? assets.get(job.output_asset_id) : undefined;
  if (a) {
    const k = thumbKind(a);
    const still = k === "still" ? assets.get(stillIdOf(a) ?? "") : undefined;
    let media: React.ReactNode = null;
    if (k === "picture") media = <img className="qs-q-thumb" src={mediaUrl(a.b2_key) ?? undefined} alt="" loading="lazy" />;
    else if (still) media = <img className="qs-q-thumb" src={mediaUrl(still.b2_key) ?? undefined} alt="" loading="lazy" />;
    else if (k === "video" || k === "still") {
      media = <video className="qs-q-thumb" src={earlyFrameUrl(mediaUrl(a.b2_key))} muted preload="metadata" aria-hidden="true" />;
    }
    if (media) {
      if (onOpen) {
        return (
          <button
            type="button"
            className="qs-q-thumbbtn"
            onClick={() => onOpen(a.id)}
            aria-label={`Open ${jobLabel(job)}`}
            title="Open large"
          >
            {media}
          </button>
        );
      }
      return <>{media}</>;
    }
  }
  const I = /music|sfx|tts|audio/.test(job.kind) ? Music
    : /image|sheet|still|upscale/.test(job.kind) ? ImageIcon
    : /llm|plan|director/.test(job.kind) ? Sparkles : Film;
  return <span className="qs-q-thumb ph" aria-hidden="true"><I size={15} /></span>;
}

/**
 * A weight download, in the same popover as renders but kept visibly APART.
 *
 * They are not jobs: no `jobs` row and nothing to cancel through the queue.
 * Folding them into the job list would make "3 active" mean two unrelated
 * things.
 */
function DownloadRowView({ d }: { d: DownloadRow }) {
  const pct = Math.round(Math.max(0, d.pct) * 100);
  return (
    <div className="qs-q-row">
      <span className="qs-q-thumb ph" aria-hidden="true"><Loader2 size={15} className="ns-spin" /></span>
      <span className="qs-q-txt">
        <span className="t">{d.name}</span>
        <span className="m num">{d.pct < 0 ? `${gb(d.received)}, size unknown` : `${gb(d.received)} of ${gb(d.total)}, ${pct}%`}</span>
        <span className="qs-q-bar ws-jobbar" aria-hidden="true"><i style={{ transform: `scaleX(${d.pct < 0 ? 0.35 : d.pct})` }} /></span>
      </span>
    </div>
  );
}

/** A download that STOPPED with bytes on disk — a button, not a bar. */
function PausedRowView({ p, onResume }: { p: PausedDownload; onResume: () => void }) {
  const [going, setGoing] = useState(false);
  const pct = p.totalMb > 0 ? Math.round((p.mb / p.totalMb) * 100) : 0;
  return (
    <div className="qs-q-row">
      <span className="qs-q-thumb ph" aria-hidden="true"><PauseCircle size={15} /></span>
      <span className="qs-q-txt">
        <span className="t">{p.filename}</span>
        <span className="m num">{p.label}, {gb(p.mb * 1024 * 1024)} of {gb(p.totalMb * 1024 * 1024)} ({pct}%)</span>
      </span>
      <button type="button" className="qs-q-btn" disabled={going} onClick={() => { setGoing(true); onResume(); }}>
        {going ? <Loader2 size={13} className="ns-spin" /> : <PlayCircle size={13} />} Resume
      </button>
    </div>
  );
}

/** DEV review fixture (`/ui/queue?queue=demo`): rows in every state, so the
 *  layout can be looked at without a session. Never in a production build. */
const DEMO = import.meta.env.DEV && typeof location !== "undefined"
  && new URLSearchParams(location.search).get("queue") === "demo";
function demoJobs(): Job[] {
  const now = Date.now();
  const at = (min: number) => new Date(now - min * 60_000).toISOString();
  const base = { project_id: null, episode_id: null, depends_on: [], priority: 5, cancel_requested: false,
    preview_key: null, worker_id: null, attempt: 1, error_msg: null, output_asset_id: null, output_key: null,
    comfy_prompt_id: null, cost_usd: null, timing: {}, model_id: "minimax-h3-pdd" };
  return [
    { ...base, id: "d1", kind: "master_pass", status: "running", lane: "gpu", progress: 0.62, progress_note: "sampling 5/8",
      eta_seconds: 170, payload: { label: "Retake, Training misfire shot 2" }, created_at: at(4), updated_at: at(0) },
    { ...base, id: "d2", kind: "take_review", status: "queued", lane: "cpu", progress: 0, progress_note: null,
      eta_seconds: null, payload: { label: "Review, Portal delay shot 5" }, created_at: at(3), updated_at: at(3) },
    { ...base, id: "d3", kind: "image_gen", status: "queued", lane: "local", progress: 0, progress_note: null,
      eta_seconds: null, depends_on: ["d1"], payload: { label: "Plant World, two more angles" }, created_at: at(2), updated_at: at(2) },
    { ...base, id: "d4", kind: "master_pass", status: "done", lane: "gpu", progress: 1, progress_note: null,
      eta_seconds: null, payload: { label: "Retake of shot 4" }, created_at: at(60), updated_at: at(40) },
    { ...base, id: "d5", kind: "master_pass", status: "error", lane: "gpu", progress: 0.3, progress_note: null,
      eta_seconds: null, error_msg: "Ran out of memory.", payload: { label: "Shot 9" },
      created_at: at(90), updated_at: at(80) },
  ] as unknown as Job[];
}

export default function QueuePopover({ defaultFull }: { defaultFull?: boolean } = {}) {
  const ws = useWorkspaceStore();
  const [full, setFull] = useState(
    () => defaultFull ?? (typeof location !== "undefined" && location.pathname.startsWith("/ui/")),
  );
  const { data } = useLiveQuery(() => (DEMO ? Promise.resolve(demoJobs()) : loadRecentJobs(50)), ["jobs"], []);
  const { cancel, cancelling } = useJobCancel();
  const downloads = useActiveDownloads();
  const { paused, resume } = usePausedDownloads(downloads);
  const [note, setNote] = React.useState<{ msg: string; bad?: boolean } | null>(null);
  // The ID, not the row: the panel has to reflect the job as it is NOW, so
  // that a job claimed while it is open stops offering an edit the worker has
  // already read past.
  const [inspectId, setInspectId] = React.useState<string | null>(null);
  const { retry, retrying, retriedCount } = useJobRetry(
    React.useCallback((msg: string, bad?: boolean) => setNote({ msg, bad }), []),
  );
  const jobs = data ?? [];
  const active = jobs.filter((j) => j.status === "queued" || j.status === "running");
  const runningJobs = active.filter((j) => j.status === "running");
  const waiting = active.filter((j) => j.status === "queued");
  const ended = jobs.filter((j) => j.status !== "queued" && j.status !== "running");
  const finishedToday = ended.filter((j) => isToday(j.updated_at)).slice(0, 14);
  const earlier = ended.filter((j) => !isToday(j.updated_at)).slice(0, 8);
  const failedRecent = ended.filter((j) => j.status === "error" && isToday(j.updated_at));
  const blockIds = [...new Set(active.map((j) => (j.payload as { block_id?: string })?.block_id).filter(Boolean))] as string[];

  // The episode's blocks, as a strip of status marks, when what is running
  // belongs to one — it says how far through the episode the queue is.
  const { data: strip } = useLiveQuery(
    async () => {
      if (!blockIds.length) return [] as GenerationBlock[];
      const { data: touched } = await supabase
        .from("generation_blocks").select("storyboard_id").in("id", blockIds).limit(1);
      if (!touched?.length) return [];
      const { data: blocks } = await supabase
        .from("generation_blocks").select("*").eq("storyboard_id", touched[0].storyboard_id).order("idx");
      return (blocks ?? []) as GenerationBlock[];
    },
    ["generation_blocks"], [blockIds.join(",")]
  );

  // What finished jobs made, for their thumbnails. One read for the outputs
  // and one for any still a video carries — never a request per row.
  const outIds = useMemo(() => ended.map((j) => j.output_asset_id).filter(Boolean).slice(0, 30) as string[],
    [ended]);
  const { data: assets } = useLiveQuery(async () => {
    const m = new Map<string, Asset>();
    if (!full || !outIds.length) return m;
    const { data: a } = await supabase.from("assets").select("*").in("id", outIds);
    for (const r of (a ?? []) as Asset[]) m.set(r.id, r);
    const stills = [...m.values()].map((r) => stillIdOf(r)).filter((x): x is string => !!x && !m.has(x));
    if (stills.length) {
      const { data: s } = await supabase.from("assets").select("*").in("id", stills);
      for (const r of (s ?? []) as Asset[]) m.set(r.id, r);
    }
    return m;
  }, ["assets"], [full, outIds.join(",")]);
  const amap = assets ?? new Map<string, Asset>();

  // Escape closes the popover (the full view first steps back to the short).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || inspectId || ws.modal) return;
      e.preventDefault();
      if (full) setFull(false); else ws.toggle("queueOpen");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full, inspectId, ws]);

  const inspect = inspectId ? jobs.find((j) => j.id === inspectId) ?? null : null;
  const close = () => ws.toggle("queueOpen");
  const openEngine = (tab?: "keys") => { close(); ws.openModal({ kind: "engine", ...(tab ? { tab } : {}) }); };
  const localCount = downloads.length + paused.length;

  const status = downloads.length > 0
    ? {
        dot: "busy",
        text: [
          downloads.length ? `${downloads.length} downloading` : "",
          `${runningJobs.length} running`,
        ].filter(Boolean).join(" · "),
      }
    : runningJobs.length
      ? { dot: "busy", text: `${runningJobs.length} rendering` }
      : waiting.length ? { dot: "wait", text: `${waiting.length} waiting` } : { dot: "ok", text: "Ready" };

  /* ── one job row, in either view ──────────────────────────────────── */
  const row = (j: Job, compact = false) => {
    const live = j.status === "queued" || j.status === "running";
    const stopping = cancelling(j);
    const pct = j.status === "done" ? 1 : j.progress || 0;
    const failed = j.status === "error";
    const rawErr = (j.error_msg ?? "Failed").replace(/\s+/g, " ");
    const sub = stopping ? "Cancelling…"
      : failed ? rawErr.slice(0, 120)
      : j.status === "running" ? (j.progress_note ?? `${Math.round(pct * 100)}%`)
      : j.status === "queued" ? (j.depends_on?.length ? `Waits on ${j.depends_on.length} other job${j.depends_on.length === 1 ? "" : "s"}` : "Waiting")
      : j.status === "done" ? `Done at ${clock(j.updated_at)}`
      : j.status === "canceled" ? "Cancelled" : j.status;
    return (
      <div key={j.id} className={"qs-q-row" + (failed ? " bad" : "") + (j.status === "running" ? " run" : "")}>
        <JobThumb job={j} assets={amap} onOpen={(assetId) => ws.openModal({ kind: "asset", assetId })} />
        <span className="qs-q-txt">
          <span className="t">{jobLabel(j)}</span>
          {compact && j.status === "running"
            ? <span className="qs-q-bar" role="progressbar" aria-valuenow={Math.round(pct * 100)} aria-valuemin={0}
                    aria-valuemax={100} aria-label={`${jobLabel(j)} progress`}><i style={{ transform: `scaleX(${pct})` }} /></span>
            : (
              <span className={"m" + (failed ? " wrap" : "")}>
                <span className={failed ? "err" : j.status === "done" ? "okk" : ""}
                      title={failed ? rawErr : undefined}>{sub}</span>
              </span>
            )}
        </span>
        {live && j.eta_seconds != null && !stopping
          ? <span className="qs-q-eta num">{fmtRemaining(j.eta_seconds)}</span>
          : compact && j.status === "queued" ? <span className="qs-q-eta">Waiting</span> : null}
        {!compact && isRetryable(j) && (
          <button type="button" className="qs-q-btn"
                  disabled={retrying(j.id) || retriedCount(j.id) > 0}
                  title={retriedCount(j.id)
                    ? `Requeued as ${retriedCount(j.id)} new job${retriedCount(j.id) > 1 ? "s" : ""}`
                    : "Requeues this job and anything that failed with it"}
                  onClick={() => void retry(j)}>
            {retrying(j.id) ? <Loader2 size={13} className="ns-spin" />
              : retriedCount(j.id) ? <Check size={13} /> : <RotateCcw size={13} />}
            {retriedCount(j.id) ? "Requeued" : "Try again"}
          </button>
        )}
        {!compact && <JobPromptButton job={j} onOpen={() => setInspectId(j.id)} size={30} />}
        {!compact && live && (
          <button type="button" className="qs-q-ico" disabled={stopping}
                  aria-label={`Cancel ${jobLabel(j)}`}
                  title={stopping ? "Cancelling. The worker stops at its next checkpoint." : "Cancel"}
                  onClick={() => cancel(j.id)}>
            {stopping ? <Loader2 size={14} className="ns-spin" /> : <X size={14} />}
          </button>
        )}
        {!compact && failed && j.lane === "local" && <div className="qs-q-oom"><OomRemedies job={j} /></div>}
      </div>
    );
  };

  const elsewhere = (
    <div className="qs-q-links">
      <button type="button" onClick={() => openEngine()}>Engine and models</button>
      <button type="button" onClick={() => openEngine("keys")}>API keys</button>
    </div>
  );

  if (!full) {
    const shown = [...runningJobs, ...waiting].slice(0, 4);
    return (
      <div className="ws-queuepop qs-pop ns-l2" role="dialog" aria-label="Activity">
        <div className="qs-q-head">
          <Activity size={16} aria-hidden="true" />
          <h2>Activity</h2>
          <span className="qs-q-status"><span className={"dot " + status.dot} aria-hidden="true" />{status.text}</span>
          <button type="button" className="qs-q-ico" aria-label="Close" title="Close (Esc)" onClick={close}><X size={15} /></button>
        </div>
        <p className="qs-q-lede">Everything runs on this computer, one render at a time. Loading a model for the first time takes the longest.</p>
        {shown.length > 0 && <div className="qs-q-list">{shown.map((j) => row(j, true))}</div>}
        {active.length > shown.length && (
          <button type="button" className="qs-q-more" onClick={() => setFull(true)}>
            {active.length - shown.length} more in the queue
          </button>
        )}
        {failedRecent.length > 0 && (
          <button type="button" className="qs-q-alert" onClick={() => setFull(true)}>
            {failedRecent.length} failed today. See why, and try again
          </button>
        )}
        {localCount > 0 && (
          <button type="button" className="qs-q-alert quiet" onClick={() => setFull(true)}>
            <HardDrive size={13} aria-hidden="true" />
            {[downloads.length ? `${downloads.length} downloading` : "",
              paused.length ? `${paused.length} stopped` : ""].filter(Boolean).join(", ")} on this computer
          </button>
        )}
        <div className="qs-q-foot">{elsewhere}</div>
        <button type="button" className="qs-q-all" onClick={() => setFull(true)}>
          See everything <ChevronRight size={14} aria-hidden="true" />
        </button>
        {note && <p className={"qs-q-note" + (note.bad ? " bad" : "")}>{note.msg}</p>}
      </div>
    );
  }

  return (
    <div className="ws-queuepop qs-pop full ns-l2" role="dialog" aria-label="Activity">
      <section className="qs-q-col" aria-label="Render queue">
        <div className="qs-q-head">
          <button type="button" className="qs-q-ico" aria-label="Back to the summary" title="Back" onClick={() => setFull(false)}>
            <ChevronLeft size={16} />
          </button>
          <h2>Render queue</h2>
          <span className="qs-q-status"><span className={"dot " + status.dot} aria-hidden="true" />{status.text}</span>
          <button type="button" className="qs-q-ico qs-q-close-mob" aria-label="Close" title="Close (Esc)" onClick={close}><X size={15} /></button>
        </div>
        {!!strip?.length && (
          <div className="qs-q-strip" aria-label="Blocks of the episode being rendered">
            {strip.map((b) => (
              <span key={b.id} title={`${blockRef(b.idx)}, ${b.status}`} style={{ background: ST[b.status] ?? "var(--ink3)" }} />
            ))}
          </div>
        )}
        <div className="qs-q-scroll ns-scroll">
          {runningJobs.map((j) => {
            const stopping = cancelling(j);
            const pct = j.progress || 0;
            return (
              <div key={j.id} className="qs-q-now">
                <div className="h">
                  <span className="dot" aria-hidden="true" />
                  <span className="t">{jobLabel(j)}</span>
                  <span className="num">{Math.round(pct * 100)}%</span>
                </div>
                {j.preview_key && <JobPreview job={j} />}
                <span className="qs-q-bar" role="progressbar" aria-valuenow={Math.round(pct * 100)}
                      aria-valuemin={0} aria-valuemax={100} aria-label={`${jobLabel(j)} progress`}>
                  <i style={{ transform: `scaleX(${pct})` }} />
                </span>
                <div className="f">
                  <span className="n">{stopping ? "Cancelling…" : j.progress_note ?? ""}{j.eta_seconds != null && !stopping ? `, ${fmtRemaining(j.eta_seconds)}` : ""}</span>
                  <JobPromptButton job={j} onOpen={() => setInspectId(j.id)} size={30} />
                  <button type="button" className="qs-q-btn" disabled={stopping} onClick={() => cancel(j.id)}>
                    {stopping ? <Loader2 size={13} className="ns-spin" /> : null}Cancel
                  </button>
                </div>
              </div>
            );
          })}
          {waiting.length > 0 && (
            <>
              <div className="qs-q-sec"><span>Up next</span><span className="num">{waiting.length} waiting</span></div>
              {waiting.map((j) => row(j))}
            </>
          )}
          {finishedToday.length > 0 && (
            <>
              <div className="qs-q-sec"><span>Finished today</span></div>
              {finishedToday.map((j) => row(j))}
            </>
          )}
          {earlier.length > 0 && (
            <>
              <div className="qs-q-sec"><span>Earlier</span></div>
              {earlier.map((j) => row(j))}
            </>
          )}
          {!jobs.length && <p className="qs-q-empty">Nothing has been queued yet. Renders, drafts and voices show up here.</p>}
        </div>
      </section>
      <section className="qs-q-col side" aria-label="Downloads">
        <div className="qs-q-head">
          <h2>Downloads</h2>
          <button type="button" className="qs-q-ico" aria-label="Close" title="Close (Esc)" onClick={close}><X size={15} /></button>
        </div>
        <div className="qs-q-scroll ns-scroll">
          {downloads.length > 0 && (
            <>
              <div className="qs-q-sec"><span>Downloading to this machine</span><span className="num">{downloads.length}</span></div>
              {downloads.map((d) => <DownloadRowView key={d.id} d={d} />)}
              <p className="qs-q-fine">Keeps going if you close the engine window, and picks up where it stopped if you quit.</p>
            </>
          )}
          {paused.length > 0 && (
            <>
              <div className="qs-q-sec"><span>Pick up where it left off</span></div>
              {paused.map((p) => <PausedRowView key={p.filename} p={p} onResume={() => void resume(p)} />)}
            </>
          )}
          {!localCount && <p className="qs-q-empty">Nothing is downloading.</p>}
        </div>
        <div className="qs-q-foot">{elsewhere}</div>
        {note && <p className={"qs-q-note" + (note.bad ? " bad" : "")}>{note.msg}</p>}
      </section>

      {inspect && (
        <JobPromptModal job={inspect} onClose={() => setInspectId(null)}
                        onDone={(msg, bad) => setNote({ msg, bad })} />
      )}
    </div>
  );
}
