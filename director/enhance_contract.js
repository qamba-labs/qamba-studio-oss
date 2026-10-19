// The contract an H3 prompt REWRITE must satisfy, checked in code
// (research/maestro2/director-prompting.md A11).
//
// The composer's enhance button hands the user's prompt to a model and gets the
// vendor envelope back. Until this, what came back was used as-is: nothing
// looked at whether it still had its fields, whether a quoted line survived word
// for word, whether a line was invented, or whether a line was also quoted in
// the summary (which H3 then voices twice). So the shape is: GENERATE, REPAIR
// what is deterministic, CHECK, retry once with the problems named, and if the
// second answer still fails, hand back the USER'S OWN PROMPT with a warning. A
// synthesised fallback is deliberately not built: the user's words are a safe
// answer, text the studio writes into a description is text H3 may speak.
//
// Pure and dependency-light, so the browser, the hosted route and the tests all
// import the same file. `worker/enhance_contract.py` is its twin for the pod's
// `enhance_prompt`; both are run over `director/__fixtures__/enhance_contract.json`.
// The music repair is deliberately NOT here: it is `enforceMusicRequest` in
// prompt_guides.js, applied by every JS caller; the pod's answer reaches the
// user through the browser, which applies it.

import { dialogueMs } from "./speech_time.js";

export const REF_FIELDS = ["subject_definitions", "summary", "retention_analysis",
  "detailed_description", "overall_soundscape", "non_diegetic_music"];
export const BASE_FIELDS = ["integrated_multimodal_description", "overall_soundscape",
  "non_diegetic_music"];
const DESCRIPTION = new Set(["detailed_description", "integrated_multimodal_description"]);

// A vendor label is snake_case at a line start ("summary" is the one exception).
const LABEL = /^[ \t]*([a-z]+(?:_[a-z]+)+|summary)[ \t]*:/gm;
const TAG = /<d>([\s\S]*?)<\/d>/gi;
const QUOTE = /"([^"\n]{1,500})"|“([^”\n]{1,500})”/g;
const SX = /\(S\d+(?:\s*,\s*S\d+)*\)/;
const SHOT = /\[Shot (\d+)\](?:\s+At\s+(?:(\d\d):)?(\d\d):(\d\d)\.(\d{3}))?/g;

// Verbs that attribute a quotation to a speaker. A quote is only a LINE when
// something says so: a sign reading "EXIT" is on-screen text, and treating it
// as dialogue would both demand a <d> tag for it and strip it from the prose.
const VERBS = "say|says|said|saying|ask|asks|asked|asking|reply|replies|replied|replying|"
  + "answer|answers|answered|whisper|whispers|whispered|whispering|shout|shouts|shouted|"
  + "shouting|yell|yells|yelled|yelling|scream|screams|screamed|mutter|mutters|muttered|"
  + "murmur|murmurs|murmured|exclaim|exclaims|exclaimed|tell|tells|told|speak|speaks|spoke|"
  + "cry|cries|cried|call out|calls out|called out|snap|snaps|snapped|insist|insists|insisted|"
  + "announce|announces|announced|declare|declares|declared|warn|warns|warned|plead|pleads|"
  + "pleaded|beg|begs|begged|sigh|sighs|sighed|laugh|laughs|laughed|growl|growls|growled|"
  + "hiss|hisses|hissed|explain|explains|explained|repeat|repeats|repeated|retort|retorts|"
  + "retorted|demand|demands|demanded";
const SPEECH = new RegExp(`\\b(?:${VERBS})\\b`, "i");
const NAME_FIRST = new RegExp(
  `^\\s*[,.!?]?\\s*([A-Za-z][A-Za-z0-9_'’-]*(?:\\s+[A-Za-z][A-Za-z0-9_'’-]*){0,3}?)\\s+(?:[a-z]+ly\\s+)?(?:${VERBS})\\b`, "i");
const VERB_FIRST = new RegExp(
  `^\\s*[,.!?]?\\s*(?:[a-z]+ly\\s+)?(?:${VERBS})\\s+([A-Za-z][A-Za-z0-9_'’-]*)`, "i");
const OWNER_WORDS = new Set(["he", "she", "they", "i", "we", "you", "the", "a", "an", "his", "her", "their"]);
const WRITTEN_NOUN = "signs?|banners?|labels?|captions?|subtitles?|screens?|monitors?|displays?|"
  + "posters?|billboards?|placards?|headlines?|logos?|shirts?|notes?|letters?|pages?|cards?|"
  + "plaques?|stickers?|graffiti|tattoos?|text|messages?|readouts?|marquees?|doors?|walls?|"
  + "boards?|chalkboards?|whiteboards?|books?|covers?|packets?|boxes|box|bottles?|jars?|tags?";
