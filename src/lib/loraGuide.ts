// What an adapter's AUTHOR says about using it, read off their Civitai page at
// import, for the picker to show as a hint.
//
// A hub LoRA used to arrive with its first trained word and nothing else — no
// weight, no guidance — while the page it came from usually says both. This
// keeps the author's own words (quoted, never paraphrased) and parses the one
// number worth parsing, the weight range, so the slider can draw it.
//
// DETERMINISTIC, AND A HINT. Nothing here writes a prompt, a trigger or a
// strength the user did not choose: the range is drawn as a band and the
// author's default is where a NEW pick starts, exactly as a catalogue row's
// published strength already is. Triggers come only from the selected
// version's `trainedWords` (`localLoras`); a trigger-like word the page names
// that the version was NOT trained on is surfaced as a warning instead — the
// Combat case, whose page still says "use prfight1" for a V2 trained on
// `prfight2`. The parse is guarded against the numbers that sit next to
// "weight" and are not weights (cfg, steps, shift, denoise…); a page it cannot
// read yields no range, which renders exactly as before.

export interface AuthorWeights {
  range?: { min: number; max: number };
  default?: number;
  /** the sentence the numbers came from, for the hint's "the author says…" */
  quote?: string;
}

/** Visible text of an author's HTML description. Regex, not a DOM, so it runs
 *  in `node --test`; the input is shown as text, never as markup. */
export function pageText(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|li|h[1-6]|div|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'")
    .split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
}

