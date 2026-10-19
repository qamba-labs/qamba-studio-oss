// The cue sheet, as the browser edits it (COSTU-59).
//
// The sheet lives on `storyboards.audio_meta.cue_sheet` and everything that
// DECIDES it — derivation, render plans, placement, the mix check — is the
// worker's (worker/cue_sheet.py). What the browser does is edit one cue (or
// one theme) at a time, and that edit has rules that are not cosmetic. They
// live in `director/cue_patch.js`, the ONE JS implementation — shared with the
// Director's own tools, which Vercel loads and which cannot resolve src/lib —
// and pinned case for case to the Python by fixtures the real worker writes
// (scripts/gen_cue_patch_golden.py -> __fixtures__/cue_patch_golden.json and
// cue_theme_golden.json). This module types it for the browser.
import * as P from "../../director/cue_patch.js";

export type Cue = Record<string, any>;
export interface CueSheet {
  cues?: Cue[]; themes?: Record<string, any>[]; mix?: Record<string, any>;
  [k: string]: unknown;
}

export const KINDS: readonly string[] = P.KINDS;
export const TRANSITIONS: readonly string[] = P.TRANSITIONS;
export const POLICIES: readonly string[] = P.POLICIES;
export const BACKEND_IDS: readonly string[] = P.BACKEND_IDS;
/** A sheet written before YuE2 could render names its placeholder slot this way. */
export const LEGACY_BACKENDS: Record<string, string> = P.LEGACY_BACKENDS;
/** Backends that render only on the user's own machine (the worker enforces it). */
export const LOCAL_ONLY_BACKENDS: readonly string[] = P.LOCAL_ONLY_BACKENDS;
export const SOURCES: readonly string[] = P.SOURCES;
export const MAX_INTENSITY: number = P.MAX_INTENSITY;
export const HISTORY_KEEP: number = P.HISTORY_KEEP;
export const DEFAULT_BACKEND: Record<string, string> = P.DEFAULT_BACKEND;
export const EDITABLE: readonly string[] = P.EDITABLE;
/** A cue's own YuE2 score. Its line breaks ARE the format — never collapsed. */
export const ABC_MAX: number = P.ABC_MAX;

export const normalizeCuePatch =
  P.normalizeCuePatch as (patch: Record<string, unknown>) => [Cue, string[]];
/** One edit to one cue -> [cue, errors]. On an error the ORIGINAL cue comes back. */
export const applyCuePatch = P.applyCuePatch as (
  cue: Cue, patch: Record<string, unknown>, opts?: { by?: string; now?: string },
) => [Cue, string[]];
/** Replace one cue in a sheet, immutably. */
export const withCue = P.withCue as (sheet: CueSheet, cue: Cue) => CueSheet;
/** Add or edit one theme -> [themes, error]. */
export const upsertTheme = P.upsertTheme as (
  themes: Record<string, any>[], theme: Record<string, unknown>, opts?: { by?: string },
) => [Record<string, any>[], string | null];

export const KIND_LABEL: Record<string, string> = {
  music: "Music", ambience: "Ambience", sfx: "SFX", silence: "Silence",
};
export const STATUS_TONE: Record<string, string> = {
  planned: "#8a93a6", native: "#6fa8d0", queued: "#e8c268", rendered: "#6fd08c",
  placed: "#4fc3a1", failed: "#ff8080", unavailable: "#7d869a", silent: "#7d869a",
};