const WRITTEN = new RegExp(`\\b(?:${WRITTEN_NOUN})\\b[^.!?\\n]{0,80}\\b(?:reads?|reading|shows?|showing|`
  + "displays?|displaying|says?|saying|said|spells?|spelling|printed|written|marked|bears?|bearing|"
  + "with the words?|with the text)\\s*[:,-]?\\s*$", "i");
const WRITTEN_OWNER = new RegExp(`\\b(?:${WRITTEN_NOUN})\\b`, "i");
const COORD = /\b(?:and|then|while|as|before|after)\b/i;
const NAMING = /\b(?:titled|entitled|called|named|captioned|labell?ed)\s*[:,-]?\s*$/i;
const LABEL_CUE = /\b(?:dialogue|line|lines|voice-?over|v\.o\.)\s*:\s*$/i;
const SPEAKER_TAG = /(?:\(S\d+(?:\s*,\s*S\d+)*\)|<Subject\s+\d+>)\s*[:,]?\s*$/i;

// A request for a scene without speech. Phrases only; a quoted line that says
// "no one speaks" is removed before this is asked.
const SILENCE = [
  /\b(?:no|without)\s+(?:any\s+)?(?:spoken\s+)?(?:dialogue|dialog|speech|speaking|talking|voices?|spoken\s+lines?)\b/i,
  /\b(?:no[ -]?one|nobody)\s+(?:ever\s+)?(?:speaks|talks|says\s+(?:anything|a\s+word))\b/i,
  /\b(?:silent|wordless|dialogue[- ]free)\s+(?:scene|shot|clip|film|video|sequence|moment)\b/i,
  /\b(?:entirely|completely|totally)\s+(?:silent|wordless)\b/i,
];
const CONVERSATION = /\b(?:conversation|discuss(?:es|ed|ing|ion)?|argue(?:s|d)?|arguing|argument|banter(?:s|ing)?|chat(?:s|ting)?|debate(?:s|d)?|talk(?:s|ing)?\s+(?:about|to|with))\b/i;

/** Casefolded word list; bracketed and parenthesised asides ([English],
 *  (sighs)) are not words of the line. Punctuation is ignored. */
export function words(text) {
  const s = String(text ?? "").normalize("NFC")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .toLowerCase();
  return s.match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) || [];
}

const key = (text) => words(text).join(" ");

