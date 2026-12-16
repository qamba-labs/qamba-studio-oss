// The dialogue-mode choice, as Project Settings and the one-shot wizard both
// show it. One component so the two surfaces cannot word or order the four
// modes differently — the table itself is lib/dialogueMode.ts, pinned against
// the worker that resolves it.
//
// Styled with the wizard's own radio cards (.wz-card / .wz-radio in
// workspace.css): the step-4 model pickers already teach that shape, and the
// settings modal is the same decision made for a whole project.
import React from "react";
import {
  DIALOGUE_FREE_NOTE, DIALOGUE_MODES, normalizeDialogueMode, type DialogueMode,
} from "../../lib/dialogueMode";

export default function DialogueModePicker({ value, onPick, disabled, note = true }: {
  value: DialogueMode | string | null | undefined;
  onPick: (mode: DialogueMode) => void;
  disabled?: boolean;
  /** the "shots without dialogue keep their own sound" line under the cards */
  note?: boolean;
}) {
  const on = normalizeDialogueMode(value);
  return (
    <div role="radiogroup" aria-label="How dialogue is made"
         style={{ display: "flex", flexDirection: "column", gap: 7 }}>
      {DIALOGUE_MODES.map((d) => {
        const sel = d.id === on;
        const pick = () => { if (!disabled && !sel) onPick(d.id); };
        return (
          <div key={d.id} role="radio" aria-checked={sel} tabIndex={disabled ? -1 : 0}
               data-mode={d.id}
               className={"wz-card" + (sel ? " on" : "") + (disabled ? " off" : "")}
               onClick={pick}
               onKeyDown={(e) => {
                 if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); }
               }}>
            <span className="wz-radio">{sel && <i />}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span className="wz-name">
                <b style={{ fontSize: 13 }}>{d.label}</b>
                {d.id === DIALOGUE_MODES[0].id && (
                  <span style={{ color: "var(--st-generated-ink)", font: "600 10.5px/1 var(--font-mono)" }}>
                    recommended
                  </span>
                )}
              </span>
              <span className="wz-blurb" style={{ fontSize: 12 }}>{d.hint}</span>
            </span>
          </div>
        );
      })}
      {note && (
        <span style={{ fontSize: 11.5, lineHeight: 1.5, color: "var(--low)" }}>
          {DIALOGUE_FREE_NOTE}
        </span>
      )}
    </div>
  );
}
