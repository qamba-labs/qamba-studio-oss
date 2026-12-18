// The storyboard while it is still being planned.
//
// A plan used to be a progress bar for minutes and then, all at once, a
// storyboard. The worker now publishes the plan as it stands at every phase
// (`payload.draft`, see src/lib/planDraft.ts), and this draws it: the scenes,
// their beats and first lines from the moment the writers' room is done, and
// the shot counts once the cinematographer has them. The departments column
// says who has the plan now. Used by the wizard's planning screen and the
// workspace's Brief page — one board, so the two cannot disagree.
import React from "react";
import { Check, Loader2 } from "lucide-react";
import {
  DEPARTMENTS, deptStates, draftSummary, draftedIn, readDraft, type PlanDraft,
} from "../../lib/planDraft";
import "../../styles/plan-draft.css";

export interface PlanJobLike {
  status: string;
  progress?: number | null;
  progress_note?: string | null;
  payload?: unknown;
}

/** The department list on its own, for a screen that has no room for scenes. */
export function PlanDepartments({ draft }: { draft: PlanDraft | null }) {
  const states = deptStates(draft?.phase ?? null);
  return (
    <ol className="pd-depts" aria-label="Who has the plan">
      {DEPARTMENTS.map((d, i) => (
        <li key={d.id} className={"pd-dept " + states[i]}
            aria-current={states[i] === "on" ? "step" : undefined}>
          {states[i] === "done" ? <Check size={14} aria-hidden />
            : states[i] === "on" ? <Loader2 size={14} className="ns-spin" aria-hidden />
            : <span className="pd-deptdot" aria-hidden />}
          <span>{d.label}</span>
        </li>
      ))}
    </ol>
  );
}

const sec = (ms: number | null) => (ms ? `${Math.round(ms / 1000)}s` : null);

export default function PlanDraftBoard({ job, note }: {
  job: PlanJobLike;
  /** a line under the departments (the worker's own progress note, when it
   *  says something the departments do not) */
  note?: string | null;
}) {
  const draft = readDraft(job.payload);
  const running = job.status === "running" || job.status === "queued";
  return (
    <div className="pd-board" aria-busy={running}>
      <aside className="pd-side">
        <PlanDepartments draft={draft} />
        {note && <p className="pd-note">{note}</p>}
        {job.progress != null && job.progress > 0 && (
          <div className="pd-bar" role="progressbar" aria-label="Planning"
               aria-valuenow={Math.round(job.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <i style={{ transform: `scaleX(${Math.min(1, job.progress)})` }} />
          </div>
        )}
      </aside>
      <section className="pd-main" aria-label="Draft storyboard">
        {!draft ? (
          <div className="pd-wait">
            <span className="pd-serif">The writers' room is drafting the scenes.</span>
            <span className="pd-quiet">
              {job.status === "queued"
                ? "Waiting for this computer's worker to pick it up."
                : "The board appears here as soon as the story is written, and fills in while the other departments work."}
            </span>
          </div>
        ) : (
          <>
            <header className="pd-head">
              <h3 className="pd-title pd-serif">{draft.title || "Untitled episode"}</h3>
              <span className="pd-meta num">
                {draftSummary(draft)}
                {draftedIn(draft.at_ms) && <> · draft at {draftedIn(draft.at_ms)}</>}
              </span>
            </header>
            <ol className="pd-scenes">
              {draft.scenes.map((s, i) => (
                <li key={s.slug} className="pd-scene">
                  <span className="pd-idx num">S{i + 1}</span>
                  <div className="pd-body">
                    <div className="pd-row">
                      <span className="pd-slug">{s.slug}</span>
                      {s.environment && <span className="pd-env">{s.environment}</span>}
                      <span className="pd-grow" />
                      <span className="pd-counts num">
                        {s.shots != null ? `${s.shots} shots` : `${s.beats} beats`}
                        {s.lines ? ` · ${s.lines} lines` : ""}
                        {sec(s.duration_ms) ? ` · ${sec(s.duration_ms)}` : ""}
                      </span>
                    </div>
                    {s.purpose && <p className="pd-purpose pd-serif">{s.purpose}</p>}
                    {s.first_line && <p className="pd-line">“{s.first_line}”</p>}
                  </div>
                </li>
              ))}
            </ol>
          </>
        )}
      </section>
    </div>
  );
}
