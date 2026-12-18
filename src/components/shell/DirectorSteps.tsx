// The step bar at the top of Chat mode's director column: Brief → Cast and
// world → Storyboard → Render → Finish.
//
// Every step is READ OFF THE PROJECT, never stored. A bar that remembered where
// a session "got to" would disagree with the episode the moment somebody
// deleted the storyboard or rendered a cut from another tab — and this bar sits
// above the conversation that is about exactly those things.
//
//   Brief        — the one-shot interview wrote a brief, or a storyboard exists
//   Cast & world — the project has bible entries
//   Storyboard   — the episode's newest storyboard has shots (beats)
//   Render       — every block of that storyboard holds a take
//   Finish       — a cut of the episode has been rendered
//
// The current step is the first one not done; everything after it is future.
import React from "react";
import { Check } from "lucide-react";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { supabase } from "../../lib/supabase";
import { storyboardsForEpisode, type BlockIndexRow, type ThreadSummary } from "../../lib/db/director";

export type StepId = "brief" | "cast" | "storyboard" | "render" | "finish";

export interface EpisodeStep {
  id: StepId;
  label: string;
  done: boolean;
}

export interface EpisodeSteps {
  steps: EpisodeStep[];
  /** the first step not done, or null when the episode is finished */
  current: StepId | null;
  /** "3 of 13 rendered" — the phone bar's right-hand count */
  note: string | null;
}

const LABELS: Record<StepId, string> = {
  brief: "Brief", cast: "Cast and world", storyboard: "Storyboard", render: "Render", finish: "Finish",
};
const ORDER: StepId[] = ["brief", "cast", "storyboard", "render", "finish"];

/** Pure: the facts in, the bar out. Exported for the `/ui/director` harness. */
export function stepsFrom(f: {
  brief: boolean; bible: number; beats: number; blocks: number; rendered: number; finished: boolean;
}): EpisodeSteps {
  const done: Record<StepId, boolean> = {
    brief: f.brief || f.beats > 0,
    cast: f.bible > 0,
    storyboard: f.beats > 0,
    render: f.blocks > 0 && f.rendered >= f.blocks,
    finish: f.finished,
  };
  const steps = ORDER.map((id) => ({ id, label: LABELS[id], done: done[id] }));
  const current = steps.find((s) => !s.done)?.id ?? null;
  const note = f.blocks > 0 ? `${f.rendered} of ${f.blocks} rendered` : null;
  return { steps, current, note };
}

/** The live facts behind the bar. `blockIndex` and `threads` are the dock's
 *  own live queries, passed in rather than fetched twice. */
export function useEpisodeSteps(
  projectId: string | null | undefined,
  episodeId: string | null | undefined,
  blockIndex: BlockIndexRow[] | null,
  threads: ThreadSummary[] | null,
): EpisodeSteps | null {
  const { data } = useLiveQuery(
    async () => {
      if (!projectId || !episodeId) return null;
      const [bible, boards, cuts] = await Promise.all([
        supabase.from("bible_entries").select("id", { count: "exact", head: true }).eq("project_id", projectId),
        storyboardsForEpisode(episodeId).catch(() => []),
        supabase.from("timelines").select("id,render_asset_id").eq("episode_id", episodeId),
      ]);
      let beats = 0;
      const sb = boards[0]?.id;
      if (sb) {
        const { data: scenes } = await supabase.from("scenes").select("id").eq("storyboard_id", sb);
        const ids = ((scenes ?? []) as { id: string }[]).map((s) => s.id);
        if (ids.length) {
          const { count } = await supabase.from("beats")
            .select("id", { count: "exact", head: true }).in("scene_id", ids);
          beats = count ?? 0;
        }
      }
      const finished = ((cuts.data ?? []) as { render_asset_id: string | null }[])
        .some((c) => !!c.render_asset_id);
      return { episodeId, bible: bible.count ?? 0, beats, finished };
    },
    ["bible_entries", "storyboards", "scenes", "beats", "timelines"],
    [projectId, episodeId], 1200);
  if (!projectId || !episodeId) return null;
  // Same provenance rule as the dock's block index: a result carried over from
  // the previous episode is a bar about somebody else's film.
  const mine = data?.episodeId === episodeId ? data : null;
  const blocks = blockIndex ?? [];
  // A stale block still HOLDS its take — the picture on screen is the one that
  // rendered — so it counts as rendered here, as it does everywhere else.
  const rendered = blocks.filter((b) => b.status === "generated" || b.status === "stale").length;
  const brief = (threads ?? []).some((t) => t.kind === "wizard" && !!t.brief && Object.keys(t.brief).length > 0);
  return stepsFrom({
    brief, bible: mine?.bible ?? 0, beats: mine?.beats ?? 0,
    blocks: blocks.length, rendered, finished: !!mine?.finished,
  });
}

/** The bar itself. `onStep` receives a step id; a step it does not handle is
 *  plain text. `extra` sits at the right end (the chat history controls). */
export function StepBar({ data, onStep, extra }: {
  data: EpisodeSteps | null;
  onStep?: (id: StepId) => void;
  extra?: React.ReactNode;
}) {
  const steps = data?.steps ?? stepsFrom({ brief: false, bible: 0, beats: 0, blocks: 0, rendered: 0, finished: false }).steps;
  const current = data ? data.current : null;
  const at = current ? steps.findIndex((s) => s.id === current) : steps.length - 1;
  return (
    <div className="qs-dk-steps">
      <ol className="qs-dk-steplist" aria-label="Progress">
        {steps.map((s, i) => {
          const state = s.done ? "done" : s.id === current ? "now" : "next";
          const body = (
            <>
              {state === "done" && <Check size={14} strokeWidth={2} aria-hidden className="ck" />}
              {state === "now" && <span className="qs-dk-dot" aria-hidden />}
              {s.label}
            </>
          );
          return (
            <React.Fragment key={s.id}>
              {i > 0 && <li aria-hidden className="qs-dk-stepline" />}
              <li className={`qs-dk-step ${state}`} aria-current={state === "now" ? "step" : undefined}>
                {onStep ? (
                  <button type="button" onClick={() => onStep(s.id)}
                          title={STEP_TIPS[s.id]}
                          aria-label={`${s.label}${state === "done" ? ", done" : state === "now" ? ", current step" : ""}`}>
                    {body}
                  </button>
                ) : <span>{body}</span>}
              </li>
            </React.Fragment>
          );
        })}
      </ol>
      {/* The phone's one-line version of the same facts (PhoneChat). */}
      <div className="qs-dk-stepphone" aria-hidden>
        <span className="qs-dk-dot" />
        <span className="qs-dk-spt">
          {current ? `Step ${at + 1} of ${steps.length}, ${steps[at].label}` : "Finished"}
        </span>
        {data?.note && <span className="qs-dk-spn">{data.note}</span>}
      </div>
      {extra && <div className="qs-dk-stepextra">{extra}</div>}
    </div>
  );
}

const STEP_TIPS: Record<StepId, string> = {
  brief: "Open the brief",
  cast: "Open the cast and world",
  storyboard: "Open the storyboard",
  render: "How this episode renders",
  finish: "Watch the cut",
};
