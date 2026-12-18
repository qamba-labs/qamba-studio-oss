// The panel PROMPT, composed in the browser — twin of the prose branch of
// `worker/image_prompt.py`.
//
// WHY THIS EXISTS. The `hosted` edge function moved the studio's provider keys
// off the pod, so a hosted image render is an HTTPS call this machine can drive on
// `lane: "local"`. It did not move the COMPOSER, and the rule that decides
// which jobs can leave the pod is exactly: a hosted image job runs off-pod iff
// its payload is FINISHED — a literal `prompt` and explicit `ref_asset_ids`.
// A panel carried `prompt_spec` plus late-bound `anchors`, so the whole panel
// path stayed pod-only whatever the model, and on GPT Image 2 the pod's
// contribution was an HTTPS call and a B2 upload: $3.36/hr to run a curl.
// `panelSpec.ts` already builds the spec here; this is the missing half.
//
// ONLY THE PROSE BRANCH IS PORTED, and that is a decision rather than a
// shortcut. The bracketed "stack" contract belongs to the SDXL-family models,
// which are local and need the pod anyway; every family this can render for
// (`openai`, `google`) reads sentences. Porting the stack branch would be 76
// more lines that no caller could reach. A family this cannot compose for is
// REFUSED — see `panelPrompt` — never silently given the wrong dialect, which
// is the exact bug that made hosted panels worth fixing in the first place.
//
// IT IS A TWIN, so it is pinned like one: `scripts/gen_panel_golden.py` emits
// real specs through the Python and commits the strings, and
// `panelPrompt.test.ts` asserts this file reproduces them BYTE FOR BYTE. A
// hand-written parity test would only check the cases someone thought of; the
// failure here is a panel that renders fine and differs from the one the pod
// would have drawn, which nothing else in the app can see.

/** `" ".join(str(v).split())` for a non-blank string, else "". */
export function clean(v: unknown): string {
  return typeof v === "string" && v.trim() ? v.trim().split(/\s+/).join(" ") : "";
}

/** Python's `_cap`: SDXL attention thins past ~70 words; cut on a clause,
 *  never mid-phrase.
 *
 *  Two details that are easy to lose and both change the output: under the cap
 *  it returns the ORIGINAL text (not the re-joined words), and the trailing
 *  strip takes any run of spaces, commas and semicolons rather than one. */
export function cap(text: string, words: number): string {
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length <= words) return text;
  const kept = parts.slice(0, words).join(" ");
  const cut = Math.max(kept.lastIndexOf(","), kept.lastIndexOf(";"));
  const out = cut > kept.length * 0.6 ? kept.slice(0, cut) : kept;
  return out.replace(/[ ,;]+$/, "");
}

/** First character up, the rest AS WRITTEN. This was a twin of Python's
 *  `str.capitalize()`, which lowercases every other character — harmless while
 *  every framing was lowercase, and it mangled the first entries that carry a
 *  capital: the solo framings name the person ("Villian rei alone from the
 *  waist up"). Both composers upper the first character only now. */
function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// ── the tables, transcribed from image_prompt.py ───────────────────────────

/** Twin of `SHOT_FRAMING`. Grouped by family exactly as the Python is — the
 *  ORDER here is not the match order, see `BY_LEN`. */
const SHOT_FRAMING: ReadonlyArray<readonly [string, string]> = [
  ["extreme close-up", "EXTREME CLOSE-UP: one detail — eyes, hands, or an object — fills the whole frame; nothing else is legible"],
  ["medium close-up", "MEDIUM CLOSE-UP: head and shoulders fill the frame, cut around mid-chest; the background is soft and secondary"],
  ["close-up", "CLOSE-UP: the face fills most of the frame; little of the surroundings is visible"],
  ["extreme wide", "EXTREME WIDE: the location dominates; any figure is small in the frame and the space around them is the subject"],
  ["medium wide", "MEDIUM WIDE: figures from the knees up, with a clear read of the space they stand in"],
  ["establishing", "WIDE ESTABLISHING: the whole location reads at once; figures occupy less than a third of the frame height"],
  ["wide", "WIDE: the whole location reads at once; figures occupy less than a third of the frame height"],
  ["full", "FULL SHOT: figures head to foot, the location visible around them"],
  ["two-shot", "TWO-SHOT: both figures in frame together from the waist up"],
  ["over-the-shoulder", "OVER-THE-SHOULDER: framed past one figure's shoulder onto the other, who faces camera"],
  ["insert", "INSERT: the object alone, filling the frame"],
  ["medium", "MEDIUM SHOT: figures from the waist up"],
];

