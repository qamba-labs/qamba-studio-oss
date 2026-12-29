// The ACTIVE video model's prompt guide, for the Director's own system prompt.
//
// The enhance route has always rewritten a prompt against the model's vendor
// guide (prompt_guides.js); the chat Director never saw one. It wrote
// generate_clip prompts for Seedance or Wan with no idea how either vendor
// wants to be prompted, and its persona said "MiniMax H3, 15-second passes"
// whatever the picker said. This module decides WHAT goes in — the family's
// default docs, not a mode's, because a chat turn has no mode yet — and HOW
// MUCH, as a hard character cap, because the block rides every round of every
// turn.
//
// Who loads the files is the enhance route's rule: the hosted routes read them
// through api/director/_knowledge.js, the pod through worker/llm.py
// (`director_guide_block`, which uses the delimiters and the cap below — pinned
// by modelGuide.test.mjs). Browser turns lazy-load the same public vendor
// documents; queued turns still carry names for the worker to load on disk.
import { guideFor, PROMPT_GUIDES } from "./prompt_guides.js";
import { describeLimits, gridLimits } from "./video_capabilities.js";

/** Characters of vendor text per turn. Every core guide fits (the largest,
 *  Seedance 2.5's, is ~31.5K); an overflow is cut at a paragraph break. */
export const MODEL_GUIDE_CAP = 32000;
export const GUIDE_DOCS_OPEN = "--- vendor prompt guide (verbatim) ---";
export const GUIDE_DOCS_CLOSE = "--- end of vendor prompt guide ---";
export const GUIDE_TRUNCATED = "[… the rest of this guide is not included here …]";
/** The header a turn gets when it cannot load the vendor's text (in-browser). */
export const GUIDE_DOCS_ABSENT = "(The vendor's full guide is not loaded on this machine; "
  + "the rules above are its summary.)";

/** What the studio renders on when nobody picked: the worker's own default,
 *  local H3 — whose limits are frame-derived (362 frames = 15.083 s a pass,
 *  14.292 s of content a block), not the hosted API's 15 s. */
const H3_LOCAL = gridLimits("h3");
export const DEFAULT_VIDEO_MODEL = Object.freeze({
  id: null, family: "minimax-h3", label: "MiniMax H3",
  maxSeconds: H3_LOCAL.clip_max_ms / 1000,
  passSeconds: H3_LOCAL.clip_max_ms / 1000,
  blockSeconds: H3_LOCAL.block_max_ms / 1000,
});

/**
 * The active video model from a catalog row (or nothing).
 * @param {{id?: string|null, family?: string|null, display_name?: string|null,
 *          label?: string|null, max_seconds?: number|null, maxSeconds?: number|null}
 *          | null | undefined} row
 */
export function activeVideoModel(row) {
  if (!row || !row.family) return { ...DEFAULT_VIDEO_MODEL };
  const secs = Number(row.max_seconds ?? row.maxSeconds);
  const declared = Number.isFinite(secs) && secs > 0 ? secs : null;
  // The capability contract when it knows the row (COSTU-20); the catalog's
  // own declared seconds otherwise.
  const lim = row.kind === "video" ? describeLimits(row) : null;
  const pass = lim?.passSeconds ?? declared;
  return {
    id: row.id ?? null,
    family: row.family,
    label: row.display_name || row.label || row.family,
    maxSeconds: pass,
    passSeconds: pass,
    blockSeconds: lim?.blockSeconds ?? pass,
  };
}

/**
 * The guide for the Director: which docs to load and the header to put above
 * them. `docs` is empty when the family has no guide of its own — generic
 * craft is already in the persona, and a fallback doc would be a claim that
 * this model has a guide.
 * @returns {{guide: object, docs: string[], head: string, model: object}}
 */
