/**
 * The inline tokenizer behind `markdown.tsx`, kept apart so it can be tested
 * under `node --test` (which cannot import TSX).
 *
 * One pass, longest-delimiter-first, so ** wins over *. The image alternative
 * precedes the link one so `![a](b)` is taken whole rather than as a literal
 * `!` followed by a link.
 *
 * UNDERSCORE EMPHASIS NEVER OPENS OR CLOSES INSIDE A WORD (CommonMark's rule).
 * Without it, the Director's own H3 prompts rendered wrong: MiniMax H3's
 * native fields are `integrated_multimodal_description`, `overall_soundscape`
 * and `non_diegetic_music`, and `_multimodal_` was taken as italics — the
 * transcript showed `integratedmultimodaldescription:` while the copyable text
 * was right, so anyone copying by selection got field names H3 does not read.
 * Asterisks keep intraword emphasis, as CommonMark allows.
 */
export const INLINE_RE = new RegExp(
  [
    "(`[^`]+`)",
    "(\\*\\*[^*]+\\*\\*)",
    "((?<![\\p{L}\\p{N}_])__[^_]+__(?![\\p{L}\\p{N}_]))",
    "(\\*[^*\\n]+\\*)",
    "((?<![\\p{L}\\p{N}_])_[^_\\n]+_(?![\\p{L}\\p{N}_]))",
    "(!\\[[^\\]]*\\]\\([^)\\s]+\\))",
    "(\\[[^\\]]+\\]\\([^)\\s]+\\))",
  ].join("|"),
  "gu",
);

/** The spans `markdown.tsx` would format, in order — for tests. */
export function inlineSpans(text: string): string[] {
  const re = new RegExp(INLINE_RE.source, INLINE_RE.flags);
  return [...text.matchAll(re)].map((m) => m[0]);
}