/** LONGEST KEY WINS, and the list is not written in that order — it is grouped
 *  by family, which puts "close-up" ahead of "over-the-shoulder". Sorted here
 *  for the same reason the Python sorts it rather than hand-ordering: so a new
 *  entry cannot reintroduce the bug where every "over-the-shoulder close-up"
 *  composed as a plain close-up and the reverse was dropped.
 *
 *  Stable, matching Python's `sorted`: equal-length keys keep source order. */
const BY_LEN = [...SHOT_FRAMING].sort((a, b) => b[0].length - a[0].length);

const SHOT_ANGLES: ReadonlyArray<readonly [string, string]> = [
  ["bird", "seen from directly overhead, looking straight down"],
  ["overhead", "seen from directly overhead, looking straight down"],
  ["high angle", "the camera is above the subject, looking down"],
  ["worm", "the camera is at ground level, looking steeply up"],
  ["low-angle", "the camera is below the subject, looking up"],
  ["low angle", "the camera is below the subject, looking up"],
  ["eye level", "the camera is at the subject's eye level"],
  ["eye-level", "the camera is at the subject's eye level"],
];

/** Twin of `PROSE_FRAMING` — the same sizes said as sentences. */
const PROSE_FRAMING: Record<string, string> = {
  "EXTREME WIDE": "a very wide view where the place itself is the subject and any figures are small and distant",
  "WIDE ESTABLISHING": "a wide establishing view of the whole place, with the figures small in the frame",
  "WIDE": "a wide view of the whole place, with the figures small in the frame",
  "FULL SHOT": "a full-length view showing the figures head to foot with the place around them",
  "MEDIUM WIDE": "a medium-wide view of the figures from the knees up, the space clearly readable behind them",
  "TWO-SHOT": "both figures together in frame from the waist up",
  "MEDIUM SHOT": "the figures from the waist up",
  "OVER-THE-SHOULDER": "framed past one figure's shoulder onto the other",
  "MEDIUM CLOSE-UP": "a medium close-up, head and shoulders",
  "CLOSE-UP": "a close-up where the face fills most of the frame",
  "EXTREME CLOSE-UP": "an extreme close-up of a single detail filling the frame",
  "INSERT": "the object alone, filling the frame",
};

/** Twin of `_SOLO_PROSE`: the framing for a shot that stages exactly ONE
 *  person. The plural framings above ("the figures", "onto the other") drew
 *  that person twice on a reference-editing model — measured on the COSTU
 *  pilot panels (Qwen Image 2.1); the A/B is in `worker/image_prompt.py`. */
const SOLO_PROSE: Record<string, string> = {
  "EXTREME WIDE": "a very wide view where the place itself is the subject and {who} is small and distant",
  "WIDE ESTABLISHING": "a wide establishing view of the whole place, with {who} small in the frame",
  "WIDE": "a wide view of the whole place, with {who} small in the frame",
  "FULL SHOT": "a full-length view showing {who} head to foot with the place around them",
  "MEDIUM WIDE": "a medium-wide view of {who} from the knees up, the space clearly readable behind them",
  "TWO-SHOT": "{who} alone in frame from the waist up",
  "MEDIUM SHOT": "{who} alone from the waist up",
  "OVER-THE-SHOULDER": "framed past a soft, out-of-focus shoulder in the near foreground onto {who}, whose face is the only one visible",
};
/** An over-the-shoulder "behind <that person>" makes them the foreground. */
const SOLO_OTS_BEHIND =
  "framed from behind {who}, their shoulder and the back of their head soft in the near foreground, looking past them {toward}";