export function directorGuide(vm) {
  const m = vm && vm.family ? vm : DEFAULT_VIDEO_MODEL;
  const g = guideFor({ family: m.family, kind: "video", model: m.id ?? undefined });
  const lines = [`Prompt guide for ${m.label}, the video model this project renders on.`];
  if (g.exact) {
    lines.push(`Follow it whenever you write a prompt that goes to ${m.label} as written — `
      + "a generate_clip prompt, a rewritten shot prompt. Storyboard beats stay structured "
      + "scenes the studio compiles: never write this format into a beat.");
  } else {
    lines.push(`No vendor guide ships for ${m.label}; write its prompts with general video craft.`);
  }
  if (m.maxSeconds) {
    const block = m.blockSeconds && m.blockSeconds < m.maxSeconds
      ? `; an episode block holds at most ${Math.floor(m.blockSeconds * 100) / 100} seconds of content` : "";
    lines.push(`One ${m.label} pass is at most ${Math.floor(m.maxSeconds * 100) / 100} seconds${block}.`);
  }
  if (g.exact && g.rules) lines.push("", g.rules);
  if (g.exact && g.words) lines.push("", `For each single-pass generation prompt, use a writing budget of ${g.words} words. `
    + "Shorter is better than padded; retain the required shot, reference and audio instructions. "
    + "Count and trim your draft before answering; omit unrequested negative-prompt lists and redundant prose. "
    + "Write one concise sentence per shot, describe only what changes, and give shared subject, style and ambience once. "
    + "This is a writing target, not a provider character limit or a duration setting.");
  if (g.exact) lines.push("", "Put every generation constraint inside the prompt itself; "
    + "a separate duration note must not carry instructions omitted from the copyable prompt. "
    + "Do not invent or promise output resolution, frame-rate, bitrate or quality-tier settings. "
    + "Leave unspecified controls out; describing clear textures does not set a render resolution.");
  if (g.exact) lines.push("Vendor examples demonstrate format, not content to copy. "
    + "Keep the user's requested story and sound. Do not add music unless requested; "
    + "if this format requires a music field, write None when no music was requested.");
  lines.push("", speechGuideHead());
  return { guide: g, docs: g.exact ? [...g.docs] : [], head: lines.join("\n"), model: m };
}

/**
 * How to write a spoken line for the voice engine a character is cast on.
 *
 * Part of the Director's guide head rather than a document: these are the
 * rules for the two engines a delivery note reaches as written, and they are
 * short. Which engine applies is on the character (`voice_provider`, and
 * `el_model` for ElevenLabs), so both are stated and the Director reads the
 * cast.
 */
export function speechGuideHead() {
  const d = guideFor({ family: "fish-drama-3", kind: "speech" });
  const e = guideFor({ family: "elevenlabs-v4", kind: "speech" });
  return [
    "Writing dialogue for the voice engine. A beat's dialogue line has the words "
    + "(`line`) and how they are said (`delivery`). Which engine speaks is on the "
    + "character in the bible: `voice_provider`, plus `el_model` for ElevenLabs.",
    "",
    `${d.label} (voice_provider "drama"):`, d.rules,
    "",
    `${e.label} (voice_provider "elevenlabs" with el_model "eleven_v4"):`, e.rules,
    "",
    "The other engines a character can be cast on:",
    ...["elevenlabs-v3", "breeze", "qwen3-tts"]
      .map((id) => `- ${PROMPT_GUIDES[id].cast}`),
  ].join("\n");
}

/** Load only explicitly registered vendor documents. A missing guide refuses
 *  before a provider call instead of silently replacing native syntax with prose.
 * @param {string[]} names
 * @param {Record<string, () => Promise<string>>} readers
 */
export async function loadModelGuideDocs(names, readers) {
  const docs = await Promise.all(names.map(async (name) => {
    if (!/^[a-z0-9_]+\.md$/.test(name) || !Object.hasOwn(readers, name)) {
      throw new Error("The selected model's prompt guide is unavailable. Reload Studio before retrying.");
    }
    try {
      const body = await readers[name]();
      if (typeof body !== "string" || !body.trim()) throw new Error("empty guide");
      return body.trim();
    } catch {
      throw new Error("The selected model's prompt guide could not load. Check the connection and retry.");
    }
  }));
  return docs.join("\n\n");
}

/** Bound the vendor text, cutting at the last paragraph break under the cap
 *  (or the last line break, when a paragraph runs longer than the cap). */
export function boundGuideText(text, cap = MODEL_GUIDE_CAP) {
  const t = String(text ?? "").trim();
  if (t.length <= cap) return t;
  const cut = t.slice(0, cap);
  const at = Math.max(cut.lastIndexOf("\n\n"), cut.lastIndexOf("\n"));
  return `${(at > cap / 2 ? cut.slice(0, at) : cut).trimEnd()}\n${GUIDE_TRUNCATED}`;
}

/**
 * The whole block for a system prompt.
 * @param {{head: string, docText?: string, cap?: number, absent?: boolean}} o
 *   `docText` is the loaded vendor text; `absent` marks a turn that could not
 *   load it (the browser), so the model knows the rules are a summary.
 */
export function modelGuideBlock({ head, docText = "", cap = MODEL_GUIDE_CAP, absent = false }) {
  const body = boundGuideText(docText, cap);
  // Current Studio requirements follow the vendor examples so their verbosity
  // cannot displace the selected model's word budget or the user's constraints.
  if (body) return `${GUIDE_DOCS_OPEN}\n${body}\n${GUIDE_DOCS_CLOSE}\n\n${head}`;
  return absent ? `${head}\n\n${GUIDE_DOCS_ABSENT}` : head;
}