function clip(text, n = 60) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n).trimEnd()}…` : s;
}

/** Seconds to one decimal, computed in integers so both languages round alike. */
function sec(ms) {
  const t = Math.floor(ms / 100 + 0.5);
  return `${Math.floor(t / 10)}.${t % 10}`;
}

/** [[position, label, end of label]] for every envelope label, in order. */
export function fieldPositions(text) {
  return [...String(text ?? "").matchAll(LABEL)].map((m) => [m.index, m[1], m.index + m[0].length]);
}

function ownerOk(phrase) {
  const first = phrase.split(/\s+/)[0];
  if (WRITTEN_OWNER.test(phrase)) return false;
  return /^[A-Z]/.test(first) || OWNER_WORDS.has(first.toLowerCase());
}

function isSpokenQuote(src, start, end, fields) {
  let label = null;
  for (const [pos, name] of fields) {
    if (pos < start) label = name;
    else break;
  }
  // Inside an envelope the user pasted, only the description is performed.
  if (label && !DESCRIPTION.has(label)) return false;
  // A cue belongs to the text since the previous quote or line, so one line's
  // "says" does not claim the next quotation.
  const before = src.slice(Math.max(0, start - 200), start).split(/["“”]|<\/d>/i).pop();
  const clause = before.split(/[.!?;\n]/).pop();
  if (NAMING.test(clause)) return false;
  const written = WRITTEN.exec(clause);
  // "Alice opens the door and says" is speech; "the door reads" is not.
  if (written && !COORD.test(written[0])) return false;
  if (SPEECH.test(clause) || LABEL_CUE.test(clause) || SPEAKER_TAG.test(before)) return true;
  const after = src.slice(end, end + 120);
  const nf = NAME_FIRST.exec(after);
  if (nf && ownerOk(nf[1])) return true;
  const vf = VERB_FIRST.exec(after);
  return !!(vf && ownerOk(vf[1]));
}

/** The spoken lines a prompt carries, in order: every <d> tag, and every
 *  quotation a speech cue attributes to someone. */
export function sourceLines(input) {
  const src = String(input ?? "");
  const tagged = [];
  const out = [];
  for (const m of src.matchAll(TAG)) {
    tagged.push([m.index, m.index + m[0].length]);
    const text = m[1].replace(/^\s*\[[^\]\n]*\]\s*/, "").trim();
    if (words(text).length) out.push([m.index, text]);
  }
  const fields = fieldPositions(src);
  for (const m of src.matchAll(QUOTE)) {
    const s = m.index;
    if (tagged.some(([a, b]) => a <= s && s < b)) continue;
    // `"Fine," she says` — the comma belongs to the attribution, not the line
    const text = (m[1] ?? m[2] ?? "").trim().replace(/[,\s]+$/, "");
    if (!words(text).length) continue;
    if (isSpokenQuote(src, s, s + m[0].length, fields)) out.push([s, text]);
  }
  return out.sort((a, b) => a[0] - b[0]).map(([, text]) => text);
}

/** Every quotation and tag in a prompt, attributed or not, as word keys. A
 *  rewrite that tags an unattributed quotation has not invented anything. */
function quotedKeys(input) {
  const src = String(input ?? "");
  const out = new Set();
  for (const m of src.matchAll(TAG)) out.add(key(m[1]));
  for (const m of src.matchAll(QUOTE)) out.add(key(m[1] ?? m[2] ?? ""));
  out.delete("");
  return out;
}

/** Does the prompt ask for a scene without speech? Tags and quotations are
 *  removed first, so a character's line cannot ask for silence. */
export function asksForSilence(input) {
  const s = String(input ?? "").replace(TAG, " ").replace(QUOTE, " ");
  return SILENCE.some((re) => re.test(s));
}

export const asksForConversation = (input) => CONVERSATION.test(String(input ?? ""));

/** The most spoken words a creative rewrite may write into this clip: the
 *  studio's own pace (storyplan.WORDS_PER_SEC), with a fifth left for action
 *  and pauses. */
export const maxDialogueWords = (durationMs) => Math.floor((durationMs / 1000) * 2.0 * 0.8);

/**
 * Refuse a script the clip cannot hold, before any model is asked. A rewrite
 * cannot make the lines fit, and a render would cut them off.
 * @returns {string|null} the warning, or null when the lines fit
 */
export function scriptTooLong(input, durationMs) {
  if (!durationMs) return null;
  const need = dialogueMs(sourceLines(input).map((line) => ({ line })));
  if (need <= durationMs) return null;
  return `These lines need about ${sec(need)} s; the clip is ${sec(durationMs)} s.`;
}

/**
 * The OUTPUT CONTRACT block for an H3 rewrite's system prompt: the labels in
 * order, the dialogue grammar, the user's own lines listed verbatim, and the
 * music field. Browser and hosted route only; the pod receives the system
 * prompt already built.
 * @param {string} input the user's prompt
 * @param {{mode?: string, alignment?: string, writing?: string,
 *          durationMs?: number, musicAsked?: boolean}} o
 */
export function contractBlock(input, o = {}) {
  const labels = (o.mode === "r2v" ? REF_FIELDS : BASE_FIELDS).map((f) => `${f}:`).join(", ");
  const src = sourceLines(input);
  const silent = !src.length && asksForSilence(input);
  const creative = o.writing === "creative";
  const out = [
    `OUTPUT CONTRACT. Return only the H3 prompt: ${labels} — each label exactly once, in that `
      + `order${o.alignment ? ", after the alignment line" : ""}. Nothing comes before the first label`
      + `${o.alignment ? " except the alignment line" : ""}, and there are no other labels.`,
    "Each spoken line is written <d>[Language] words</d>, with its speaker's (S1), (S2)… just before "
      + "the tag. Speaker IDs follow the order in which people first speak.",
  ];
  if (src.length) {
    out.push(`The prompt you are given contains ${src.length === 1 ? "this spoken line" : `these ${src.length} spoken lines`}. `
      + `${src.length === 1 ? "It" : "Each"} must appear inside its own <d> tag exactly as written`
      + `${src.length === 1 ? "" : ", in this order,"} and nowhere else in the prompt: not quoted in the summary, `
      + "not repeated in the action.",
    ...src.map((line) => `- <d>[English] ${line}</d>`));
    if (!creative) out.push("Add no other dialogue.");
  } else if (silent) {
    out.push("The prompt asks for no dialogue. Write no <d> tags and no speech.");
  } else if (!creative) {
    out.push("The prompt contains no spoken lines. Add none: write no <d> tags.");
  }
  if (creative && !silent) {
    out.push("CREATIVE MODE. Treat the prompt as a brief: develop the action and the camera coverage, "
      + "and write supporting dialogue where the characters interact. Quoted lines stay exactly as written.");
    if (o.durationMs) {
      const max = maxDialogueWords(o.durationMs);
      const target = Math.round(max * (asksForConversation(input) ? 0.85 : 0.5));
      out.push(`Aim for ${target} spoken words in total across all speakers, never more than ${max}. `
        + "Quoted lines count toward this.");
    }
  }
  if (!o.musicAsked) out.push("The last field is exactly: non_diegetic_music: N/A");
  return out.join("\n");
}

/**
 * Deterministic repairs, applied to every H3 rewrite before it is checked:
 * - with an alignment line, whatever precedes the first label becomes exactly
 *   that line (it is arithmetic the studio computed, not writing);
 * - a quotation of one of the user's lines OUTSIDE a <d> tag becomes "the
 *   line", so H3 never reads the words twice. <d> blocks are left alone.
 * The music field is `enforceMusicRequest`'s (prompt_guides.js).
 */
export function repairH3Rewrite(input, output, o = {}) {
  let text = String(output ?? "");
  if (o.alignment) {
    const labels = fieldPositions(text);
    if (labels.length) {
      text = `${String(o.alignment).trim()}\n\n${text.slice(labels[0][0]).replace(/^[ \t]+/, "")}`;
    }
  }
  const keys = new Set(sourceLines(input).map(key));
  if (!keys.size) return text;
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(TAG)) {
    parts.push([false, text.slice(last, m.index)], [true, m[0]]);
    last = m.index + m[0].length;
  }
  parts.push([false, text.slice(last)]);
  return parts.map(([isTag, s]) => (isTag ? s : s.replace(QUOTE,
    (q, a, b) => (keys.has(key(a ?? b)) ? "the line" : q)))).join("");
}

/**
 * What is wrong with an H3 rewrite, as sentences a model (on the retry) and a
 * person (in the warning) can both act on. Empty when it passes.
 * @param {string} input the user's prompt
 * @param {string} output the rewrite, after `repairH3Rewrite`
 * @param {{mode?: string, alignment?: string, writing?: string, durationMs?: number}} o
 */
export function checkH3Rewrite(input, output, o = {}) {
  const p = [];
  const text = String(output ?? "");
  const creative = o.writing === "creative";
  const want = o.mode === "r2v" ? REF_FIELDS : BASE_FIELDS;
  const labels = fieldPositions(text);
  const order = labels.map((l) => l[1]);

  // 1. the fields: each once, in order, nothing foreign, nothing before them
  for (const f of want) {
    const n = order.filter((x) => x === f).length;
    if (n !== 1) p.push(`field '${f}' appears ${n} times (expected once)`);
  }
  const foreign = [...new Set(order.filter((x) => !want.includes(x)))];
  if (foreign.length) p.push(`unexpected field label(s): ${foreign.join(", ")}`);
  const seen = [...new Set(order.filter((x) => want.includes(x)))];
  if (seen.join(",") !== want.filter((x) => seen.includes(x)).join(",")) {
    p.push(`fields are out of order: ${order.join(", ")}`);
  }
  labels.forEach(([, name, end], i) => {
    const stop = i + 1 < labels.length ? labels[i + 1][0] : text.length;
    if (want.includes(name) && !text.slice(end, stop).trim()) p.push(`field '${name}' is empty`);
  });
  const lead = text.slice(0, labels.length ? labels[0][0] : text.length).trim();
  if (o.alignment) {
    const norm = (s) => String(s).replace(/\s+/g, " ").trim();
    if (norm(lead) !== norm(o.alignment)) p.push("the output does not open with the alignment line");
  } else if (lead) {
    p.push(`text before the first field: '${clip(lead)}'`);
  }

  // 2. shots in the description: numbered from 1, [Shot 1] unstamped, the
  //    rest stamped, increasing, and inside the clip
  const di = labels.findIndex((l) => l[1] === want.find((f) => DESCRIPTION.has(f)));
  if (di >= 0) {
    const body = text.slice(labels[di][2], di + 1 < labels.length ? labels[di + 1][0] : text.length);
    const shots = [...body.matchAll(SHOT)];
    if (shots.some((s, i) => Number(s[1]) !== i + 1)) {
      p.push(`shots are not numbered 1..${shots.length} in order`);
    }
    let last = -1;
    for (const s of shots) {
      const n = Number(s[1]);
      const stamped = s[3] !== undefined;
      if (n === 1) {
        if (stamped) p.push("[Shot 1] carries a timestamp; the first shot is untimestamped");
        continue;
      }
      if (!stamped) {
        p.push(`[Shot ${n}] has no 'At MM:SS.mmm' timestamp`);
        continue;
      }
      const ms = (Number(s[2] ?? 0) * 3600 + Number(s[3]) * 60 + Number(s[4])) * 1000 + Number(s[5]);
      if (ms <= last) p.push(`[Shot ${n}] does not start after the shot before it`);
      if (o.durationMs && ms >= o.durationMs) {
        p.push(`[Shot ${n}] starts at ${sec(ms)} s, past the ${sec(o.durationMs)} s clip`);
      }
      last = ms;
    }
  }

  // 3. dialogue grammar: balanced, a [Language] marker, an (Sx) just before
  const opens = (text.match(/<d>/gi) || []).length;
  const closes = (text.match(/<\/d>/gi) || []).length;
  if (opens !== closes) p.push(`<d> tags are unbalanced (${opens} open, ${closes} close)`);
  const tags = [...text.matchAll(TAG)];
  for (const t of tags) {
    if (!/^\s*\[[^\]\n]+\]\s*\S/.test(t[1])) p.push(`a <d> tag has no [Language] marker: ${clip(t[0])}`);
    if (!SX.test(text.slice(Math.max(0, t.index - 120), t.index))) {
      p.push(`no (Sx) speaker label before: ${clip(t[0])}`);
    }
  }

  // 4. the user's lines, word for word, each in its own tag, in order; none
  //    invented (faithful), none for a silent prompt, within budget (creative)
  const src = sourceLines(input);
  const wantKeys = src.map(key);
  const gotKeys = tags.map((t) => key(t[1]));
  const quoted = quotedKeys(input);
  const silent = !src.length && asksForSilence(input);
  if (silent && tags.length) {
    p.push(`the prompt asks for no dialogue, but the rewrite adds ${tags.length} line(s)`);
  } else if (!src.length && !creative) {
    const invented = tags.filter((_t, i) => !quoted.has(gotKeys[i]));
    if (invented.length) p.push(`the rewrite adds dialogue the prompt did not ask for: ${clip(invented[0][0])}`);
  } else if (src.length) {
    const missing = src.filter((_s, i) => !gotKeys.includes(wantKeys[i]));
    for (const s of missing) p.push(`a line is missing or reworded: "${clip(s)}"`);
    if (!creative) {
      const extra = tags.filter((_t, i) => !wantKeys.includes(gotKeys[i]) && !quoted.has(gotKeys[i]));
      for (const t of extra) p.push(`a line nobody wrote was added: ${clip(t[0])}`);
      const known = gotKeys.filter((k) => wantKeys.includes(k));
      if (!missing.length && known.join("\n") !== wantKeys.join("\n")) {
        p.push("the spoken lines are out of order or repeated");
      }
    } else if (!missing.length) {
      let i = 0;
      for (const g of gotKeys) if (i < wantKeys.length && g === wantKeys[i]) i += 1;
      if (i !== wantKeys.length) p.push("the quoted lines are out of order");
    }
  }
  if (creative && o.durationMs && tags.length) {
    const max = maxDialogueWords(o.durationMs);
    const total = tags.reduce((n, t) => n + words(t[1]).length, 0);
    if (total > max) p.push(`the rewrite speaks ${total} words; no more than ${max} fit in ${sec(o.durationMs)} s`);
  }

  // 5. no line of the user's also sits outside its tag, where H3 voices it again
  const outside = ` ${words(text.replace(TAG, " ")).join(" ")} `;
  for (const s of src) {
    const w = words(s);
    if (w.length >= 3 && outside.includes(` ${w.join(" ")} `)) {
      p.push(`the line "${clip(s)}" also appears outside its <d> tag`);
    }
  }
  return [...new Set(p)];
}

/** Appended to the system prompt for the one retry. */
export const retryNote = (problems) => `\n\nYour previous answer was rejected: ${problems.join("; ")}. `
  + "Return the complete prompt again, following the OUTPUT CONTRACT exactly.";

/** What the user is told when the retry fails too; their prompt is returned unchanged. */
export function fallbackWarning(problems) {
  const shown = problems.slice(0, 3).join("; ");
  const more = problems.length > 3 ? `; +${problems.length - 3} more` : "";
  return `The rewrite failed its checks (${shown}${more}); your prompt is unchanged.`;
}
