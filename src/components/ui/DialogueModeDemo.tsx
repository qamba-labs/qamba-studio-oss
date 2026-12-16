// The dialogue-mode picker, for /ui/dialogue.
//
// Both real surfaces are behind a sign-in: Project Settings needs a project,
// and the wizard's step 4 needs an interview and a plan on top. What needs a
// picture here is small and worth checking anyway — four radio cards whose
// hint text has to stay readable at the wizard's half-width column as well as
// the settings modal's full width, and the one-click move between them. Each
// copy also prints the block flags its pick would stamp, i.e. exactly what
// `launch_render` receives. It queues nothing and reads nothing.
import React, { useState } from "react";
import DialogueModePicker from "./DialogueModePicker";
import {
  DIALOGUE_MODE_DEFAULT, dialogueModeParams, type DialogueMode,
} from "../../lib/dialogueMode";

function Copy({ title, width }: { title: string; width: number }) {
  const [mode, setMode] = useState<DialogueMode>(DIALOGUE_MODE_DEFAULT);
  return (
    <div className="ws-card" data-copy={title}
         style={{ width, display: "flex", flexDirection: "column", gap: 10 }}>
      <span style={{ fontSize: 14, fontWeight: 600 }}>{title}</span>
      <DialogueModePicker value={mode} onPick={setMode} />
      <code className="mono" data-flags style={{ fontSize: 11, color: "var(--mid)" }}>
        {JSON.stringify(dialogueModeParams(mode))}
      </code>
    </div>
  );
}

export default function DialogueModeDemo() {
  return (
    <div style={{ display: "flex", gap: 24, alignItems: "flex-start", flexWrap: "wrap" }}>
      <Copy title="Project settings · Dialogue" width={620} />
      <Copy title="Wizard step 4 · Dialogue" width={330} />
    </div>
  );
}
