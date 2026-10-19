// Faithful / Creative, beside the enhance button (A11 Change 3).
//
// Shown only where the rewrite is an H3 video PROMPT, because that is the one
// rewrite the contract checks (director/enhance_contract.js): faithful adds no
// dialogue and the check rejects an invented line; creative may write
// supporting lines within a word budget computed from the clip. Anywhere else
// the switch would be a control that changes nothing, so the caller hides it.

export type Writing = "faithful" | "creative";

const KEY = "qamba.enhance.writing";

const TIPS: Record<Writing, string> = {
  faithful: "Sharpen what you wrote. Quoted lines stay word for word and no dialogue is added.",
  creative: "Treat the prompt as a brief: the rewrite may develop the action and the camera, and "
    + "write supporting dialogue within what the clip can hold. Quoted lines stay word for word; "
    + "a silent prompt stays silent.",
};

/** The mode this machine last used. A per-viewer convenience, so browser
 *  storage is enough — and it may be unavailable, in which case: faithful. */
export function rememberedWriting(): Writing {
  try {
    return localStorage.getItem(KEY) === "creative" ? "creative" : "faithful";
  } catch {
    return "faithful";
  }
}

export function rememberWriting(w: Writing) {
  try { localStorage.setItem(KEY, w); } catch { /* storage blocked: session only */ }
}

export function WritingSwitch({ value, onChange, disabled }: {
  value: Writing; onChange: (w: Writing) => void; disabled?: boolean;
}) {
  return (
    <div className="ws-writing" role="radiogroup" aria-label="How the rewrite treats your prompt">
      {(["faithful", "creative"] as const).map((m) => (
        <button key={m} type="button" role="radio" aria-checked={value === m}
                className={"ws-writing-opt" + (value === m ? " on" : "")}
                disabled={disabled} title={TIPS[m]}
                onClick={() => { rememberWriting(m); onChange(m); }}>
          {m === "faithful" ? "Faithful" : "Creative"}
        </button>
      ))}
    </div>
  );
}
