import React, { useState } from "react";
import { Link } from "react-router-dom";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { cancelJob } from "../../lib/db/jobs";
import { supabase } from "../../lib/supabase";
import type { GenerationBlock, Job } from "../../lib/db/types";
import { displayBlockStatus } from "../../lib/staleBlocks";

const active = (job: Job) => job.status === "queued" || job.status === "running";

export default function WizardRenderProgress({ projectId, episodeId, storyboardId,
  launchJobId, onClose }: {
  projectId: string; episodeId: string; storyboardId: string;
  launchJobId: string; onClose: () => void;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingCancel, setPendingCancel] = useState<string | null>(null);
  const { data: launch, error: jobsError, loading: launchLoading, reload: reloadJobs } = useLiveQuery(async () => {
    const { data, error } = await supabase.from("jobs").select("*")
      .eq("id", launchJobId).maybeSingle();
    if (error) throw error;
    return data as Job | null;
  }, ["jobs"], [launchJobId]);
  const { data: blocks, error: blocksError, reload: reloadBlocks } = useLiveQuery(async () => {
    const { data, error } = await supabase.from("generation_blocks").select("*")
      .eq("storyboard_id", storyboardId).order("idx");
    if (error) throw error;
    return (data ?? []) as GenerationBlock[];
  }, ["generation_blocks"], [storyboardId]);
  // Count what the rows SAY, or "1 of 6 generated" sits over two rows reading
  // "generated" (a stale block with its take still has that take).
  const generated = blocks?.filter((b) => displayBlockStatus(b.status, !!b.active_take_id) === "generated").length ?? 0;
  const failed = blocks?.filter((b) => b.status === "failed").length ?? 0;
  const error = jobsError ?? blocksError;

  const requestCancel = async (job: Job) => {
    setPendingCancel(job.id);
    setNotice(null);
    try { await cancelJob(job.id); await reloadJobs(); }
    catch (e) { setNotice(`Could not cancel ${job.kind}: ${(e as Error).message}`); }
    finally { setPendingCancel(null); }
  };

  return (
    <section className="wz-progress" aria-labelledby="wz-progress-title">
      <div className="wz-progress-head">
        <div>
          <span className="ws-mlabel">Render progress</span>
          <h2 id="wz-progress-title">Episode render</h2>
          <p>Completed blocks remain in the storyboard and library if another job fails.</p>
        </div>
        <button type="button" className="ws-ghost" onClick={onClose}>Close</button>
      </div>
      {error ? (
        <div role="alert" className="wz-review-error">
          Could not load progress: {error.message}.{" "}
          <button type="button" className="ws-ghost" onClick={() => { void reloadJobs(); void reloadBlocks(); }}>Try again</button>
        </div>
      ) : !launch && !launchLoading ? (
        <div role="alert" className="wz-review-error">Launch job not found. Open the storyboard to inspect saved blocks.</div>
      ) : !launch || !blocks ? (
        <p role="status">Loading render progress…</p>
      ) : (
        <>
          <p className="wz-progress-count" role="status">
            {blocks.length ? `${generated} of ${blocks.length} blocks generated` : "Preparing blocks"}
            {failed > 0 ? ` · ${failed} failed` : ""}
          </p>
          <div className="wz-progress-blocks" aria-label="Block progress">
            {blocks.map((block) => {
              // `stale` is never shown to people (lib/staleBlocks): the take on
              // a stale block is fine, only the plan moved on.
              const st = displayBlockStatus(block.status, !!block.active_take_id);
              return (
                <span key={block.id} className={`wz-progress-block ${st}`}>
                  Block {block.idx + 1}: {st}
                </span>
              );
            })}
          </div>
          {notice && <p role="status" className="wz-progress-notice">{notice}</p>}
          {launch?.status === "error" && <p role="alert" className="wz-progress-notice">
            The launch failed before the render could finish. Open the storyboard to inspect saved outputs before starting another launch.
          </p>}
          <div className="wz-progress-jobs">
              <div className="wz-progress-job">
                <div>
                  <b>Launch render</b>
                  <span>{launch.cancel_requested ? "Cancellation requested" : launch.status}
                    {launch.progress_note ? ` · ${launch.progress_note}` : ""}</span>
                  {launch.status === "error" && launch.error_msg && <span>{launch.error_msg}</span>}
                </div>
                {active(launch) && <button type="button" className="ws-ghost"
                  disabled={pendingCancel === launch.id || !!launch.cancel_requested}
                  onClick={() => void requestCancel(launch)}>
                  {pendingCancel === launch.id || launch.cancel_requested ? "Stopping…" : "Cancel launch"}
                </button>}
              </div>
          </div>
          <p>Manage individual block jobs in the queue. Each Cancel or Retry there names the exact job; completed blocks stay saved.</p>
          <Link className="ws-primary" to={`/project/${projectId}/ep/${episodeId}/storyboard`}
                onClick={onClose}>Open storyboard</Link>
        </>
      )}
    </section>
  );
}