const sentences = (text: string): string[] =>
  text.split(/\n|(?<=[.!?])\s+(?=[A-Z("“])/).map((s) => s.trim()).filter(Boolean);

const NUM = String.raw`(\d(?:\.\d{1,3})?)`;
const DASH = String.raw`\s*(?:-|–|—|~|to)\s*`;
const KEY = String.raw`(?:lora\s+)?(?:weight|strength|scale|multiplier)s?`;
// A number next to "weight" that is really one of these is not a weight.
const NOT_A_WEIGHT = /cfg|step|denois|shift|guidance|second|frame|fps|epoch|rank|dim\b|alpha|resolution|steps|seed/i;

const plausible = (v: number) => v > 0 && v <= 3;
// "weight 0.6-0.8" / "strength: 0.5 to 0.9", and "0.6-0.8 weight"
const RANGE_AFTER = new RegExp(`\\b${KEY}\\b([^\\d\\n]{0,30}?)${NUM}${DASH}${NUM}`, "gi");
const RANGE_BEFORE = new RegExp(`${NUM}${DASH}${NUM}\\s*${KEY}\\b`, "gi");

/** The weight range and default the author states, or {} when they state none. */
export function authorWeights(text: string): AuthorWeights {
  const out: AuthorWeights = {};
  const tryRange = (a: string, b: string, between: string, s: string) => {
    const min = Number(a), max = Number(b);
    if (NOT_A_WEIGHT.test(between) || !plausible(min) || !plausible(max)) return;
    if (min >= max || max - min > 2.5) return;
    out.range = { min, max };
    out.quote ??= s.slice(0, 220);
  };
  for (const s of sentences(text)) {
    for (const m of s.matchAll(RANGE_AFTER)) if (!out.range) tryRange(m[2], m[3], m[1], s);
    for (const m of s.matchAll(RANGE_BEFORE)) if (!out.range) tryRange(m[1], m[2], "", s);
    if (out.default === undefined) {
      // `(?!\.?\d)`: "1.0-1.5" must not be read as a default of 1 — a word
      // boundary sits between the 1 and its decimal point
      const re = new RegExp(
        `\\b${KEY}\\b([^\\d\\n]{0,20}?)(?:of|at|:|=|around|about|is|~)\\s*${NUM}(?!\\.?\\d)(?!${DASH}\\d)`, "gi");
      for (const m of s.matchAll(re)) {
        const v = Number(m[2]);
        if (NOT_A_WEIGHT.test(m[1]) || !plausible(v)) continue;
        out.default = v;
        out.quote ??= s.slice(0, 220);
        break;
      }
    }
    if (out.range && out.default !== undefined) break;
  }
  // A default outside the author's own range is one of the two numbers being
  // misread; keep the range (the band) and drop the stray default.
  if (out.range && out.default !== undefined
      && (out.default < out.range.min || out.default > out.range.max)) delete out.default;
  return out;
}

const tokens = (s: string) => s.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean);

/**
 * Trigger-like words the page names that the selected version was NOT trained
 * on. Two readings, both conservative: a word introduced as a trigger/
 * activation/keyword, and a made-up-looking token (letters then a digit, like
 * `prfight1`) that is a NEAR MISS of a trained word — the version-bump case.
 */
export function strayTriggers(text: string, trainedWords: string[]): string[] {
  const trained = new Set(trainedWords.flatMap(tokens));
  const out = new Set<string>();
  for (const m of text.matchAll(
    /\b(?:trigger|activation|keyword)s?(?:\s+(?:word|phrase|token)s?)?\s*(?:is|are|:|-|=)?\s*([^\n.;]{1,80})/gi)) {
    for (const q of m[1].matchAll(/["“'`]([^"”'`]{2,30})["”'`]|\b([a-z]*[a-z][a-z0-9]*_[a-z0-9_]+|[a-z]+\d+[a-z0-9]*)\b/gi)) {
      const w = (q[1] ?? q[2] ?? "").trim();
      if (w && !tokens(w).every((t) => trained.has(t))) out.add(w);
    }
  }
  for (const m of text.matchAll(/\b([a-z][a-z_]{2,}\d+[a-z0-9_]*)\b/gi)) {
    const w = m[1].toLowerCase();
    if (trained.has(w)) continue;
    for (const t of trained) {
      let p = 0;
      while (p < w.length && p < t.length && w[p] === t[p]) p++;
      if (p >= 4 && p >= 0.6 * Math.max(w.length, t.length)) { out.add(m[1]); break; }
    }
  }
  return [...out].slice(0, 8);
}

/** The author's own sentences about how to use it, quoted, ~500 characters. */
export function authorExcerpt(text: string): string | undefined {
  const keep: string[] = [];
  let n = 0;
  for (const s of sentences(text)) {
    if (!/weight|strength|trigger|activation|keyword|recommend|works best|use (?:it|this)|prompt/i.test(s)) continue;
    if (n + s.length > 500) break;
    keep.push(s);
    n += s.length + 1;
  }
  return keep.length ? keep.join(" ") : undefined;
}

/**
 * Where a NEW pick of this adapter starts on the strength slider.
 *
 * The author's stated weight when there is one. With only a range, the studio's
 * usual 1.0 is kept when it is inside the range and otherwise moved to the
 * nearer edge — the smallest change that starts inside what the author says,
 * rather than a midpoint nobody stated. Nothing stated: undefined, i.e. 1.0 as
 * before. It is a starting point on a visible slider, never a hidden setting.
 */
export function startStrength(w: AuthorWeights): number | undefined {
  if (w.default !== undefined) return w.default;
  if (!w.range) return undefined;
  if (1 < w.range.min) return w.range.min;
  if (1 > w.range.max) return w.range.max;
  return undefined;
}

/** What an import records from the author's pages, in the registry's shape. */
export interface ImportGuidance {
  words?: string[];
  range?: { min: number; max: number; default?: number };
  strength?: number;
  guide?: { author?: string; stray?: string[] };
  /** the sentence the weight came from, for a tooltip at import */
  quote?: string;
}

/**
 * Read the VERSION's notes and then the MODEL's description (in that order: a
 * V2's own notes are where the V2 weight is, and the model page often still
 * describes V1) and return what the registry keeps. Every field is optional
 * and an unreadable page returns {} — the import renders exactly as before.
 */
export function importGuidance(
  pages: (string | null | undefined)[], trainedWords: string[] = [],
): ImportGuidance {
  const text = pages.map(pageText).filter(Boolean).join("\n");
  const words = trainedWords.map((w) => w.trim()).filter(Boolean);
  const w = authorWeights(text);
  const start = startStrength(w);
  const author = authorExcerpt(text);
  const stray = strayTriggers(text, words);
  return {
    ...(words.length ? { words } : {}),
    ...(w.range ? { range: { ...w.range, ...(w.default !== undefined ? { default: w.default } : {}) } } : {}),
    ...(start !== undefined ? { strength: start } : {}),
    ...(author || stray.length
      ? { guide: { ...(author ? { author } : {}), ...(stray.length ? { stray } : {}) } } : {}),
    ...(w.quote ? { quote: w.quote } : {}),
  };
}
