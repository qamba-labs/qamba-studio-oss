import React, { useState } from "react";
import { Link } from "react-router-dom";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { cancelJob } from "../../lib/db/jobs";
import { supabase } from "../../lib/supabase";
import type { Job } from "../../lib/db/types";
import { EpisodeRenderList } from "../shell/EpisodeRender";

const active = (job: Job) => job.status === "queued" || job.status === "running";

/** The guide's Render step once the episode is queued. The blocks are the
 *  subject (EpisodeRenderList: progress, the take, change the prompt, cancel);
 *  the launch job itself is only shown while it is still planning the blocks,
 *  or if it failed, because that is the one state the block list cannot show. */
export default function WizardRenderProgress({ projectId, episodeId, storyboardId, launchJobId }: {
  projectId: string; episodeId: string; storyboardId: string;
  /** the `launch_render` job, when this screen queued it; a reopened session
   *  has none in memory and goes straight to the blocks */
  launchJobId?: string | null;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingCancel, setPendingCancel] = useState(false);
  const { data: launch, reload } = useLiveQuery(async () => {
    if (!launchJobId) return null;
    const { data } = await supabase.from("jobs").select("*").eq("id", launchJobId).maybeSingle();
    return data as Job | null;
  }, ["jobs"], [launchJobId]);

  const cancelLaunch = async (job: Job) => {
    setPendingCancel(true); setNotice(null);
    try { await cancelJob(job.id); await reload(); }
    catch (e) { setNotice(`Could not cancel the launch: ${(e as Error).message}`); }
    finally { setPendingCancel(false); }
  };

  return (
    <section className="wz-progress" aria-label="Episode render">
      {launch && (active(launch) || launch.status === "error") && (
        <div className="wz-progress-job">
          <div>
            <b>Planning the blocks</b>
            <span>{launch.cancel_requested ? "Cancellation requested" : launch.status}
              {launch.progress_note ? ` · ${launch.progress_note}` : ""}</span>
            {launch.status === "error" && launch.error_msg && <span>{launch.error_msg}</span>}
          </div>
          {active(launch) && (
            <button type="button" className="ws-ghost"
                    disabled={pendingCancel || !!launch.cancel_requested}
                    onClick={() => void cancelLaunch(launch)}>
              {pendingCancel || launch.cancel_requested ? "Stopping…" : "Cancel launch"}
            </button>
          )}
        </div>
      )}
      {notice && <p role="status" className="wz-progress-notice">{notice}</p>}
      <EpisodeRenderList projectId={projectId} episodeId={episodeId} storyboardId={storyboardId} />
      <p className="wz-progress-foot">
        Finished blocks stay on the storyboard and in the library whatever happens to the rest.{" "}
        <Link to={`/project/${projectId}/ep/${episodeId}/storyboard`}>Open the storyboard</Link>
      </p>
    </section>
  );
}
