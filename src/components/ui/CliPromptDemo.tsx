// The paste-into-CLI note, for /ui/cliprompt.
//
// The real button lives on Prompt & references, which needs a signed-in
// project and a block. What needs a look here is the note itself: it has to
// open above the footer buttons, stay readable, and carry the shot, the file
// paths and the output path. This uses the same sheet and the same builder.
// It queues nothing and reads nothing.
import React, { useState } from "react";
import { Terminal } from "lucide-react";
import ModalShell from "../modals/ModalShell";
import CliPromptSheet from "./CliPromptSheet";
import { cliManualPrompt } from "../../lib/grokCli";

const SAMPLE = cliManualPrompt({
  prompt: "She pauses at the gate, then looks up.",
  change: "Push in slower, hold two beats at the gate before she looks up.",
  seconds: 10.8,
  width: 576,
  height: 1024,
  outputPath: "/Users/me/Qamba/proj/media/manual/b1-take-1.mp4",
  files: [
    { slot: "image", role: "character", label: "cat", path: "/Users/me/Qamba/proj/media/images/cat.png" },
    { slot: "image", role: "character", label: "elder", path: "/Users/me/Qamba/proj/media/images/elder.png" },
    { slot: "image", role: "environment", label: "road", path: "/Users/me/Qamba/proj/media/images/road.png" },
    { slot: "first_frame", role: "start frame", label: "gate", path: "/Users/me/Qamba/proj/media/images/gate.jpg" },
  ],
});

export default function CliPromptDemo() {
  const [text, setText] = useState<string | null>(null);
  const [note, setNote] = useState("");
  return (
    <ModalShell
      width={1040} maxH={720} tall
      icon={<Terminal size={16} />}
      title="Prompt & references"
      context="b1 · 10.8s · Grok CLI · Video · r2v"
      onClose={() => undefined}
      footer={
        <div className="pr-foot">
          {text && (
            <CliPromptSheet
              text={text}
              onHide={() => setText(null)}
              onCopied={(ok) => setNote(ok ? "CLI prompt copied." : "Clipboard blocked — the text is selected.")}
            />
          )}
          <div className="pr-foot-row">
            <span className="sum">4 refs · new seed · 576×1024</span>
            {note && <span className="mono" style={{ fontSize: 12 }}>{note}</span>}
            <button
              type="button"
              className="ws-ghost"
              onClick={() => setText(SAMPLE)}
              style={{ display: "flex", alignItems: "center", gap: 6 }}
            >
              <Terminal size={14} /> CLI prompt
            </button>
            <button type="button" className="ws-primary">Regenerate as take 1</button>
          </div>
        </div>
      }
    >
      <p style={{ margin: 0, color: "var(--mid)", fontSize: 13, lineHeight: 1.5 }}>
        The button is the one on a Grok CLI model. Opening it shows the note; it does not start a render.
      </p>
    </ModalShell>
  );
}
