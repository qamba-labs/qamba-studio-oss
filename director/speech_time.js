// Speaking time for a set of lines — worker/storyplan.py's WORDS_PER_SEC 2.0
// and LINE_PAD_MS 1200, the one pace every director surface plans against.
//
// Its own module because two consumers need it and they must not import each
// other: the director toolset (`add_block` floors a shot at its lines) and the
// rewrite contract (`enhance_contract.scriptTooLong` refuses a script the clip
// cannot hold). `tool_parity.test.mjs` runs this function against the Python's
// own constants.

export const WORDS_PER_SEC = 2.0;
export const LINE_PAD_MS = 1200;

/** storyplan.words: whitespace-separated word-ish runs, apostrophes and
 *  hyphens kept inside a word. */
export const wordCount = (t) => (String(t ?? "").match(/[\w'’-]+/g) || []).length;

/** The floor a shot's duration must clear for these lines ({line} objects).
 *  A 12-word line in a 2-second shot is exactly the "cut off at the end" bug. */
export const dialogueMs = (lines) => (lines || []).reduce((total, d) => {
  const w = wordCount(d?.line);
  return w ? total + Math.trunc((w / WORDS_PER_SEC) * 1000) + LINE_PAD_MS : total;
}, 0);
