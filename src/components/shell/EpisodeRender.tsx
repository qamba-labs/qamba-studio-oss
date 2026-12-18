import React, { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CheckCircle2, Loader2, PenLine, Play, RotateCcw, X, AlertTriangle, Clock, Circle } from "lucide-react";
import JobPreview from "./JobPreview";
import { useEpisodeRender } from "../../hooks/useEpisodeRender";
import { useJobRetry, isRetryable } from "../../hooks/useJobRetry";
import { invalidateTables } from "../../hooks/useLiveQuery";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { cancelJob, queueBlockRender } from "../../lib/db/jobs";
import { mediaUrl } from "../../lib/supabase";
import { guideHref, renderPageHref } from "../../lib/guide";
import type { Episode, RefSlot } from "../../lib/db/types";
import { summaryLine, type BlockRenderRow, type BlockRenderState } from "../../lib/episodeRender";
import { sceneTitle } from "./StoryboardView";
import "../../styles/episode-render.css";

/** A take's thumbnail that plays while the pointer is on it, muted and looping,
 *  and goes back to its opening frame when the pointer leaves. Nothing past
 *  the metadata is fetched until someone hovers. */
function HoverTake({ src }: { src: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const play = () => {
    const v = ref.current;
    if (!v) return;
    v.preload = "auto";
    void v.play().catch(() => { /* autoplay refused or the source failed: the frame stays */ });
  };
  const stop = () => {
    const v = ref.current;
    if (!v) return;
    v.pause();
    try { v.currentTime = 0.1; } catch { /* not seekable yet */ }
  };
  return (
    <video ref={ref} src={`${src}#t=0.1`} muted loop playsInline preload="metadata"
           onMouseEnter={play} onMouseLeave={stop} onFocus={play} onBlur={stop}
           tabIndex={0} aria-label="Take (plays while hovered)" />
  );
}

const STATE_LABEL: Record<BlockRenderState, string> = {
  planned: "Not rendered", queued: "Waiting", running: "Rendering",
  done: "Done", failed: "Failed", canceled: "Canceled",
};

function StateIcon({ s }: { s: BlockRenderState }) {
  if (s === "running") return <Loader2 size={13} className="ns-spin" aria-hidden />;
  if (s === "done") return <CheckCircle2 size={13} aria-hidden />;
  if (s === "failed") return <AlertTriangle size={13} aria-hidden />;
  if (s === "queued") return <Clock size={13} aria-hidden />;
  if (s === "canceled") return <X size={13} aria-hidden />;
  return <Circle size={13} aria-hidden />;
}

/** The references a block is staged with, under its title: each picture as a
 *  thumbnail named on hover, the previous block's last frame as a chip, and
 *  voice and other audio references as one count. */
function BlockRefs({ plan, assets }: {
  plan: RefSlot[]; assets: Map<string, { key: string; kind: string }>;
}) {
  if (!plan.length) return null;
  const pics = plan.filter((r) => r.purpose !== "voice" && r.asset_id !== "prev_last_frame");
  const chain = plan.some((r) => r.asset_id === "prev_last_frame");
  const voices = plan.filter((r) => r.purpose === "voice").length;
  return (
    <div className="er-refs" aria-label="References">
      {chain && <span className="er-refchip" title="Opens on the previous block's last frame">Chain</span>}
      {pics.map((r) => {
        const a = assets.get(r.asset_id);
        const tip = `${r.label}${r.purpose ? ` · ${r.purpose.replace(/_/g, " ")}` : ""}`;
        return a && a.kind === "image"
          ? <img key={`${r.slot}-${r.asset_id}`} className="er-ref" src={mediaUrl(a.key) ?? undefined}
                 alt={r.label} title={tip} loading="lazy" />
          : <span key={`${r.slot}-${r.asset_id}`} className="er-refchip" title={tip}>{r.label}</span>;
      })}
      {voices > 0 && <span className="er-refchip" title="Voice references">{voices} voice{voices > 1 ? "s" : ""}</span>}
    </div>
  );
}

/** Every block of the episode's render, in order: what it is doing, its live
 *  sampler frame while it renders, its take once done, the error if it failed —
 *  and the two things a person wants to do about any of them: change what it
 *  is told (the prompt & references modal) and stop it. */
export function EpisodeRenderList({ projectId, episodeId, storyboardId, empty }: {
  projectId: string; episodeId: string; storyboardId?: string | null;
  /** what to say when nothing has been planned yet (Chat mode's page points
   *  at where the episode is queued) */
  empty?: React.ReactNode;
}) {
  const ws = useWorkspaceStore();
  const { rows, groups, summary, takeKeys, refAssets, loading, error, reload } =
    useEpisodeRender(episodeId, storyboardId);
  const [notice, setNotice] = useState<{ msg: string; bad?: boolean } | null>(null);
  const [canceling, setCanceling] = useState<ReadonlySet<string>>(new Set());
  const { retry, retrying, retriedCount } = useJobRetry((msg, bad) => setNotice({ msg, bad }));
  const [starting, setStarting] = useState<ReadonlySet<string>>(new Set());

  // A canceled or never-rendered block is rendered again the way the
  // storyboard's own retake does it: `queueBlockRender` (which moves the block
  // to queued), the block's own params
  // deciding the model, references restaged. The job it was canceled from
  // names the catalog row its time is filed under.
  const render = async (r: BlockRenderRow) => {
    const id = r.block.id;
    setStarting((s) => new Set(s).add(id));
    setNotice(null);
    try {
      await queueBlockRender(id, {
        project_id: projectId, episode_id: episodeId,
        model_id: r.job?.model_id ?? undefined,
        blockIdx: r.block.idx,
        payload: { recompute_refs: true, seed: Math.floor(Math.random() * 1e9) },
      });
      invalidateTables(["jobs", "generation_blocks"]);
      setNotice({ msg: `Block ${r.block.idx + 1} queued.` });
    } catch (e) {
      setNotice({ msg: `Could not queue block ${r.block.idx + 1}: ${(e as Error).message}`, bad: true });
    } finally {
      setStarting((s) => { const n = new Set(s); n.delete(id); return n; });
    }
  };

  const cancel = async (r: BlockRenderRow) => {
    if (!r.job) return;
    const id = r.job.id;
    setCanceling((s) => new Set(s).add(id));
    setNotice(null);
    try {
      await cancelJob(id);
      invalidateTables(["jobs"]);
      setNotice({ msg: r.job.status === "running"
        ? `Block ${r.block.idx + 1} stops at its next checkpoint.`
        : `Block ${r.block.idx + 1} canceled.` });
    } catch (e) {
      setNotice({ msg: `Could not cancel: ${(e as Error).message}`, bad: true });
    } finally {
      setCanceling((s) => { const n = new Set(s); n.delete(id); return n; });
    }
  };

  if (error) {
    return (
      <div role="alert" className="er-error">
        Could not load the render: {error.message}.{" "}
        <button type="button" className="ws-ghost" onClick={() => reload()}>Try again</button>
      </div>
    );
  }
  if (loading && !rows.length) {
    return <p role="status" className="er-status"><Loader2 size={14} className="ns-spin" /> Loading the render…</p>;
  }
  if (!rows.length) {
    return <p role="status" className="er-status">
      {empty ?? "The blocks appear here once the render has planned them."}
    </p>;
  }

  return (
    <div className="er-list-wrap">
      <p className="er-count num" role="status">{summaryLine(summary)}</p>
      {notice && <p role="status" className={"er-notice" + (notice.bad ? " bad" : "")}>{notice.msg}</p>}
      {groups.map((g, gi) => (
      <section key={g.scene?.id ?? `none-${gi}`} className="er-scene"
               aria-label={g.scene ? sceneTitle(g.scene) : "Blocks"}>
        {g.scene && (
          <h3 className="er-scenehead">
            <span className="er-scenename" title={g.scene.slug ?? undefined}>{sceneTitle(g.scene)}</span>
            <span className="er-scenemeta num">
              Scene {g.scene.idx + 1} · {g.rows.filter((r) => r.state === "done").length} of {g.rows.length} done
            </span>
          </h3>
        )}
      <ol className="er-list" aria-label="Blocks">
        {g.rows.map((r) => {
          const key = r.block.active_take_id ? takeKeys.get(r.block.active_take_id) : null;
          const takeSrc = key ? mediaUrl(key) : null;
          const live = r.job?.status === "queued" || r.job?.status === "running";
          const stopping = live && (!!r.job?.cancel_requested || (r.job ? canceling.has(r.job.id) : false));
          return (
            <li key={r.block.id} className={`er-row ${r.state}`} data-block={r.block.id}>
              <div className="er-media">
                {r.state === "running" && r.job ? <JobPreview job={r.job} />
                  : takeSrc ? <HoverTake src={takeSrc} />
                  : <div className="er-blank"><StateIcon s={r.state} /></div>}
              </div>
              <div className="er-body">
                <div className="er-head">
                  <b>Block {r.block.idx + 1}</b>
                  <span className={`er-state ${r.state}`}>
                    <StateIcon s={r.state} />
                    {stopping ? "Stopping"
                      : STATE_LABEL[r.state]}
                    {r.state === "running" ? <span className="num"> {r.pct}%</span> : null}
                  </span>
                  <span className="er-dur num">
                    {((r.block.t_end_ms - r.block.t_start_ms) / 1000).toFixed(1)}s
                  </span>
                </div>
                <BlockRefs plan={r.block.ref_plan ?? []} assets={refAssets} />
                {r.state === "running" && r.job?.progress_note && (
                  <span className="er-note">{r.job.progress_note}</span>
                )}
                {r.error && <span className="er-err">{r.error}</span>}
                <div className="er-acts">
                  <button type="button" className="ws-microbtn"
                          onClick={() => ws.openModal({ kind: "prompt", blockId: r.block.id })}>
                    <PenLine size={12} aria-hidden /> Change prompt
                  </button>
                  {(r.cancellable || stopping) && r.job && (
                    <button type="button" className="ws-microbtn" disabled={stopping}
                            onClick={() => void cancel(r)}>
                      <X size={12} aria-hidden /> {stopping ? "Stopping…" : "Cancel"}
                    </button>
                  )}
                  {(r.state === "canceled" || r.state === "planned") && (
                    <button type="button" className="ws-microbtn" disabled={starting.has(r.block.id)}
                            onClick={() => void render(r)}>
                      <Play size={12} aria-hidden /> {starting.has(r.block.id) ? "Queuing…" : "Render"}
                    </button>
                  )}
                  {r.job && isRetryable(r.job) && r.state === "failed" && (
                    <button type="button" className="ws-microbtn"
                            disabled={retrying(r.job.id) || retriedCount(r.job.id) > 0}
                            onClick={() => void retry(r.job!)}>
                      <RotateCcw size={12} aria-hidden />
                      {retriedCount(r.job.id) > 0 ? "Requeued" : retrying(r.job.id) ? "Retrying…" : "Retry"}
                    </button>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      </section>
      ))}
    </div>
  );
}

/** Chat mode's Render page: the progress part of the guide's Render step and
 *  nothing else — every block, its live frame, its take, change its prompt,
 *  stop it, retry it. Queueing the episode and its settings stay the guide's,
 *  which is where the empty page points. */
export function EpisodeRenderPage({ episode, projectId }: { episode: Episode; projectId: string }) {
  const nav = useNavigate();
  return (
    <div className="er-page">
      <EpisodeRenderList
        projectId={projectId}
        episodeId={episode.id}
        empty={<>
          Nothing is rendering yet. The blocks appear here once the episode is queued.{" "}
          <button type="button" className="ws-ghost"
                  onClick={() => nav(guideHref(projectId, episode.id, "render"))}>
            Queue it from the one-shot's Render step
          </button>
        </>}
      />
    </div>
  );
}

/** One line of the episode's render for Chat and Edit modes, while there is
 *  one to report: done of total, a bar segment per block, and the way to
 *  Chat mode's Render page where each block can be changed or stopped. */
export function RenderProgressStrip({ projectId, episodeId }: { projectId: string; episodeId: string }) {
  const nav = useNavigate();
  const { rows, summary } = useEpisodeRender(episodeId);
  // Shown while anything is still to happen, or a block failed with no take —
  // a finished render does not need a banner, a broken one does.
  if (!rows.length || !(summary.active || summary.failed > 0)) return null;
  return (
    <button type="button" className="er-strip" onClick={() => nav(renderPageHref(projectId, episodeId))}
            title="Open Render: each block, its progress, change its prompt or stop it">
      {summary.active ? <Loader2 size={13} className="ns-spin" aria-hidden /> : <AlertTriangle size={13} aria-hidden />}
      <span className="er-strip-label">{summary.active ? "Rendering the episode" : "Render needs you"}</span>
      <span className="er-strip-sum num">{summaryLine(summary)}</span>
      <span className="er-strip-bar" aria-hidden>
        {rows.map((r) => (
          <i key={r.block.id} className={r.state}
             style={r.state === "running" ? { ["--p" as string]: `${r.pct}%` } : undefined} />
        ))}
      </span>
      <span className="er-strip-go">Open Render</span>
    </button>
  );
}
