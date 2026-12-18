// The draft board a plan publishes while it is still being written.
//
// `plan_storyboard` publishes `payload.draft` onto its own job row at each
// phase of the pipeline (worker/storyplan.py `draft_outline`, DRAFT_PHASES).
// The scenes, beats, cast and places exist from the writer on — every later
// department refines them rather than replacing them — so a board you can read
// arrives in the time the writers' room takes, and the rest of the plan fills
// in underneath it. Pure: no React, no database; `planDraft.test.ts` pins it,
// and `worker/tests/test_plan_parallel.py` pins the phase list against the
// worker's.

/** Mirrors `storyplan.DRAFT_PHASES`, in order. */
export const DRAFT_PHASES = ["story", "cast", "dialogue", "camera", "planned"] as const;
export type DraftPhase = (typeof DRAFT_PHASES)[number];

export interface DraftScene {
  slug: string;
  purpose: string | null;
  type: string | null;
  environment: string | null;
  cast: string[];
  duration_ms: number | null;
  beats: number;
  lines: number;
  /** null until the cinematographer has run: "no shots yet", not "zero shots" */
  shots: number | null;
  first_line: string | null;
  beat_labels: string[];
}

export interface PlanDraft {
  v: 1;
  phase: DraftPhase;
  /** milliseconds since the plan started, when this draft was published */
  at_ms: number | null;
  parallel: number | null;
  title: string | null;
  characters: string[];
  places: string[];
  scenes: DraftScene[];
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The draft on a plan job's payload, or null. Reads defensively: the row is
 *  written by whichever worker build claimed the job, and a board that throws
 *  on an unexpected shape takes the planning screen with it. */
export function readDraft(payload: unknown): PlanDraft | null {
  const d = (payload as { draft?: unknown } | null | undefined)?.draft as Record<string, unknown> | undefined;
  if (!d || typeof d !== "object" || d.v !== 1 || !Array.isArray(d.scenes)) return null;
  const phase = (DRAFT_PHASES as readonly string[]).includes(d.phase as string)
    ? (d.phase as DraftPhase) : "story";
  const scenes: DraftScene[] = [];
  for (const raw of d.scenes as unknown[]) {
    const s = raw as Record<string, unknown>;
    if (!s || typeof s !== "object" || !str(s.slug)) continue;
    scenes.push({
      slug: str(s.slug)!,
      purpose: str(s.purpose),
      type: str(s.type),
      environment: str(s.environment),
      cast: strs(s.cast),
      duration_ms: num(s.duration_ms),
      beats: num(s.beats) ?? 0,
      lines: num(s.lines) ?? 0,
      shots: num(s.shots),
      first_line: str(s.first_line),
      beat_labels: strs(s.beat_labels),
    });
  }
  return {
    v: 1, phase,
    at_ms: num(d.at_ms),
    parallel: num(d.parallel),
    title: str(d.title),
    characters: strs(d.characters),
    places: strs(d.places),
    scenes,
  };
}

/** Who has the plan. Each department is DONE once its phase has been
 *  published; the one after the newest phase is working. Production — the
 *  bible rows, the voices, the line timing, the references — happens after
 *  the last phase and is only ever "working" here, because the plan job
 *  finishing is what ends it. */
export const DEPARTMENTS: { id: string; label: string; doneAt: DraftPhase | null }[] = [
  { id: "writer", label: "Writers' room", doneAt: "story" },
  { id: "editor", label: "Story editor and cast", doneAt: "cast" },
  { id: "dialogue", label: "Dialogue and blocking", doneAt: "dialogue" },
  { id: "camera", label: "Cinematographer", doneAt: "camera" },
  { id: "finish", label: "Choreography and score", doneAt: "planned" },
  { id: "production", label: "Production: voices, timing, references", doneAt: null },
];

export type DeptState = "done" | "on" | "wait";

export function deptStates(phase: DraftPhase | null): DeptState[] {
  const at = phase ? DRAFT_PHASES.indexOf(phase) : -1;
  return DEPARTMENTS.map((d, i) => {
    const doneIdx = d.doneAt ? DRAFT_PHASES.indexOf(d.doneAt) : Infinity;
    if (doneIdx <= at) return "done";
    return i === at + 1 ? "on" : "wait";
  });
}

/** "3 scenes · 9 beats · 14 lines · 2 characters · 2 places" (and shots once
 *  the cinematographer has them). */
export function draftSummary(d: PlanDraft): string {
  const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const beats = d.scenes.reduce((a, s) => a + s.beats, 0);
  const lines = d.scenes.reduce((a, s) => a + s.lines, 0);
  const shots = d.scenes.every((s) => s.shots != null)
    ? d.scenes.reduce((a, s) => a + (s.shots ?? 0), 0) : null;
  return [
    n(d.scenes.length, "scene"),
    shots != null ? n(shots, "shot") : n(beats, "beat"),
    ...(lines ? [n(lines, "line")] : []),
    n(d.characters.length, "character"),
    n(d.places.length, "place"),
  ].join(" · ");
}

/** "drafted in 48s" / "drafted in 2m 05s" — when the first readable board
 *  landed, measured on the plan's own clock. */
export function draftedIn(ms: number | null): string | null {
  if (ms == null || ms < 0) return null;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}
