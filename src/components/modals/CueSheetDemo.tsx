// `/ui/cuesheet` — the cue sheet editor against a real derivation.
//
// The fixture is `worker/cue_sheet.derive` run over the first eight scenes of
// the COSTU stress-test episode's own script, so what is reviewed here is what
// the worker actually produces: a music cue per scene (intensity 0 is a
// deliberate silence cue), an ambience cue where the location has a sound, the
// statuses and policies as derived. Edits go through the same golden-pinned
// `applyCuePatch` the app uses, into page state; nothing queues and nothing is
// written — `enqueue` and `saveSheet` are seams, because a review screen must
// not be able to spend GPU time or rewrite a storyboard by being opened.
import React, { useRef, useState } from "react";
import CueSheetModal from "./CueSheetModal";
import FIXTURE from "./__fixtures__/cue_sheet_undertow.json";
import type { CueSheet } from "../../lib/cueSheet";

export default function CueSheetDemo() {
  // A REF, not state, is what the loader reads: useLiveQuery keeps the loader
  // it was first handed, so a closure over state would reload the fixture it
  // started with and every edit would appear to do nothing.
  const sheetRef = useRef<CueSheet>(FIXTURE as CueSheet);
  const [, bump] = useState(0);
  const [queued, setQueued] = useState<string[]>([]);
  return (
    <>
      <CueSheetModal
        storyboardId="demo-storyboard" episodeId="demo-episode" onClose={() => {}}
        seams={{
          load: async () => ({ sheet: sheetRef.current, score: { themes: sheetRef.current.themes },
                               jobs: [], timelines: [{ id: "demo-cut", name: "Main" }] }),
          enqueue: async (p) => setQueued((q) => [...q, String(p.op)]),
          saveSheet: async (s) => { sheetRef.current = s; bump((n) => n + 1); },
        }} />
      {queued.length > 0 && (
        <div data-testid="queued" className="mono"
             style={{ position: "fixed", left: 12, bottom: 36, fontSize: 11, color: "var(--blue-soft)", zIndex: 400 }}>
          would queue: {queued.join(", ")}
        </div>)}
    </>
  );
}