const BEHIND = /\bbehind\s+(?:the\s+)?([A-Za-z][A-Za-z'’-]*)/i;
const TOWARD = /\btowards?\s+([^;,.]+)/i;
const SOLO_PRONOUNS = new Set(["her", "him", "them"]);

/** Twin of `_EMPTY_PROSE`: the framing for a shot that stages NOBODY. The
 *  portrait framings ("the face fills most of the frame", "the figures from
 *  the waist up") drew a stranger's face and extra people on a location-only
 *  shot — measured on the COSTU pilot's SURGE_CLIMAX; see image_prompt.py. */
const EMPTY_PROSE: Record<string, string> = {
  "EXTREME WIDE": "a very wide view where the place itself is the subject",
  "WIDE ESTABLISHING": "a wide establishing view of the whole place",
  "WIDE": "a wide view of the whole place",
  "FULL SHOT": "a full view of {what} with the place around it",
  "MEDIUM WIDE": "a medium-wide view of {what}, the space clearly readable around it",
  "TWO-SHOT": "a medium view of {what}",
  "MEDIUM SHOT": "a medium view of {what}, filling about half the frame",
  "OVER-THE-SHOULDER": "a medium view of {what}",
  "MEDIUM CLOSE-UP": "a medium close-up of {what}",
  "CLOSE-UP": "a close-up where {what} fills most of the frame",
  "EXTREME CLOSE-UP": "an extreme close-up of {what} filling the frame",
  "INSERT": "{what} alone, filling the frame",
};
const SHOT_SUBJECT =
  /\b(?:shot|close-up|closeup|insert|view)\s+(?:on|of)\s+(.+?)(?=\s+(?:at|from)\s+(?:a\s+|an\s+)?(?:low|high|eye|slight|dutch|worm|overhead|bird)|[;,.]|$)/i;
const DETAIL_SIZES = ["CLOSE-UP", "EXTREME CLOSE-UP", "INSERT", "MEDIUM CLOSE-UP"];

/** Twin of `empty_prose_framing`. */
export function emptyProseFraming(head: string, camera?: unknown): string | null {
  const h = String(head ?? "").trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(EMPTY_PROSE, h)) return null;
  const tmpl = EMPTY_PROSE[h];
  const m = SHOT_SUBJECT.exec(String(camera ?? ""));
  let what = m ? m[1].trim() : "";
  if (tmpl.includes("{what}") && !what) {
    what = DETAIL_SIZES.includes(h) ? "a single detail of the place" : "the place";
  }
  return tmpl.replace("{what}", () => what);
}

/** Twin of `detail_prose_framing`: a close-up whose subject is not a face. */
export function detailProseFraming(head: string, camera: unknown, names: string[]): string | null {
  const h = String(head ?? "").trim().toUpperCase();
  if (!DETAIL_SIZES.includes(h)) return null;
  const m = SHOT_SUBJECT.exec(String(camera ?? ""));
  if (!m) return null;
  const what = m[1].trim();
  const bare = what.replace(/['’]s\s+face$/i, "").trim().toLowerCase();
  const people = new Set<string>();
  for (const n of names ?? []) {
    people.add(String(n).toLowerCase());
    for (const t of String(n).match(/[A-Za-z][A-Za-z'’-]*/g) ?? []) {
      if (t.length >= 3) people.add(t.toLowerCase());
    }
  }
  if (people.has(bare)) return null;
  return EMPTY_PROSE[h].replace("{what}", () => what);
}

/** Twin of `solo_prose_framing`. `head` is the size key, `who` the one staged
 *  person, `camera` the planner's camera line (read only for "behind X"). */
export function soloProseFraming(head: string, who: string, camera?: unknown): string | null {
  const h = String(head ?? "").trim().toUpperCase();
  const w = String(who ?? "").trim();
  if (!w || !Object.prototype.hasOwnProperty.call(SOLO_PROSE, h)) return null;
  if (h === "OVER-THE-SHOULDER") {
    const cam = String(camera ?? "");
    const m = BEHIND.exec(cam);
    if (m) {
      const word = m[1].replace(/['’]s$/, "").toLowerCase();
      const tokens = new Set((w.match(/[A-Za-z][A-Za-z'’-]*/g) ?? [])
        .filter((t) => t.length >= 3).map((t) => t.toLowerCase()));
      if (tokens.has(word) || SOLO_PRONOUNS.has(word)) {
        const t = TOWARD.exec(cam);
        const toward = t ? `toward ${t[1].trim()}` : "into the scene";
        return SOLO_OTS_BEHIND.replace("{who}", () => w).replace("{toward}", () => toward);
      }
    }
  }
  return SOLO_PROSE[h].replace("{who}", () => w);
}

const PLATE_MOVE = "Reposition the camera inside this location and shoot a new setup";
const PLATE_MOVE_TAIL =
  "The reference plate establishes what the place is made of, not where this camera stands";

/** Camera prose → [framing, angle]. The planner writes size, angle AND the
 *  official motion grammar; motion is meaningless in a still and dilutes what
 *  is not, so only the first two survive. */
export function shotFraming(camera: unknown): [string, string] {
  const cam = clean(camera).toLowerCase();
  const size = BY_LEN.find(([k]) => cam.includes(k))?.[1] ?? "";
  const angle = SHOT_ANGLES.find(([k]) => cam.includes(k))?.[1] ?? "";
  return [size, angle];
}

/** Twin of `_STILL_EFFECT` — what a moving camera or a slow shutter produces,
 *  which a still can only render as a smear. */
const STILL_EFFECT =
  /\b(?:motion[- ]?blur(?:red|ring|s)?|speed[- ]?lines?|long[- ]?exposures?|camera[- ]?shak(?:e|es|ing|y)|blur(?:red|ry)?[- ]effects?)\b/i;
const STILL_EFFECT_ALL = new RegExp(STILL_EFFECT.source, "gi");
/** One clause with the punctuation and space after it; the pieces rejoin to
 *  the text exactly. */
const ACTION_PIECE = /[^,;.!?…]*[,;.!?…]*\s*/g;
const PIECE_PARTS = /^([\s\S]*?)([,;.!?…]*)(\s*)$/;
const ENDS_SENTENCE = /[.!?…]/;

function pieceParts(piece: string): [string, string, string] {
  const m = PIECE_PARTS.exec(piece)!;
  return [m[1], m[2], m[3]];
}

/** Twin of `still_action`: a panel's action with every clause that asks for a
 *  motion effect ("motion blur", "speed lines", "the camera shakes", "a long
 *  exposure") taken out, since a panel is a still and renders the effect as a
 *  smear its block then inherits. Untouched when it names none. A dropped
 *  clause that ended its sentence hands its full stop to the clause before
 *  it; a clause that now opens a sentence is capitalised; when every clause
 *  names an effect only the effect words go. Panels only — a VIDEO prompt
 *  keeps "camera shake", which there is a real instruction. */
export function stillAction(text: string): string {
  if (!text || !STILL_EFFECT.test(text)) return text;
  const kept: string[] = [];
  let origStart = true;
  for (const raw of text.match(ACTION_PIECE) ?? []) {
    let piece = raw;
    if (!piece) continue;
    const [body, delim, space] = pieceParts(piece);
    const ends = ENDS_SENTENCE.test(delim);
    if (STILL_EFFECT.test(body)) {
      if (ends && kept.length) {
        const [pb, pd] = pieceParts(kept[kept.length - 1]);
        if (!ENDS_SENTENCE.test(pd)) {
          kept[kept.length - 1] = pb + delim.replace(/[,;]/g, "") + space;
        }
      }
      origStart = ends;
      continue;
    }
    const newStart = !kept.length || ENDS_SENTENCE.test(pieceParts(kept[kept.length - 1])[1]);
    if (newStart && !origStart) piece = piece.slice(0, 1).toUpperCase() + piece.slice(1);
    kept.push(piece);
    origStart = ends;
  }
  const out = kept.join("").trim().replace(/[\s,;]+$/, "");
  if (out) return out;
  const words = text.replace(STILL_EFFECT_ALL, "").replace(/\s{2,}/g, " ");
  return words.replace(/\s+([,;])/g, "$1").replace(/^[ ,;]+|[ ,;]+$/g, "");
}

// ── the composer ──────────────────────────────────────────────────────────

export interface PanelSpecLike {
  size?: unknown; camera?: unknown; action?: unknown;
  style?: unknown; time_of_day?: unknown; plate?: unknown;
  cast?: Array<{ name?: unknown; identity?: unknown }> | null;
  location?: { name?: unknown; identity?: unknown } | null;
  world?: { palette?: unknown; era?: unknown } | null;
  [k: string]: unknown;
}

/** Twin of `_panel_prose`: a panel for a model that reads sentences.
 *
 *  Written to HiDream-O1's published guidance and shared by GPT Image and
 *  Gemini — coherent descriptive sentences rather than tag fragments, spatial
 *  relationships carried by clauses, the camera stated plainly, style at the
 *  END, 50-75 tokens. */
export function panelProse(spec: PanelSpecLike): string {
  const [size, angle] = shotFraming(spec.size || spec.camera);
  const head = size ? size.split(":")[0] : "";
  let frame = PROSE_FRAMING[head] ?? "";
  const loc = (spec.location && typeof spec.location === "object" ? spec.location : {}) as
    { name?: unknown; identity?: unknown };
  const place = clean(loc.name);
  const placeDesc = clean(loc.identity);
  const names = (spec.cast ?? []).map((c) => clean(c?.name)).filter(Boolean);
  const who = names.slice(0, 3).join(" and ");
  // One person staged and nobody else in the cast: say them, not "the figures".
  if (names.length === 0) {
    // Nobody staged: frame the shot's own subject, not a face that is not there.
    frame = emptyProseFraming(head, spec.camera) ?? frame;
  } else {
    const detail = detailProseFraming(head, spec.camera, names);
    if (detail) {
      // A close-up on a hand, a prop, a screen: frame that, not a face.
      frame = detail;
    } else if (names.length === 1 && spec.cast_complete) {
      // One person staged and nobody else in the cast: say them, not "the figures".
      frame = soloProseFraming(head, names[0], spec.camera) ?? frame;
    }
  }

  const out: string[] = [];
  // With a location plate staged the framing has to be an INSTRUCTION TO MOVE
  // THE CAMERA rather than a description of a picture. Same words either way;
  // what changes is whether the sentence commands or narrates, and that is the
  // whole difference between a new vantage and a copy of the plate.
  const plate = clean(spec.plate);
  if (plate && frame) {
    out.push(`${PLATE_MOVE}: ${frame}${angle ? `, ${angle}` : ""}. ${PLATE_MOVE_TAIL}.`);
  } else if (plate) {
    out.push(`${PLATE_MOVE}${angle ? `, ${angle}` : ""}. ${PLATE_MOVE_TAIL}.`);
  } else if (frame) {
    out.push(capitalize(frame) + (angle ? `, ${angle}` : "") + ".");
  }
  // The place carries the frame on a wide, so it leads and keeps its
  // distinguishing clause — trimmed, because the cap is the whole point.
  if (place) {
    out.push(`The location is ${place}${placeDesc ? `, ${cap(placeDesc, 22)}` : ""}.`);
  }
  const action = (stillAction(clean(spec.action)) || "the scene continues").replace(/\.+$/, "");
  out.push((who ? `${who}: ` : "") + cap(action, 30) + ".");
  const tod = clean(spec.time_of_day);
  if (tod) out.push(`It is ${tod}.`);
  const style = clean(spec.style) || "cinematic";
  const world = (spec.world && typeof spec.world === "object" ? spec.world : {}) as
    { palette?: unknown };
  const pal = clean(world.palette);
  const art = "aeiou".includes(style.slice(0, 1).toLowerCase()) ? "an" : "a";
  const styled = `In the style of ${art} ${style} storyboard frame`
    + (pal ? `, ${cap(pal, 8)}` : "") + ".";
  // Twin of A21's arm (`style_position: "lead"`): the same sentence, first.
  if (spec.style_position === "lead") out.unshift(styled);
  else out.push(styled);
  return out.join(" ");
}

/** Families this file can compose for — the ones SHAPES marks "prose" AND
 *  that a hosted render can reach. `h3` and `sensenova` are prose too and are
 *  deliberately absent: they are local models, they go to the pod, and `h3`
 *  takes a different branch there (`_h3_panel`) that is not ported. */
export const PROSE_FAMILIES = ["openai", "google"] as const;

/**
 * One panel prompt, or a refusal.
 *
 * REFUSES rather than falling back, and that is the whole safety property. The
 * bug this replaces is a model being handed the wrong dialect in silence —
 * hosted rows took the "stack" default for their entire life because SHAPES
 * had no entry for a catalog id. A caller that reaches this with a family it
 * cannot compose for has a routing bug, and a wrong-but-plausible prompt is
 * the one outcome that would hide it.
 */
export function panelPrompt(spec: PanelSpecLike, family: string): string {
  if (!(PROSE_FAMILIES as readonly string[]).includes(family)) {
    throw new Error(
      `panelPrompt cannot compose for "${family}" — only ${PROSE_FAMILIES.join("/")}. `
      + "Every other family composes on the worker (worker/image_prompt.py).");
  }
  if (hasBlocking(spec)) return panelBlocked(spec, family);
  const body = panelProse(spec);
  const b = blockingClause(spec);
  return b ? `${body} ${b}` : body;
}

/** Twin of `image_prompt.BLOCKING_LABEL` / `BLOCKING_RULE`: what a prompt says about a staged 3D
 *  blocking frame, which is always the FIRST staged picture. Pinned by the golden fixture. */
export const BLOCKING_LABEL = "a rough 3D blocking render of this exact shot";
export const BLOCKING_RULE = "Copy from the blocking render only the camera (its position, height, angle, lens "
  + "and framing) and where each person and object is and how they are posed. Copy "
  + "nothing else from it: not its colours, clay bodies, simple shapes, textures or "
  + "lighting. Draw the people, costumes, props and place from the other references "
  + "and the words.";

/** Twin of `image_prompt.blocking_clause`: '' when the spec carries no `blocking`. */
export function blockingClause(spec: PanelSpecLike): string {
  const b = (spec as { blocking?: unknown }).blocking;
  if (!b || typeof b !== "object") return "";
  const key = clean((b as { key?: unknown }).key);
  return `The first reference image is ${BLOCKING_LABEL}. ${BLOCKING_RULE}` + (key ? ` ${key}` : "");
}

/** Twins of `image_prompt.BLOCKED_*`: what a sentence-reading model is told when a blocking frame is
 *  staged first. The frame IS the camera, so the prompt leads with it and describes no camera of its
 *  own (see `_panel_blocked` for the measurement). Pinned by the golden fixture. */
export const BLOCKED_USE = "Use its camera exactly: the same position, height, angle, lens and framing. Put "
  + "each person where it shows them, facing and posed the way it shows them.";
export const BLOCKED_SKIP = "It is only a stand-in: copy nothing else from it, not its colours, clay bodies, "
  + "simple shapes, textures or lighting. Never draw a person in their clay colour; "
  + "dress and draw each one from their own description and character sheet.";
const BLOCKED_TIE = (pic: string) =>
  `Where these words and ${pic} disagree about the camera or about where someone is, follow ${pic}.`;
export const BLOCKED_KEEP = "Keep each person's face and hair exactly as in their sheet, and their costume as "
  + "described here wherever the sheet does not show it, and keep the place's design "
  + "exactly as in its picture.";
export const BLOCKED_ONE = "One single frame: no split screen, no panels, no borders, no captions, no lettering "
  + "and no names written in the picture.";

function hasBlocking(spec: PanelSpecLike): boolean {
  const b = (spec as { blocking?: unknown }).blocking;
  return !!b && typeof b === "object";
}

/** Twin of `image_prompt._panel_blocked`: a panel with a 3D blocking frame staged FIRST. */
export function panelBlocked(spec: PanelSpecLike, family: string): string {
  const pic = (n: number) => (family === "h3img" ? `<Picture ${n}>` : `image ${n}`);
  const first = pic(1);
  const key = clean(((spec as { blocking?: { key?: unknown } }).blocking ?? {}).key);
  let lead = `${first.slice(0, 1).toUpperCase()}${first.slice(1)} is ${BLOCKING_LABEL}. ${BLOCKED_USE}`;
  if (key) lead += ` ${key}`;
  const out: string[] = [`${lead} ${BLOCKED_SKIP} ${BLOCKED_TIE(first)}`];
  const action = (stillAction(clean(spec.action)) || "the scene continues").replace(/\.+$/, "");
  out.push(`The shot: ${action}.`);
  for (const c of (spec.cast ?? []).slice(0, 6)) {
    if (!c || typeof c !== "object") continue;
    const nm = clean(c.name), ident = clean(c.identity);
    if (nm && ident) out.push(`${nm}: ${ident.replace(/\.+$/, "")}.`);
  }
  const loc = (spec.location && typeof spec.location === "object" ? spec.location : {}) as
    { name?: unknown; identity?: unknown };
  const place = clean(loc.name), placeDesc = clean(loc.identity);
  if (place) out.push(`The place is ${place}${placeDesc ? `: ${placeDesc.replace(/\.+$/, "")}` : ""}.`);
  const tod = clean(spec.time_of_day);
  if (tod) out.push(`It is ${tod}.`);
  let labels = (Array.isArray(spec.refs) ? spec.refs : []).map((r) => clean(String(r))).filter(Boolean);
  if (labels.length && labels[0] === BLOCKING_LABEL) labels = labels.slice(1);
  if (labels.length) {
    const listed = labels.slice(0, 15).map((lab, i) => `${pic(i + 2)} is ${lab}`).join("; ");
    out.push(`References: ${listed}. ${BLOCKED_KEEP}`);
  }
  out.push(BLOCKED_ONE);
  const style = clean(spec.style) || "cinematic";
  const world = (spec.world && typeof spec.world === "object" ? spec.world : {}) as { palette?: unknown };
  const pal = clean(world.palette);
  const art = "aeiou".includes(style.slice(0, 1).toLowerCase()) ? "an" : "a";
  const styled = `In the style of ${art} ${style} storyboard frame` + (pal ? `, ${cap(pal, 8)}` : "") + ".";
  if (spec.style_position === "lead") out.unshift(styled);
  else out.push(styled);
  return out.join(" ");
}

// ── what actually resolved ────────────────────────────────────────────────

/** One staged reference, as `resolveAnchors` reports it back. */
export interface Taken { entry_id: string; role: string | null }
/** A late-bound anchor, as `panelSpec` emits it. */
export interface Anchor { entry_id: string; roles?: string[]; first?: boolean }

/** Twin of `image_prompt.ENVIRONMENT_ROLES`. */
const ENVIRONMENT_ROLES = ["master", "alt_angle", "detail", "atmosphere"];

export interface FinalizeSpec {
  plate?: unknown;
  ref_subjects?: Array<{ name?: unknown; kind?: unknown } | null> | unknown;
  refs?: unknown;
  cast_complete?: unknown;
  [k: string]: unknown;
}

/**
 * The spec as it should be COMPOSED, given what actually resolved.
 *
 * Twin of `handlers/images.finalize_spec`, which was extracted from
 * `handle_image_gen` precisely so an early-composing caller applies the same
 * rules instead of a second reading of them. Pure. Every rule in it was a
 * measured bug:
 *
 *  * **the plate is corrected to what is on file** — `roles` is a preference
 *    order, so the envelope would otherwise describe a plate nobody staged;
 *  * **the subject list is pruned to the anchors that resolved** — the H3
 *    envelope binds `<Subject N>` to `<Picture N>` BY POSITION, and on Rei E4
 *    a discarded draft left a variant anchoring nothing, so "Guide Rei must
 *    match `<Picture 2>`" bound her to the location plate and she rendered as
 *    a clone. `cast_complete` goes with it: with someone unsheeted, "no other
 *    people" contradicts an action still naming them.
 *
 * Only the plate correction currently reaches the prose branch this file's
 * caller composes with — but the whole rule set is mirrored anyway, because
 * "the part that happens not to matter today" is precisely what rots.
 */
export function finalizeSpec<T extends FinalizeSpec>(
  spec: T, planned: Anchor[] | null | undefined, taken: Taken[], hasRefs: boolean,
): T {
  let out: T = spec;
  if (hasRefs) out = { ...out, from_ref: true };
  if (out.plate) {
    const got = taken.find((t) => t.role && ENVIRONMENT_ROLES.includes(t.role))?.role;
    if (got && got !== out.plate) out = { ...out, plate: got };
  }
  const subjects = out.ref_subjects;
  if (Array.isArray(planned) && Array.isArray(subjects) && subjects.length === planned.length) {
    const resolved = new Set(taken.map((t) => t.entry_id));
    const keep = planned.map((a, i) => [a, i] as const)
      .filter(([a]) => a && resolved.has(a.entry_id)).map(([, i]) => i);
    if (keep.length !== planned.length) {
      const refs = out.refs;
      out = {
        ...out,
        ref_subjects: keep.map((i) => subjects[i]),
        ...(Array.isArray(refs) && refs.length === planned.length
          ? { refs: keep.map((i) => refs[i]) } : {}),
      };
      delete (out as Record<string, unknown>).cast_complete;
    }
  }
  return out;
}
