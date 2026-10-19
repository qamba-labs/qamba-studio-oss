// How a project's DIALOGUE reaches the picture — the one setting Project
// Settings and the one-shot wizard choose. Twin of worker/dialogue_mode.py,
// which resolves it at launch for every path that names none (the director,
// the storyboard page); pinned against it by dialogueMode.test.ts, because a
// mode one side offers and the other maps differently is a render that
// silently comes back on a path nobody picked.
//
// Measured on six speaking blocks of Undertow EP01 (eval/dlg, 8 scripted
// lines): the lock plays 8/8 lines exactly, in the character's own voice; the
// two paths where the video model generates the sound got 4/8 and 3/8 right.
// The lock's cost was the room — between the lines only a quiet room tone —
// which the default puts back with a voice-stripped MMAudio bed (eval/sfx).
// A shot with no dialogue is never locked, so it keeps the video model's own
// sound whatever is chosen here.

export type DialogueMode = "locked_fx" | "locked" | "track" | "ref";

export interface DialogueModeDef {
  id: DialogueMode;
  /** the choice, as a picker row names it */
  label: string;
  /** what you get, in a sentence or two */
  hint: string;
  /** the block flags `launch_render` stamps — `_BLOCK_FLAGS` names */
  params: Record<string, string>;
}

export const DIALOGUE_MODE_DEFAULT: DialogueMode = "locked_fx";

/** In the order the pickers list them, best first. */
export const DIALOGUE_MODES: DialogueModeDef[] = [
  {
    id: "locked_fx",
    label: "Recorded voices + effects",
    hint: "Every line plays exactly as recorded, in the character's own voice. A room and "
        + "sound effects are generated from the picture and laid underneath, with any "
        + "voices the effects model invents removed first.",
    params: { dialogue_audio: "locked", dialogue_bed: "mmaudio" },
  },
  {
    id: "locked",
    label: "Recorded voices only",
    hint: "Every line plays exactly as recorded. Between the lines there is only a quiet "
        + "room tone — no effects.",
    params: { dialogue_audio: "locked" },
  },
  {
    id: "track",
    label: "Generated from a guide track",
    hint: "The video model re-performs the recording and makes its own room and effects. "
        + "Livelier sound, but lines can come out wrong or with invented words — about "
        + "half were right in our test.",
    params: { dialogue_audio: "track" },
  },
  {
    id: "ref",
    label: "Generated from each line",
    hint: "The same, with each recorded line given separately. The studio's behaviour "
        + "before this setting existed; the least exact of the four in our test.",
    params: { dialogue_audio: "ref" },
  },
];

/** One sentence every surface says beside the picker. */
export const DIALOGUE_FREE_NOTE =
  "Shots without dialogue always keep the video model's own sound.";

/** A known mode, or the default — a typo in a stored row must not change how
 *  dialogue renders. */
export function normalizeDialogueMode(v: unknown): DialogueMode {
  const m = String(v ?? "").trim().toLowerCase();
  return (DIALOGUE_MODES.find((d) => d.id === m)?.id) ?? DIALOGUE_MODE_DEFAULT;
}

export function dialogueModeDef(v: unknown): DialogueModeDef {
  const id = normalizeDialogueMode(v);
  return DIALOGUE_MODES.find((d) => d.id === id)!;
}

/** The block flags a mode stamps — a fresh object, safe to spread. */
export function dialogueModeParams(v: unknown): Record<string, string> {
  return { ...dialogueModeDef(v).params };
}
