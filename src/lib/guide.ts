// The guided path through an episode, as workspace routes.
//
// One-shot used to be a modal: a second app laid over the workspace, with its
// own header, its own step bar and its own idea of where you were. It is the
// workspace's GUIDE now — `/project/:pid/ep/:eid/guide/:step` — so a step is a
// place a link, a reload and the back button all agree on, and the same step
// tabs head the guide and Chat mode's pane. This module is the vocabulary:
// which steps exist, how a step maps to a route and back, and what the guide
// strip says about the step you are on. Pure, so `guide.test.ts` can pin it.

export const GUIDE_STEPS = ["brief", "cast", "storyboard", "render"] as const;
export type GuideStep = (typeof GUIDE_STEPS)[number];

export const STEP_LABEL: Record<GuideStep, string> = {
  brief: "Brief", cast: "Cast and world", storyboard: "Storyboard", render: "Render",
};

/** 1-based, the way the wizard counts and the strip says it. */
export function stepNumber(s: GuideStep): 1 | 2 | 3 | 4 {
  return (GUIDE_STEPS.indexOf(s) + 1) as 1 | 2 | 3 | 4;
}

export function stepAt(n: number): GuideStep {
  return GUIDE_STEPS[Math.max(1, Math.min(4, Math.round(n))) - 1];
}

/** A route param back to a step; anything else is "no step named", which the
 *  page answers with whatever the saved session says. */
export function stepFromParam(p: string | null | undefined): GuideStep | null {
  return (GUIDE_STEPS as readonly string[]).includes(p ?? "") ? (p as GuideStep) : null;
}

/** The guide's URL. Without an episode id it is the project's own guide, which
 *  the shell resolves to the main episode the way `/project/:pid` does. */
export function guideHref(pid: string, eid?: string | null, step?: GuideStep | null): string {
  const root = eid ? `/project/${pid}/ep/${eid}/guide` : `/project/${pid}/guide`;
  return step ? `${root}/${step}` : root;
}

/** Where a tab in the episode's tab row goes. The four steps are the guide's;
 *  Watch and Library are Chat mode's own pages either way. */
export type TabTarget = GuideStep | "watch" | "library";
export const TAB_ORDER: TabTarget[] = ["brief", "cast", "storyboard", "render", "watch", "library"];
export const TAB_LABEL: Record<TabTarget, string> = {
  ...STEP_LABEL, watch: "Watch the cut", library: "Library",
};

/** Chat mode's pane is the same tab row. Brief exists only in the guide; Cast,
 *  Storyboard and Render are Chat mode pages there, because those are where an
 *  episode is worked on once it exists (the guide's steps are for getting it
 *  there). Render in Chat mode is the blocks' progress only: queueing the
 *  episode, and its settings, stay the guide's Render step. */
export function chatTabHref(base: string, pid: string, eid: string, t: TabTarget): string {
  if (t === "brief") return guideHref(pid, eid, t);
  return `${base}/${t === "cast" ? "bible" : t}`;
}

/** Chat mode's Render page: the episode's block-by-block render progress. */
export function renderPageHref(pid: string, eid: string): string {
  return `/project/${pid}/ep/${eid}/render`;
}

/** The guide's own tab row: every step stays in the guide; Watch and Library
 *  leave for Chat mode. */
export function guideTabHref(pid: string, eid: string | null | undefined, t: TabTarget): string {
  if (t === "watch" || t === "library") {
    return eid ? `/project/${pid}/ep/${eid}/${t}` : `/project/${pid}`;
  }
  return guideHref(pid, eid, t);
}

export type GuideTone = "needs" | "working" | "done" | "blocked";

export interface GuideFacts {
  step: GuideStep;
  /** the plan job: none queued yet, queued or running, stopped, or done */
  plan: "none" | "running" | "stopped" | "done";
  /** a "new version" re-plan is running */
  replanning?: boolean;
  /** the brief has what the planner needs (the wizard's readiness rule) */
  briefReady?: boolean;
  /** the episode has been queued for render */
  queued?: boolean;
}

/** What the strip under the tabs says: whose move it is, and what the step
 *  wants. Phrased for the person, never the pipeline. */
export function guideStatus(f: GuideFacts): { tone: GuideTone; label: string; hint: string } {
  const n = stepNumber(f.step);
  const at = `Step ${n} of 4`;
  if (f.plan === "stopped" && f.step !== "brief") {
    return { tone: "blocked", label: `${at} · stopped`, hint: "Planning stopped before the storyboard was written. Plan again from the brief." };
  }
  switch (f.step) {
    case "brief":
      if (f.plan === "running") return { tone: "working", label: `${at} · planning`, hint: "The studio is writing it. The board fills in as each department finishes." };
      if (f.plan === "stopped") return { tone: "blocked", label: `${at} · stopped`, hint: "Planning stopped. The brief is intact; plan again when ready." };
      if (f.plan === "done") return { tone: "done", label: `${at} · done`, hint: "The storyboard is planned. The brief is kept with it." };
      return f.briefReady
        ? { tone: "needs", label: `${at} · ready`, hint: "The brief has what the planner needs. Plan the storyboard, or keep talking." }
        : { tone: "needs", label: `${at} · needs you`, hint: "Tell the director what happens. The brief fills in as you talk." };
    case "cast":
      if (f.plan !== "done") return { tone: "working", label: `${at} · planning`, hint: "The studio is writing it. The draft board below fills in as each department finishes." };
      return { tone: "needs", label: `${at} · needs you`, hint: "Check the people and places, draw their sheets, then continue." };
    case "storyboard":
      if (f.replanning) return { tone: "working", label: `${at} · new version`, hint: "A new version is being written. This one stays until it lands." };
      if (f.plan !== "done") return { tone: "working", label: `${at} · planning`, hint: "The storyboard appears when the plan lands." };
      return { tone: "needs", label: `${at} · needs you`, hint: "Read it, change anything, then pick how it renders." };
    case "render":
      if (f.queued) return { tone: "done", label: `${at} · queued`, hint: "The episode is rendering. Watch the cut as blocks land." };
      if (f.plan !== "done") return { tone: "working", label: `${at} · planning`, hint: "Render settings open once the storyboard is planned." };
      return { tone: "needs", label: `${at} · needs you`, hint: "Pick the models and resolution, then queue the episode." };
  }
}
