// /ui/plandraft — the draft board at each phase of a plan, with no plan
// running. `?phase=` none | story | cast | dialogue | camera | planned.
import React from "react";
import PlanDraftBoard from "./PlanDraftBoard";
import { DRAFT_PHASES, type DraftPhase } from "../../lib/planDraft";

const SCENES = [
  { slug: "COLD_OPEN", purpose: "Priya finds the shop already open at 3am, and the lights are on in the back.",
    type: "dialogue", environment: "Night Counter", cast: ["Priya", "Dennis"], beats: 3, lines: 4,
    first_line: "Priya: You never lock it, do you." },
  { slug: "THE_LEDGER", purpose: "Dennis reads the ledger aloud and the numbers stop adding up.",
    type: "dialogue", environment: "Back Office", cast: ["Dennis", "Priya"], beats: 4, lines: 6,
    first_line: "Dennis: Forty-one sales. On a Tuesday." },
  { slug: "ROOF_CHASE", purpose: "Someone runs across the rooftops with the cash box; Priya follows.",
    type: "action", environment: "Rooftops", cast: ["Priya", "The Runner"], beats: 5, lines: 1,
    first_line: "Priya: Drop it!" },
];

export default function PlanDraftDemo() {
  const want = new URLSearchParams(window.location.search).get("phase");
  const phase = (DRAFT_PHASES as readonly string[]).includes(want ?? "") ? (want as DraftPhase) : null;
  const shot = phase === "camera" || phase === "planned";
  const draft = phase && {
    v: 1, phase, at_ms: 41_000, parallel: 4, title: "The Night Counter",
    characters: ["Priya", "Dennis", "The Runner"], places: ["Night Counter", "Back Office", "Rooftops"],
    scenes: SCENES.map((s, i) => ({ ...s, duration_ms: shot ? 14_000 + i * 3000 : null,
                                    shots: shot ? s.beats + 2 : null, beat_labels: [] })),
  };
  return (
    <div className="ws qs-app" style={{ minHeight: "100vh", padding: 32, background: "var(--bg)" }}>
      <PlanDraftBoard
        job={{ status: phase ? "running" : "queued", progress: phase ? 0.2 + DRAFT_PHASES.indexOf(phase) * 0.08 : 0,
               payload: draft ? { draft } : {} }}
        note={phase === "dialogue" ? "Voice of Dennis: 3 line(s) rewritten" : null} />
    </div>
  );
}
