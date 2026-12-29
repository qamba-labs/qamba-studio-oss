// Per-model prompt guides — what "write a good prompt" means for each family.
//
// The same plain-JS module shape as personas.js, and for the same reason: it is
// imported by the serverless functions (api/director/enhance.js) and by the
// frontend (so the composer can name the guide it is about to apply and say
// when a model has none), while the worker receives the built string inside the
// llm_task payload. One source of truth, no Python twin, no build step.
//
// Keyed by `model_catalog.family`, not by model id: every MiniMax H3 row —
// local checkpoint, hosted API, fal — wants the same prompt, and a new row in
// an existing family inherits its guide for free.
//
// A guide is mostly a POINTER, not prose. `docs` names files in
// director/knowledge/ that are shipped verbatim from the model vendor —
// MiniMax's own VIDEO_PROMPT_WRITING_GUIDE_base_en.md and _ref_en.md — and the
// caller loads them off disk (the worker already does this for pipeline
// grounding; api/director/enhance.js reads the same files). Only `rules` is
// written here, and only for what the doc does not say: which of the model's
// modes this generation is, and what the composer knows that the doc cannot.
//
// It started as a hand distillation of those docs and that was the bug. A
// paraphrase drops exactly the parts that look like formatting and are
// actually the interface: H3's three-field envelope, `[Shot N] At
// HH:MM:SS.mmm`, `(S1) says: <d>[English] …</d>`, the keyframe alignment line.
// The result read like good prose and did not follow the guide the model was
// trained on. Ship the vendor's text; write only the delta.
//
// On invariant #6: the storyboard pipeline still compiles H3 prompts
// deterministically in worker/h3_prompt.py from structured beats, and nothing
// here changes that. The library composer is the one path with no compiler in
// the loop — handle_clip_gen sends payload.prompt to ComfyUI verbatim — so for
// that path the prompt IS the format, and refusing to write it (as this module
// originally did) just guaranteed a prompt H3 was never trained to read.

/** family -> guide. `kind` disambiguates families that span both (openai). */
import { contractBlock } from "./enhance_contract.js";

export const PROMPT_GUIDES = {
  "minimax-h3": {
    label: "MiniMax H3",
    kind: "video",
    /** the output is the vendor's own envelope, not free prose */
    format: "h3",
    /** vendor guides to load verbatim, by mode; `*` is the default */
    docs: {
      "*": ["h3_official_base_modes.md"],
      r2v: ["h3_official_ref_mode.md", "h3_official_base_modes.md"],
    },
    rules: `Follow the guide above exactly, including its output structure. The
target is a SINGLE generation pass at 24fps with native synchronized audio — at
most 15.08 seconds (362 frames) on the studio's own engine, 15 whole seconds on
MiniMax's API — so write the shots that fit inside one pass, not a scene list. Prefer one shot; add a second only when the prompt genuinely cuts.`,
    modes: {
      t2v: "T2VA. Nothing is supplied — build the timeline from the text alone, and open [Shot 1] by naming the visual style and the initial composition.",
      i2v: "I2VA. <Picture 1> IS the frame at 0.00s and belongs to [Shot 1]. Anchor on it — style, subjects, composition, scene — then develop forward: action onset, continuous development, result. Keep identity, clothing, colours and spatial relationships consistent with it.",
      flf: "FL2VA. Picture 1 opens and Picture 2 closes. Do not describe two static images — supply the motion path between them, and land the final shot on Picture 2's pose, spacing and composition. Favour a single shot so the model can interpolate continuously.",
      r2v: "Full-reference mode: write all six sections. Reference images are numbered <Picture 1>, <Picture 2>… in the order they were attached, and the reusable content abstracted from them gets <Subject N> labels defined in subject_definitions. References carry identity and look; the framing is yours to state.",
      v2v: "A source video is supplied as <Video 1>. Describe the change to apply to it, not the content it already has.",
    },
  },

  "wan2.2": {
    label: "Wan 2.2",
    kind: "video",
    rules: `Wan 2.2 renders a short silent clip (up to ~8s at 16fps). It rewards
short, dense, visual prompts and punishes long ones — the back half of a
paragraph is mostly ignored.

Lead with the subject and what it does, then the setting, then the light, then
one camera move. Keep it under about 60 words. Concrete nouns and materials
beat adjectives. One motion only — the model cannot hold two. No audio cues,
no dialogue, no timestamps: it generates neither sound nor lip sync.`,
    modes: {
      i2v: "The opening frame is supplied. Describe only the motion that starts from it — the subject's movement and one camera move. Do not re-describe the image.",
      t2v: "Establish subject, setting and light in the first clause, then the single motion.",
    },
  },

  "ltx-2.3": {
    label: "LTX 2.3",
    kind: "video",
    rules: `LTX 2.3 renders up to ~10s at 24fps, silent. It follows motion
description closely and drifts when asked for too much at once.

Write one sentence of subject and setting, one of action, one of camera. Name
the light source. Keep the whole prompt under about 80 words. No audio cues, no
dialogue. One camera move, stated plainly ("slow push-in", "static wide").`,
    modes: {
      i2v: "The opening frame is supplied — describe the motion away from it, not the frame itself.",
    },
  },

  "ltx-2.5": {
    label: "LTX 2.5",
    kind: "video",
    rules: `LTX 2.5 renders up to ~10s at 24fps WITH its own audio — describe
the soundscape in the same prose as the picture, never as a separate labelled
section (that is MiniMax H3's format, and LTX was not trained on it).

Write one continuous paragraph in the vendor's own element order: the SHOT
first, then the scene's light and texture, then the action, then who the
people are, then the camera move, then what is heard. Cuts are ordinary
chronology, not timestamps — "then cut to a low wide shot as…" — and each cut
states the new framing. Four to eight sentences (their guidance), under about
120 words.

CARRY THE ACTION TO ITS END, and say how the subjects LOOK once the move is
over — the vendor calls that second part critical for completing a motion, and
it is the one rule whose absence is measurable here. Two shots rendered
without it: an extreme close-up asked for a hand reaching while a second
character dragged her backward, and came back as a perfect close-up of the
first character with the drag never happening; a wide asked for a lateral
track and ended on an unbidden close-up of a bystander whose sheet was
staged. Write "…he drags her out of frame left, leaving her hand alone
against the lattice" and the whole beat arrives.

OPEN WITH THE FRAMING, literally — "The video begins on an extreme close-up
of…". Measured across 13 shots: every stated shot size and camera move came
back correct, so ASK PRECISELY and it obeys. Say how much of the frame the
subject fills on a wide ("occupying about a sixth of the frame height") and it
will hold that. Name one camera move per shot in plain words — push in, truck
alongside, crane up, track backward ahead of them, hold still.

Unlike MiniMax H3 this model WILL do the awkward angles, so do not avoid them:
a canted dutch horizon, a true side profile, and an over-the-shoulder with a
soft foreground shoulder all render correctly.

Name a specific sound SOURCE, not an atmosphere. "Faint room tone" comes back
near-silent; footsteps, a door, rain on metal, a siren all come back present
and correctly balanced.

For speech, put the line in quotes and say the lips move in sync — it is
spoken verbatim and lands lip-synced.`,
    modes: {
      t2v: "Establish subject, setting and light in the first clause; audio rides in the same sentence flow.",
      r2v: "The staged references define the people and the place — do not re-describe their faces or wardrobe, direct what they DO and where the camera is. Identity and art style come from the sheets; you are choosing the camera.",
    },
  },

  // THE HOSTED VIDEO VENDORS SHIP THEIR OWN PROMPT GUIDES, and each is loaded
  // verbatim from director/knowledge/ (source URL + retrieval date in each
  // file's header). `format: "vendor"` is the middle ground between "prose" and
  // "h3": these guides TEACH a structure — shot numbering, timestamps, @-tags
  // for references, a dialogue convention — without defining a fixed envelope,
  // so the rewrite follows the guide instead of being forced into one paragraph
  // (PROSE_RULES forbids exactly the shot lists these vendors recommend).
  // `refLabel` is how each vendor names attached references in the text;
  // `words` is the rewrite's budget, since a 30-second multi-shot pass is not a
  // 130-word paragraph. Only what the studio needs BEYOND the vendor's text goes
  // in `rules` — the guide is the authority.
  "seedance-2": {
    label: "Seedance 2.0",
    kind: "video",
    format: "vendor",
    refLabel: "@Image {n}",
    words: 170,
    docs: {
      "*": ["seedance_2_0_prompt_guide.md"],
      r2v: ["seedance_2_0_prompt_guide.md", "seedance_2_0_faq_examples.md"],
    },
    rules: `Seedance 2.0 renders one pass with its own synchronized sound — speech,
effects and ambience come out of the same generation. Build the shot in the order
the guide's advanced formula gives: subject, action, scene, light and colour,
camera movement, style, quality, constraints.
- Several shots in one pass are written **Shot 1**, **Shot 2** … in order. Do not
  time them in seconds: the vendor states this model does not respond to
  timestamps and that forcing timing can break the render.
- Spoken lines go inside {braces} after the speaker, as the guide's special
  character table shows; keep one language per line.
- Define a subject once and reuse exactly the same label every time it returns.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The opening frame is supplied and fixed — write the motion and change away from it, not a description of what it already shows.",
      r2v: "References are cited in the order attached with the guide's @Image 1 / @Video 1 / @Audio 1 tags, bound to the subject they define the first time it appears.",
    },
  },
  "seedance-2.5": {
    label: "Seedance 2.5",
    kind: "video",
    format: "vendor",
    refLabel: "@Image{n}",
    words: 230,
    docs: {
      "*": ["seedance_2_5_prompt_guide.md"],
      r2v: ["seedance_2_5_prompt_guide.md", "seedance_2_5_examples.md"],
    },
    rules: `Seedance 2.5 renders one pass of up to 30 seconds with synchronized sound
and follows instructions closely. Write it the way its guide does:
- Segment a pass as **Shot N** or with whole-second timestamps (0-3 seconds,
  3-7 seconds …) — this model supports both. Timestamps stay whole seconds and
  inside the pass; do not use them for rapid repeated actions.
- Cite attached references in submission order with the guide's @-tags
  (@Image1, @Video1, @Audio1) at the point each one applies.
- For an edit or an extension, name the change and say what stays unchanged,
  as the guide's editing examples do.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The opening frame is supplied and fixed — write the motion and change away from it, not a description of what it already shows.",
      flf: "The first and last frames are supplied — write the motion path between them and land on the last frame's composition.",
      r2v: "References are cited with @Image1, @Video1, @Audio1 in the order attached. They carry identity and look; the text directs what happens and where the camera is.",
    },
  },
  // The long-pass families that came in through Atlas (2026-12-21). None of the
  // vendors' prompt guides ships here: the rules are what their model pages and
  // schemas state (how a reference is cited, how a long pass is timed).
  happywan: {
    label: "HappyWan",
    kind: "video",
    format: "vendor",
    refLabel: "Image {n}",
    words: 260,
    rules: `HappyWan renders one pass of up to 45 seconds with synchronized sound.
- A long pass is several shots, not one stretched action: write them in order as
  **Shot 1 (00:00-00:06):** and so on, whole seconds, covering the whole pass
  with no gap, each with its own framing and one clear action.
- Cite attached files as Image 1, Video 1, Audio 1, in the order attached, and
  say what each one is for.
- Name who speaks and put the exact words in quotation marks. Say when nobody speaks.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The opening frame is supplied and fixed — write the motion and change away from it, not a description of what it already shows.",
      flf: "The first and last frames are supplied — write the path between them and land on the last frame's composition.",
      r2v: "References carry identity and look; the text says what each one is, what happens, and where the camera is.",
    },
  },
  "muse-video": {
    label: "Muse Video 2",
    kind: "video",
    format: "vendor",
    refLabel: "@Image{n}",
    words: 220,
    rules: `Muse Video 2 renders one pass of up to 30 seconds at 720p with sound.
- Write a pass of more than one shot as **Shot 1 (00:00-00:05):** and so on, whole
  seconds, in order.
- Cite every attached file at the point it applies, as @Image1, @Video1, @Audio1
  in the order attached: a reference the text never names may be ignored.
- It takes no opening or closing frame, so describe how the pass opens.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      r2v: "References are cited with @Image1, @Video1, @Audio1. They carry identity and look; the text directs what happens and where the camera is.",
    },
  },
  // Kling's 4 and 4.5 are prompted differently enough to be two guides under one
  // catalogue family (FAMILY_ALIASES reads the model id): 4 binds numbered
  // references and shares one pass between shots, 4.5 takes frames and no
  // references at all. Sources: Kling's own 4 model guide and Atlas's readmes,
  // read 2026-12-26.
  "kling-4": {
    label: "Kling 4",
    kind: "video",
    format: "vendor",
    refLabel: "@image_{n}",
    words: 220,
    rules: `Kling 4 renders one pass of up to 30 seconds (20 on Flash) and always
with sound: there is no audio switch and no multi-shot switch, so both are
directed in the text. Work in this order:
1. What each attached file is: "@image_1 is Mara. @image_2 is the workshop."
   Files are numbered per kind in the order attached (@image_1, @video_1),
   lower case with an underscore. Say it once, then use the names.
2. The settings of the whole pass: look, light, where the camera lives.
3. What happens, in time order. For more than one shot write **Shot 1
   (0-4s):** and so on, each with its own framing, one action and one camera
   move, and cover the whole pass.
4. What is heard: a line in quotation marks with who says it, in which
   language and in what voice, then the effects and the room.
Write what a camera could see. "He grips the rail until his knuckles whiten"
gives it something to draw; "he is devastated" does not. Say what is there
instead of what is not.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The opening frame is supplied and fixed — write the motion and change away from it, not a description of what it already shows.",
      flf: "The first and last frames are supplied — write the path between them and arrive on the last frame's composition.",
      r2v: "Name every reference at least once as @image_1, @video_1 …. They carry identity and look; the text says what happens and where the camera is.",
    },
  },
  "kling-4.5": {
    label: "Kling 4.5 Preview",
    kind: "video",
    format: "vendor",
    words: 240,
    rules: `Kling 4.5 Preview renders one pass of up to 45 seconds with dialogue,
effects and music in the same generation. It takes a first frame, a last frame
or both, and NO reference pictures, so a person or a place that is not in a
supplied frame exists only in your words: describe them once, fully, and use the
same name every time they return.
- A long pass is several shots, not one stretched action. Write **Shot 1
  (0-6s):** and so on across the whole pass, each with its own framing, one
  clear action and one camera move.
- Give performance as something visible: where the eyes go, what the hands do,
  when the breath catches.
- Put spoken lines in quotation marks with the speaker named and the tone in a
  few words, and say so when nobody speaks.
- Length, size and shape are set outside the prompt. Do not write them in it.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The opening frame is supplied and fixed — write the motion and change away from it, not a description of what it already shows.",
      flf: "The first and last frames are supplied — write the path between them, shot by shot if it cuts, and arrive on the last frame's composition.",
    },
  },
  // PixVerse's own V7 page and API reference and Atlas's readmes, read
  // 2026-12-26. Its separate V7 prompt guide could not be opened.
  pixverse: {
    label: "PixVerse V7",
    kind: "video",
    format: "vendor",
    refLabel: "@Image{n}",
    words: 280,
    rules: `PixVerse V7 renders one pass of up to 60 seconds with speech, effects
and ambience in the same generation. Shots are directed in the text; there is no
multi-shot switch.
- Open with one line for the whole pass: the medium, the light, the palette and
  the lens feel.
- Then the shots in order, each led by its time range ("0-4s:") and covering the
  whole pass with no gap. Give each one framing, one action and one camera move,
  written together as one direction rather than as three lists.
- It follows a cue to a tenth of a second ("at 6.5s the glass tips"). Use that
  only for a moment that has to land; timing every gesture makes it rush.
- Cite an attached file as @Image1, @Video1 or @Audio1: that capital, no gap
  before the number, and ALWAYS a space after it, even before a comma. Written
  any other way it is read as an ordinary word.
- Say what must stay recognisable from each reference: the face, the coat, the
  layout of the room.
- Quote spoken lines, name who says them, and describe the sound you want.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The opening frame is supplied and fixed — write the motion and change away from it, not a description of what it already shows.",
      r2v: "Give every reference its job at the point it applies: \"@Image1 is the main character\", \"follow @Video1 for the camera\", \"@Audio1 is the dialogue\". They carry identity, motion and sound; the text says what happens.",
    },
  },
  wan3: {
    label: "Wan 3.0",
    kind: "video",
    format: "vendor",
    refLabel: "Image {n}",
    words: 220,
    docs: {
      "*": ["wan3_prompt_guide.md"],
      i2v: ["wan3_prompt_guide.md", "wan3_examples_first_last_frame.md"],
      flf: ["wan3_prompt_guide.md", "wan3_examples_first_last_frame.md"],
      r2v: ["wan3_prompt_guide.md", "wan3_examples_reference.md"],
      v2v: ["wan3_prompt_guide.md", "wan3_examples_edit_extend.md"],
    },
    rules: `Wan 3.0 renders one pass of up to 30 seconds and can generate its own
audio. Follow the guide's complete prompt formula and its element conventions:
- References are numbered per type in the order attached — Image 1, Image 2,
  Video 1, Audio 1 — and cited by those names where they apply.
- Mark shots and their timing with the guide's shot/timestamp syntax; end a
  segment with \`hard cut\` or \`dissolve\` when the angle changes.
- Prefer the guide's 2–5 second shot segments. For a longer pass use motivated
  coverage and coherent actions, rather than stretching a segment or padding
  the story with unrelated events.
- Dialogue is the speaker, a speaking verb, a colon and the quoted line, one
  speaker per line. When nobody speaks, write \`No dialogue.\` — otherwise the
  model decides for itself whether someone talks.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The first frame is supplied — follow the guide's first-frame examples: write what moves and changes from it.",
      flf: "The first and last frames are supplied — follow the guide's first-and-last-frame examples: write the path between them and land on the last frame.",
      r2v: "References are cited as Image N / Video N / Audio N (numbered per type, in the order attached) where each applies, as the guide's reference examples show.",
      v2v: "A source video is supplied as Video 1 — follow the guide's editing and extension examples: name the change and keep everything else.",
    },
  },
  "gemini-omni": {
    label: "Gemini Omni Flash",
    kind: "video",
    format: "vendor",
    refLabel: "@Image{n}",
    words: 160,
    docs: {
      "*": ["gemini_omni_prompt_guide.md", "gemini_omni_1_1_flash_blog.md"],
      r2v: ["gemini_omni_prompt_guide.md", "gemini_omni_api_guide.md"],
      v2v: ["gemini_omni_prompt_guide.md", "gemini_omni_api_guide.md"],
    },
    rules: `Gemini Omni Flash renders one short pass (10 to 15 seconds) with native audio,
and edits and extends video as well as generating it. Write the prompt the way
its guide does:
- Cite attached images and clips with the guide's simple tags (@Image1,
  @Video1) where each one applies.
- When an event has to land at a moment, use the guide's timing phrasing, and
  describe the sound you want rather than leaving it to the model.
- If a single scene or continuous shot is requested, put \`Single continuous
  shot. No scene cuts.\` inside the generation prompt itself, not only a note.
- For an edit, name the change and say that everything else stays as it is.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The opening frame is supplied and fixed — write the motion and change away from it, not a description of what it already shows.",
      r2v: "References are tagged @Image1, @Image2 … and @Video1 … in the order attached; say what role each plays, as the guide's tag section shows.",
      v2v: "A source video is supplied — follow the guide's editing or extension prompts: name the change and keep everything else.",
    },
  },
  "veo-3.1": {
    label: "Veo 3.1",
    kind: "video",
    format: "vendor",
    refLabel: "reference image {n}",
    words: 150,
    docs: {
      "*": ["veo_3_1_prompt_guide.md"],
      r2v: ["veo_3_1_prompt_guide.md", "veo_3_1_api_guide.md"],
      flf: ["veo_3_1_prompt_guide.md", "veo_3_1_api_guide.md"],
    },
    rules: `Veo 3.1 renders a clip of 4, 6 or 8 seconds with native audio. Build it
from the guide's elements — subject, action, style, camera motion and
composition, ambiance — and write the audio the way its audio section does:
speech in quotes with the speaker named, sound effects and ambient noise in
their own plain sentences.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The opening frame is supplied and fixed — write the motion and change away from it, not a description of what it already shows.",
      flf: "The first and last frames are supplied — write the motion path between them and land on the last frame.",
      r2v: "Up to three reference images of one person, character or product are attached; describe the subject as the guide's reference-image prompts do and direct what it does.",
    },
  },
  flux3: {
    label: "FLUX 3 Video",
    kind: "video",
    format: "vendor",
    words: 170,
    docs: {
      "*": ["flux3_video_prompting_overview.md", "flux3_video_text_to_video.md"],
      i2v: ["flux3_video_prompting_overview.md", "flux3_video_image_to_video.md"],
      v2v: ["flux3_video_prompting_overview.md", "flux3_video_editing.md"],
    },
    rules: `FLUX 3 renders up to 20 seconds with synchronized audio. Treat the prompt
as directing a scene, not listing objects: what happens, how the subjects move,
how the camera behaves, how it sounds. Pick the guide's format by how much
control the shot needs — a natural-language one-liner by default, labelled
fields to tune specific levers, timesteps (and a HARD CUT where the angle
changes) when action has to land on time.`,
    modes: {
      t2v: "Nothing is supplied — establish the subject, the place and the look in the text.",
      i2v: "The opening frame is supplied and fixed — write the motion and change away from it, not a description of what it already shows.",
      v2v: "A source video is supplied — follow the guide's editing prompts: name the change and keep everything else.",
    },
  },

  krea2: {
    label: "Krea 2 / SDXL",
    kind: "image",
    rules: `This is an SDXL-family still-image model. It reads the front of the
prompt hardest, so the order is: subject, then what the subject is doing and
wearing, then framing and angle, then light, then materials and palette, then
the render style.

Be concrete and physical — named garments with colours, named materials
(wet asphalt, brushed steel, raw silk), a named light source with a direction.
Give the framing in photographic terms (close-up, waist-up, wide, low angle,
overhead). Avoid narrative and camera MOTION language: a still has no push-in
and no "then". Avoid negations — the model cannot subtract; say what IS there.
Keep it under about 70 words; past that, SDXL attention thins out.`,
    modes: {
      edit: "An input image is supplied. Describe only the change you want made to it, and what must stay the same. Do not re-describe the whole picture.",
    },
  },

  sensenova: {
    label: "SenseNova U1.5",
    kind: "image",
    rules: `SenseNova U1.5 is a unified multimodal model: it reads an
instruction the way a language model does, not as a tag stack. Write natural
language, and structure it in three parts.

1. NAME EACH REFERENCE AND ITS ROLE, in the order the images are supplied —
"Image 1 is a location plate of ...", "Image 2 is a character reference sheet
for Mara ...". The model is told nothing about what a picture is FOR unless the
prompt says so, and a plate it mistakes for a subject gets reproduced.
2. STATE THE CHANGE. Say what to make, in full: shot size, camera height and
angle, what fills the frame and roughly how much of it, what the subjects are
doing. It obeys a written camera, so an explicit "reposition the camera, this
is a NEW setup, not the framing of image 1" is worth saying whenever a
reference plate would otherwise be copied.
3. STATE WHAT MUST NOT CHANGE, as its own line — identity and wardrobe from the
character sheet, architecture, materials and palette from the location plate.
This model rewards an explicit preservation list far more than an SDXL-family
model does.

It renders legible text: put any lettering you want in double quotes and say
where it sits. It generates natively at 4K-class sizes (about 4MP), so ask for
composition, not resolution. Long prompts are fine — 150-250 words is normal
and useful here, unlike the ~70-word SDXL budget.`,
    modes: {
      edit: "One or more input images are supplied and the first is the one being edited. Name what changes and then list what is unchanged — camera, framing, everyone's pose and wardrobe, lighting and grade. Do not re-describe the whole picture; the model preserves what it is told to preserve.",
    },
  },

  "minimax-h3-image": {
    label: "MiniMax-H3-Image",
    kind: "image",
    rules: `MiniMax-H3-Image was trained on LONG, dense captions: MiniMax's own
workflow runs every short prompt through a prompt expander (H3-Image-Context-IR)
before generating. So write the expanded caption yourself — 120-250 words of
plain descriptive prose: the subject and what it is doing, the setting and its
materials, the camera (shot size, height, angle, lens feel), the light (source,
direction, quality, time of day) and the overall look. Concrete nouns beat
adjectives; one picture, described as if it already exists.

References are numbered by the order they are supplied and are written as
<Picture 1>, <Picture 2> … in the prompt. Say what each one is FOR ("the woman
from <Picture 1>, wearing the coat from <Picture 2>, in the room shown in
<Picture 3>"). A reference the prompt never names is a picture the model has
no instruction about.

Put any lettering in double quotes and say where it sits — it renders text
well. There is NO negative prompt: say what you want instead of what you do
not. It generates natively at 4MP and above, so describe composition, not
resolution.`,
    modes: {
      edit: "<Picture 1> is the image being edited. Say the one change in full, then list what stays exactly as it is — the people, their faces and clothes, the camera and framing, the light. Do not re-describe the whole picture.",
      r2i: "Several references are supplied. Name each as <Picture N> by its role, then describe the single new frame they compose into.",
    },
  },

  moss: {
    label: "MOSS-Image",
    kind: "image",
    rules: `MOSS-Image reads a long, dense caption: 80-200 words of plain
descriptive prose. Say what the picture is of, what the subject is doing, the
setting and its materials, the framing (shot size, height, angle), the light
and the overall look or medium. Name positions plainly ("on the left", "behind
her"). Put any lettering in double quotes and say where it sits; it writes
English and Chinese. Keep what you do NOT want out of the prompt — there is a
separate negative prompt field for that.`,
    modes: {
      edit: "One picture is supplied and it is the one being edited. Give the change as a direct instruction, then say what stays: \"Change only the red coat to a yellow raincoat. Keep her face, pose, the street and the lighting unchanged.\" Do not describe the whole picture again.",
    },
  },


  ideogram: {
    label: "Ideogram 4.6",
    kind: "image",
    rules: `Ideogram 4.6 is a design and lettering model as much as a photographic
one. Write 80-200 words of plain prose: the kind of picture (photograph,
poster, title card, logo, illustration), the subject and what it is doing, the
setting, the layout (what sits where, what is empty), the light, and the
palette. Put every piece of lettering in double quotes, exactly as it must be
spelled, with its position, size and style of type. There is NO negative
prompt: say what you want instead of what you do not.`,
    modes: {
      edit: "Image 1 is the picture being edited. Describe only the change and what must stay the same (\"Replace the lawn behind the dog from image 1 with a wide sandy beach. Keep the dog, its pose and the collar unchanged\"). Do not re-describe the whole picture.",
      r2i: "Several references are supplied. Call them \"image 1\", \"image 2\" in the order given, say what is taken from each, then describe the single new picture they make.",
    },
  },

  seedream: {
    label: "Seedream",
    kind: "image",
    rules: `Seedream follows natural-language description closely and handles
long prompts better than SDXL-family models, including text rendering in the
image. Write a clear descriptive sentence or two: subject, action, framing,
light, palette, style. State any lettering you want in quotes. Avoid negations
— say what is there.`,
    modes: {
      edit: "An input image is supplied — describe only the change, and what must be preserved.",
    },
  },

  // Nano Banana 3 and Pro: the catalogue family is `gemini`. Google's image
  // generation docs, read 2026-12-26.
  gemini: {
    label: "Nano Banana",
    kind: "image",
    refLabel: "image {n}",
    words: 110,
    rules: `Nano Banana reads an instruction the way a language model does, so
write full sentences, not a keyword stack. Say what the picture is, who or what
is in it and what they are doing, what things are made of, where the light comes
from, and how it is framed (shot size, height, angle). Name what the picture is
FOR when that matters: a poster, a product shot and a film still are different
pictures of one subject.
Put lettering in quotation marks with its position and a description of the
type; it draws text well. There is no negative field, so describe the scene you
want ("an empty street at dawn"), not what to leave out. Size and shape are set
outside the prompt.`,
    modes: {
      edit: "Image 1 is the picture being edited. Name the one element that changes and what it becomes, then say what stays exactly as it is: the face, the pose, the framing, the light. Do not describe the whole picture again.",
      r2i: "Several references are attached. Give each its job by number (\"the woman from image 1, wearing the coat from image 2, in the room from image 3\"), then describe the single new picture.",
    },
  },

  // Kling Image 4: `kling` is one catalogue family for its video and its image
  // models, and a guide is one kind (FAMILY_ALIASES splits them). Kling's image
  // guide and Atlas's readme, read 2026-12-26.
  "kling-image": {
    label: "Kling Image 4",
    kind: "image",
    refLabel: "@image_{n}",
    words: 130,
    rules: `Kling Image 4 rewards specific, physical description. Build a still in
this order: visual style, setting, subject, action, composition, camera angle and
focus, light, texture and palette, and only then the mood. "Realistic" says
little; the grain of the wood and the direction of the light say it for you.
Put lettering in quotation marks, and follow each piece with its typeface style
and where it sits. An exclusion goes in a plain sentence at the end ("no text or
watermark"); there is no negative field.
For a set of related pictures, describe every frame as its own picture and name
the props and clothes that carry across, or they drift and the set can come back
as one grid.`,
    modes: {
      edit: "Attached pictures are @image_1, @image_2 … in order, and one you never name still influences the result, so name each. Say what is replaced and with what, then what keeps its place, colour and size.",
      r2i: "Name each reference as @image_1, @image_2 … with its job. A referenced person needs no long description; say the design must not change.",
    },
  },

  // FLUX.2 dev and klein. BFL's FLUX.2 guide, read 2026-12-26.
  flux2: {
    label: "FLUX.2",
    kind: "image",
    refLabel: "image {n}",
    words: 65,
    rules: `FLUX.2 gives the most weight to what comes first. Write plain sentences
in this order: the subject, what it is doing, the style, then the setting, light
and mood. 30 to 80 words suits most pictures; go past that only for a scene with
many parts.
It has NO negative prompt, and naming a thing tends to add it: write "sharp focus
throughout", not "no blur". Put lettering in quotation marks with its place, size
and style. An exact colour works when it is tied to an object ("a coat in
#8B1E3F") and wanders when it is not. Camera and film-stock words steer the look.`,
    modes: {
      edit: "Image 1 is the picture being edited. State the change directly and in one or two sentences, and name what must stay.",
      r2i: "Say what each picture supplies: the person from image 1, the style of image 2, the room from image 3. Then describe the new picture.",
    },
  },

  // Qwen-Image-Edit 2511. The studio's encoder numbers the pictures itself as
  // "Picture 1", which is the label used when `refLabel` is absent.
  qwen: {
    label: "Qwen Image Edit",
    kind: "image",
    words: 80,
    rules: `Qwen Image Edit follows an instruction about supplied pictures. Vague
edits are what make it unstable, so write the full instruction: the action
(replace, add, remove, turn, restyle), the exact thing and where it is, and what
it becomes in concrete terms. Then the preservation list: face, hair, pose,
clothes, background, light, framing, whichever were not named.
For lettering, quote the old words and the new ones and say the typeface and
colour stay. For people, place them ("on the left", "behind her"). One job per
prompt; two unrelated edits are better as two passes.`,
    modes: {
      edit: "Picture 1 is the picture being edited. Give the change, then what stays the same.",
      r2i: "Up to three pictures are supplied. Say what comes from each (\"the man in Picture 1 wearing the jacket from Picture 2\"), then the framing and the setting of the new picture.",
    },
  },

  // Qwen-Image 2.1. Qwen ships two rewriting models because this one was trained
  // on long captions; the repository and model card, read 2026-12-26.
  qwen21: {
    label: "Qwen Image 2.1",
    kind: "image",
    words: 180,
    rules: `Qwen Image 2.1 was trained on long, detailed captions, and Qwen runs
every short prompt through a rewriter first. Write that long version: 120 to 250
words of plain English prose describing a finished picture. Go through the kind
of picture, the main subject with its colours and materials, each other element
and where it sits, the background, the light, and the framing.
It renders lettering well: quote the exact words and give position, size, colour
and style of type for each piece. For a cut-out, open by saying it is an image
with a transparent background, describe only the subject, and close by saying the
background is transparent.`,
    modes: {
      edit: "The first picture is the one being edited. Describe the change in full, including what the changed area now looks like and how its light matches, then say what is unchanged.",
      r2i: "Several pictures are supplied. Say what is taken from each, in the order given, then describe the new picture at full length.",
    },
  },

  // Anima. CircleStone's model card, read 2026-12-26. Both parts matter to it,
  // so the format is its own rather than a paragraph or a bare tag list.
  anima: {
    label: "Anima",
    kind: "image",
    format: "vendor",
    words: 110,
    rules: `Anima draws anime and illustration, not photographs. A prompt is two
parts, and it wants both:
1. TAGS, comma separated, lower case, spaces instead of underscores, in this
   order: year or period, how many people (1girl, 2boys), character and series,
   artist (with @ in front, or it barely registers), then what is seen: hair,
   clothes, pose, expression, shot, setting, light.
2. Then two or more SENTENCES saying who is where, what they are doing and what
   the background holds. With several characters, name each and describe how they
   look, or their features swap.
Short prompts come back with empty backgrounds. Leave quality words such as
"masterpiece" out. What you do not want goes in the negative prompt, which this
model really reads. It can letter a word or two at most.`,
    modes: {
      t2i: "Tags first, then at least two sentences.",
    },
  },

  // The engine window's SDXL. HiDream and SDXL have no Studio Cloud row; both
  // render on the user's own machine only.
  sdxl: {
    label: "SDXL",
    kind: "image",
    words: 55,
    rules: `SDXL reads the front of the prompt hardest and stops paying attention
after about 60 words. Write short descriptive phrases, separated by commas, in
this order: subject, what it is doing and wearing, framing and angle, light with
a source and a direction, materials and palette, medium or style. Concrete nouns
beat adjectives. A still has no camera moves and no "then". On the Base model put
what you do not want in the negative prompt; Turbo ignores it. It cannot spell,
so do not ask for lettering.`,
    modes: {},
  },

  // HiDream-O1-Image's model card, read 2026-12-26.
  hidream_o1: {
    label: "HiDream O1",
    kind: "image",
    words: 150,
    rules: `HiDream O1 expects a dense, self-contained description, which is what
its own prompt agent writes from a short request. Open with the framing (shot
size, camera height, which way the subject faces), then the subject in detail,
the setting and what fills it, and the light. Around 100 to 180 words of plain
prose. Resolve anything implied: if the picture needs a period, a place or a
known object, say what it looks like. Put lettering in quotation marks and say
what carries it (a sign, a label) and where; it handles long text and layouts.`,
    modes: {
      edit: "The supplied picture is the one being edited. A short direct instruction is enough: name the change and what must stay.",
    },
  },

  // --- music. `kind: "music"` is a third value, not a flavour of image: the
  // output has no framing, no light and no materials, so every rule in the
  // image guides above is wrong for it, and the fallback it would otherwise
  // land on would rewrite a genre brief into a description of a picture.
  //
  // Neither of these is a `format: "h3"`-style envelope — both models take
  // free text — but the two want OPPOSITE shapes of it, which is exactly what
  // a per-family guide is for.
  "minimax-music3": {
    label: "MiniMax Music 3",
    kind: "music",
    rules: `This model reads a CAPTION: prose describing the record as a whole,
in three passes, in this order.

1. Global metadata — genre and sub-genre, tempo in BPM, key and scale, the
   emotional arc across the song, the listening scenario, and the production
   profile (which era's mixing and mastering it sounds like).
2. Vocal details — the singer's gender, timbre and register, how they deliver
   the line, and whether there are harmonies, doubles or ad-libs.
3. Arrangement — the actual instruments, how they enter and evolve, the groove,
   and the space (room, plate, tape, width).

Write it as continuous prose, not a tag stack. Name real instruments and real
production techniques rather than mood adjectives — "brushed drums, upright
bass, Rhodes through a tape delay" carries a record where "chill vibes" does
not. Never write the lyrics here: they are a separate field, and a caption that
contains lines of a song makes the model sing its own production notes.`,
    modes: {
      t2m: "The lyrics, if any, are supplied separately. Describe the record; do not write words for the singer.",
    },
  },

  acestep: {
    label: "ACE-Step 1.5",
    kind: "music",
    // Not "prose", so the shared rewrite rules stop demanding a paragraph —
    // "one continuous paragraph" is the exact opposite of what this wants.
    format: "tags",
    rules: `This model reads TAGS, not prose: a comma-separated list, strongest
first. Cover, roughly in this order — genre and sub-genre, then the lead
instruments and the rhythm section, then the vocal (male/female/duet/none and
its character), then the mood, then the production and era.

Keep each tag two or three words. Do not write sentences, do not write a
narrative, and do not repeat a tag in a longer form. Tempo, musical key and
time signature are SEPARATE typed controls on this model — leave them out of
the tags entirely rather than writing "120 BPM" into the list, where it is
just two more tokens competing with the genre.

Lyrics are a separate field and never belong here.`,
    modes: {
      t2m: "Tags only, comma separated. BPM, key and time signature are set elsewhere — do not name them.",
    },
  },

  yue2: {
    label: "YuE2",
    kind: "music",
    words: 70,
    rules: `YuE2 writes a score from this text and then performs it, so describe
music that could be written down. Give, in plain phrases: the genre, the lead and
backing instruments, the vocal character (male or female, register, tone), the
language it sings in, and the tempo with a BPM. Add the metre and key if they
matter. It plans two voices, a melody and its accompaniment, so a few clear
instruments work better than a full orchestra list.
A vocal description steers the voice without promising a particular singer. Notes
about pronunciation or who sings which line do nothing here or in the lyrics.`,
    modes: {
      t2m: "Lyrics are supplied separately with [verse] and [chorus] tags; empty lyrics make it instrumental.",
    },
  },

  // --- sfx. A fourth kind for the same reason music was a third: a sound
  // effect has no genre, no arrangement and no vocal, so the music rules
  // above rewrite "steel hatch dragging open" into a description of a track.
  "stable-audio-3": {
    label: "Stable Audio 3",
    kind: "sfx",
    rules: `This model reads ONE SENTENCE of sound design — the caption a
library would file the recording under, not a tag stack and not a story.

Write it in this order: the source (what is making the sound), the material it
is made of, the action being done to it, then the acoustic space it happens in.
"Heavy steel hatch dragging open on dry hinges, pneumatic hiss, long concrete
reverb" is the shape. Name materials and mechanisms — steel, canvas, gravel,
servo, ratchet — because those are what the model was trained on; "epic" and
"cinematic" describe a feeling and carry almost no sound.

End with the length, written as "Length: N seconds". The training captions
state it, and a caption that omits it gets a sound that fills the clip by
accident rather than by design.

One sound per generation. Two events in one caption ("footsteps and a door")
come back muddled — render them separately and layer them on the timeline.
No negations, no camera language, no musical key.`,
    modes: {
      t2sfx: "One sound, described as a recording of a real event, ending with its length in seconds.",
    },
  },

  // --- video -> audio. A FIFTH kind, and coercing it to `sfx` produces
  // advice that is wrong in three specific ways rather than merely generic:
  // that guide says to end with "Length: N seconds" (Stable Audio's own
  // training-caption convention — here the length is a knob and comes from the
  // clip), it says ONE sound per generation (a shot has several sources at
  // once and this model is being asked for all of them), and it says no
  // negations (here the negative prompt is a live control at cfg 4.5, and the
  // vendor's own advice is to use it).
  mmaudio: {
    label: "MMAudio",
    kind: "v2a",
    rules: `This model WATCHES THE CLIP. It already knows what is on screen and
when things happen — your text says which of the sounds it could plausibly make
are the ones you want, so write the SOURCES, not the story and not the picture.

"Boots on wet gravel, a chain-link gate rattling, distant traffic" is the
shape: a short comma-separated list of things making noise, most important
first. Name materials and mechanisms — gravel, canvas, servo, ratchet — because
those carry sound; "epic", "cinematic" and "tense" describe a feeling and carry
almost none. Do not describe the shot, the camera or the characters: it can see
those, and words spent on them are words not spent on the audio.

Several sources at once is CORRECT here, unlike a text-to-sound model — the
whole point is a full soundbed that lines up with the frames.

Use the negative prompt, and be specific with it. It is a real control on this
model. "music, speech, voices" is the standard one for a clean effects bed;
"distorted, harsh, hiss" for something gentler.

Do not write dialogue and do not ask for speech — it produces babble rather
than words. A line belongs to the voice pipeline. Do not state the length: the
clip decides it. No camera language, no musical key, no lyrics.`,
    modes: {
      v2a: "A silent clip is supplied — list the sound sources you want to hear in it, most important first.",
    },
  },

  // SPEECH. A fifth kind beside the picture and sound ones: the "prompt" is a
  // spoken LINE and its delivery note, and what each engine does with that
  // note differs enough to change how a line should be written. `docs` names
  // the vendor's own page, which is not in this build (director/knowledge/README.md).
  "fish-drama-3": {
    label: "Fish Audio Drama 3",
    kind: "speech",
    docs: { "*": ["fish_drama_3_guide.md"] },
    rules: `Drama 3 is directed in plain language. The studio puts a line's
delivery note in square brackets IN FRONT of the line, so write the note the
way you would brief a voice actor: the emotion, the intent, the pace, who they
are talking to ("barely holding it together, forcing a smile"; "slow,
dangerously quiet"). One short phrase; no brackets of your own.
A sound or a pause goes in the line exactly where it happens, in parentheses:
(sigh), (laugh), (shaky breath), (pause). The studio respells it for the
model. To change only some words, wrap them in a paired tag inside the line:
<whisper>…</whisper>, <emphasis>, <soft>, <fast>, <slow>, <stress>,
<forceful>. Nothing else in angle brackets.
It clones a voice that already exists and cannot invent one, so a character's
timbre comes from their designed clip; the note changes the performance, not
who is speaking.`,
  },
  "elevenlabs-v4": {
    label: "ElevenLabs v4",
    kind: "speech",
    docs: { "*": ["elevenlabs_v4_guide.md"] },
    rules: `Eleven v4 follows audio tags. The studio puts a line's delivery note
in square brackets IN FRONT of the line, so write the note as a short
direction the model can act on: "annoyed, under his breath", "quietly
curious", "ecstatic", "lower, thoughtful". One short phrase; no brackets of
your own. A sound goes in the line where it happens, in parentheses: (sigh),
(soft chuckle), (giggle); the studio respells it as a tag.
There is no Style or Speed control and no SSML on v4, so pace and weight have
to come from the note and from punctuation: an ellipsis for a trail-off, a
dash for an interruption, short sentences for urgency.
v4 reproduces the voice very closely, flaws included, and a voice may sound
different from its v3 version. Do not ask for an accent in the note and expect
it to hold.`,
  },
  // What each other voice does with a delivery note, from the studio's own
  // engine clients (worker/*_tts.py, dialogue_synth, handlers/tts) and each
  // vendor's page. `cast` is the one line the Director is given: these voices
  // can be a character's, and the note is written before anyone hears it.
  "elevenlabs-v3": {
    label: "ElevenLabs v3",
    kind: "speech",
    cast: `ElevenLabs v3 (voice_provider "elevenlabs" with no el_model): the note becomes ONE performance tag, so name one plain emotion or manner (whispering, weary, sarcastic, excited, angry, frightened, teasing). Anything subtler goes in the words and the punctuation.`,
    rules: `v3 performs one tag per line. The studio turns the delivery note into
that tag by looking for a plain word it knows: whisper, laughing, weary,
sarcastic, excited, curious, angry, sad, crying, pleased, firm, afraid, nervous,
teasing, surprised, annoyed, thoughtful, awed, happy. Use one of those rather
than a sentence; a note with none of them is performed neutrally.
The rest is punctuation: an ellipsis for a pause, a dash for an interruption,
CAPITALS on the one word that is stressed. Sounds go in the line where they
happen: (laugh), (sigh), (cough), (clears throat).`,
  },
  breeze: {
    label: "Breeze TTS 2",
    kind: "speech",
    cast: `Breeze ("breeze"): the note steers the character's own voice, so brief it in one phrase ("tired, barely above a whisper"). Only (sigh), (laugh), (cough) and (clears throat) are performed.`,
    rules: `Breeze speaks a character's designed voice and steers it with the
delivery note, in plain words. One phrase: the emotion, the energy and the pace
("clipped and impatient, talking over him"). Do not describe the voice itself
again; that was settled when it was designed, and asking for another age or
accent pulls it off the character.
It performs four sounds, in parentheses where they happen: (sigh), (laugh),
(cough), (clears throat). Any other bracketed direction is dropped.`,
  },
  "qwen3-tts": {
    label: "Qwen3-TTS",
    kind: "speech",
    cast: `Qwen3-TTS ("qwen"): it cannot act on the note or perform a sound. Put the feeling in the words and the punctuation: short sentences for urgency, an ellipsis for a trail-off, a dash for a break.`,
    rules: `Qwen3-TTS speaks a character's designed voice and CANNOT be steered
line by line: a delivery note never reaches it, and a (sigh) in the line is
removed. The performance has to be in the writing. Short sentences for urgency,
an ellipsis where she trails off, a dash where she is cut off, a question mark
where the voice should rise. Spell numbers and abbreviations the way they are
said.`,
  },
  "openai-tts": {
    label: "OpenAI TTS",
    kind: "speech",
    rules: `This model takes plain instructions beside the line: accent, emotional
range, intonation, speed, tone, whispering. Write one or two sentences the way you
would brief a reader. No tags and no bracketed sounds: they are read aloud.`,
  },
  "fish-s2": {
    label: "Fish Audio S2",
    kind: "speech",
    rules: `The hosted S2 voice uses the cloned recording's own way of speaking and
takes NO direction: a note does nothing and a tag is read aloud. Write the line
exactly as it is said and let punctuation set the pauses. To change the
performance, clone from a recording that already sounds that way.`,
  },
  "fish-s2-local": {
    label: "Fish Speech S2-Pro",
    kind: "speech",
    rules: `S2-Pro clones from the clip and performs one tag in front of the line,
which the studio makes from the delivery note. Use one plain word: whispering,
sarcastic, excited, sad, angry, teasing. Punctuation carries the rest.`,
  },
  voxtral: {
    label: "Voxtral TTS",
    kind: "speech",
    rules: `Voxtral has no delivery control. How a line sounds is the voice you
pick (casual, cheerful or neutral), so choose the voice for the mood and write
the line exactly as it is said. A tag or a note would be read aloud; punctuation
is the only other lever.`,
  },
  openai: {
    label: "GPT Image",
    kind: "image",
    rules: `GPT Image follows plain natural language and prefers a described
scene over a keyword stack. Write two or three sentences: what the picture
shows, how it is framed, how it is lit, and the rendering style. Name colours
and materials. Any lettering goes in quotes. Do not use negations or weight
syntax.`,
    modes: {
      edit: "An input image is supplied — describe only the change you want, and what must stay.",
    },
  },
};

/** Used when the model's family has no guide of its own. */
export const FALLBACK_GUIDES = {
  speech: {
    label: "speech",
    kind: "speech",
    rules: `A spoken line is the words plus one short delivery note. Write the
line as it is said; put how it is said in the note, never in the line.`,
  },
  video: {
    label: "generic video",
    kind: "video",
    rules: `Write one continuous shot. Order: subject and setting, then the
action in present tense, then one camera move, then the light. Concrete nouns
and materials over adjectives. One action and one camera idea — no cut lists,
no timestamps.`,
    modes: {},
  },
  image: {
    label: "generic image",
    kind: "image",
    rules: `Write one still image. Order: subject, then framing and angle, then
light with a named source, then materials and palette, then style. Concrete and
physical. No motion language, no negations.`,
    modes: {},
  },
  music: {
    label: "generic music",
    kind: "music",
    rules: `Describe one piece of music. Order: genre and tempo, then the lead
instruments and rhythm section, then the vocal (or state that it is
instrumental), then the mood and the production era. Name real instruments and
real techniques rather than mood adjectives. Never write lyrics — those are a
separate field.`,
    modes: {},
  },
  v2a: {
    label: "generic video-to-audio",
    rules: `A silent clip is supplied and the model can see it. List the sound
SOURCES you want to hear, most important first, as a short comma-separated
phrase — materials and mechanisms rather than moods. Do not describe the
picture, the camera or the story; it has those. Do not state a length; the clip
decides it. Use the negative prompt to keep things out.`,
    kind: "v2a",
    modes: {},
  },
  sfx: {
    label: "generic sound effect",
    kind: "sfx",
    rules: `Describe ONE sound as a recording of a real event: the source, its
material, the action, then the space it happens in. Concrete mechanisms over
adjectives. End with the length in seconds. One event per generation.`,
    modes: {},
  },
};

/** The kinds `guideFor` can select. Anything else falls back to image, which
 *  is the historical behaviour and right for an unknown still model. */
const GUIDE_KINDS = new Set(["video", "image", "music", "sfx", "v2a", "speech"]);

/** Family strings that name ANOTHER guide. `seedance` was one family for two
 *  models with different prompt grammar (2.0 does not respond to timestamps,
 *  2.5 does), so the catalog split it into `seedance-2` / `seedance-2.5`; a
 *  row still carrying the old string is resolved by its model id. Without an
 *  id it takes the 2.0 guide, whose Shot-N grammar both models follow. */
export const FAMILY_ALIASES = {
  // 2.6 is prompted the way 2.5 is: Shot N, whole-second timestamps, @-tags.
  "seedance-2.6": () => "seedance-2.5",
  // One family, two kinds and two prompt grammars.
  kling: (model, kind) => (kind === "image" ? "kling-image"
    : /4[.-]5/.test(String(model ?? "")) ? "kling-4.5" : "kling-4"),
  elevenlabs: (model) => (/v4/.test(String(model ?? "")) ? "elevenlabs-v4" : "elevenlabs-v3"),
  "fish-drama": () => "fish-drama-3",
  fish: (model) => (/local/.test(String(model ?? "")) ? "fish-s2-local" : "fish-s2"),
  seedance: (model) => (/2[.-]5/.test(String(model ?? "")) ? "seedance-2.5" : "seedance-2"),
};

/** The family a guide lookup should use: aliases resolved, everything else as is. */
export function resolveFamily(family, model, kind) {
  const alias = family ? FAMILY_ALIASES[family] : null;
  return alias ? alias(model, kind) : family;
}

/**
 * The guide that applies to a generation.
 * @param {{family?: string, kind?: string, mode?: string, model?: string}} sel
 *   `model` (a catalog id) only matters for an aliased family.
 * @returns {{id: string, label: string, rules: string, note: string,
 *            format: string, docs: string[], exact: boolean,
 *            refLabel: string, words: number}}
 */
export function guideFor(sel = {}) {
  const kind = GUIDE_KINDS.has(sel.kind) ? sel.kind : "image";
  const family = resolveFamily(sel.family, sel.model, kind);
  const fam = family ? PROMPT_GUIDES[family] : null;
  const hit = fam && fam.kind === kind ? fam : null;
  const g = hit ?? FALLBACK_GUIDES[kind];
  const docs = g.docs ? (g.docs[sel.mode] ?? g.docs["*"] ?? []) : [];
  return {
    id: hit ? family : `_${kind}`,
    label: g.label,
    rules: g.rules,
    note: (sel.mode && g.modes && g.modes[sel.mode]) || "",
    /** "h3" = the vendor envelope; "vendor" = the structure the vendor's own
     *  guide teaches; "tags" = a keyword list; "prose" = one paragraph */
    format: g.format || "prose",
    /** filenames in director/knowledge/ the caller should load and append */
    docs,
    // false means "we are applying general craft, not this model's own guide" —
    // the UI says so rather than implying a guide exists that doesn't.
    exact: !!hit,
    /** how the vendor names attached references, `{n}` = 1-based; "" = the
     *  studio's own "Picture N" */
    refLabel: g.refLabel || "",
    /** rewrite budget in words; 0 = the kind's default */
    words: g.words || 0,
  };
}

/**
 * The instruction line an H3 keyframe mode must open with, verbatim, before a
 * blank line and the fields. Deterministic on purpose: the wording is fixed by
 * the vendor guide and the timestamp has to match the real render duration,
 * which is the caller's arithmetic, not something to ask a model to recall.
 * (worker/h3_prompt.py has the storyboard pipeline's own copy for the compiled
 * path; this one serves the composer, which never reaches that compiler.)
 * @returns {string} empty when the mode supplies no keyframe
 */
export function h3AlignmentLine(mode, durationMs, lastShot = 1) {
  const sec = (Math.max(0, durationMs || 0) / 1000).toFixed(2);
  if (mode === "i2v") {
    return "For the target video, at 0.00 seconds into the target video, "
      + "<Picture 1> (from [Shot 1]) is fully referenced.";
  }
  if (mode === "flf") {
    return "How the reference pictures align with the target video — Picture 1 "
      + `(from Shot 1) aligns with the 0.00-second mark of the target video; `
      + `Picture 2 (from Shot ${lastShot}) aligns with the ${sec}-second mark `
      + "of the target video.";
  }
  return "";
}

/** Does this family ship a guide of its own? (UI copy, not a gate.) */
export const hasGuide = (family, kind, model) => {
  const f = resolveFamily(family, model, kind);
  const g = f ? PROMPT_GUIDES[f] : null;
  return !!g && g.kind === (GUIDE_KINDS.has(kind) ? kind : "image");
};

// A REWRITE MAY NOT INVENT A SCORE. The H3 envelope has a `non_diegetic_music`
// field, and a rewrite asked to write the vendor format fills it — reading
// "cinematic" or "tense" as a request for an orchestral bed. H3 then performs
// that score inside the take, where nothing downstream can separate it from
// the dialogue ("some blocks had minimax music instead of just dialogue").
// Maestro enforces this in code after its own enhance (llm_service.py
// `_enforce_h3_music_request`); so does this. Only the words the USER wrote
// decide, never the model's output. "theme" is deliberately absent from the
// list: "theme park" would let a score through (research/maestro2/
// audio-voice.md §5.4b). No Python twin: the pod's `enhance_prompt` answer
// reaches the user through the browser's `enhancePrompt`, which applies this.
const MUSIC_REQUEST = /\b(?:music|musical|song|songs|score|soundtrack|orchestra|orchestral|instrumental|melody|melodies)\b/i;
// The field runs to the next envelope label at a line start, or to the end.
// Both of the studio's own layouts end on it, but a model's output may not.
// The whitespace before the next label is left where it was.
const MUSIC_FIELD = /(^|\n)[ \t]*non_diegetic_music[ \t]*:[\s\S]*?(?=\s*\n[ \t]*(?:subject_definitions|summary|retention_analysis|detailed_description|integrated_multimodal_description|overall_soundscape)[ \t]*:|\s*$)/i;

/** Did the user's own words ask for music? */
export const requestsMusic = (text) => MUSIC_REQUEST.test(String(text ?? ""));

/**
 * `result` with its music field set to the vendor's "N/A" unless the user asked
 * for music (`source`, the text BEFORE the rewrite) or a reference was mapped to
 * the score (`mapped`). A result with no music field is returned unchanged —
 * the clip path adds one (worker/h3_prompt.with_audio_defaults).
 * @param {string} result
 * @param {string} source
 * @param {{mapped?: boolean}} [o]
 */
export function enforceMusicRequest(result, source, o = {}) {
  const text = String(result ?? "");
  if (o.mapped || requestsMusic(source)) return text;
  if (!/non_diegetic_music[ \t]*:/i.test(text)) return text;
  return text.replace(MUSIC_FIELD, (_m, lead) => `${lead}non_diegetic_music: N/A`);
}

/** True for every guide: what a rewrite is and is not allowed to do. */
const SHARED_RULES = `You rewrite one generation prompt. Rules:
- Return ONLY the rewritten prompt. No preamble, no explanation, no commentary,
  no markdown fences, no surrounding quotes.
- Keep the user's intent, subjects, named characters, locations and story
  beats. You are sharpening what they asked for, not replacing it.
- Add the concrete detail the model needs — framing, light, materials, motion —
  and cut vagueness, meta-instructions and adjectives that carry no image.
- Invent nothing that contradicts the prompt. Where the prompt is silent on
  something the model needs, choose the reading that best serves what is there.
- Never write dialogue that was not asked for. Reproduce dialogue that WAS
  asked for verbatim, punctuation included.`;

/** SHARED_RULES for a CREATIVE H3 rewrite (A11 Change 3): the text is a brief,
 *  so supporting dialogue is allowed, within the budget the contract states.
 *  Quoted lines stay verbatim and a silent request stays silent either way. */
const SHARED_RULES_CREATIVE = SHARED_RULES.replace(
  /- Never write dialogue that was not asked for\. Reproduce dialogue that WAS\n  asked for verbatim, punctuation included\./,
  "- Reproduce dialogue that WAS asked for verbatim, punctuation included. You may\n"
  + "  write supporting dialogue around it, as the OUTPUT CONTRACT below allows.");

/** Models whose prompt is a paragraph of description, not a vendor envelope. */
const PROSE_RULES = `- Output one continuous paragraph. No shot lists, no scene
  headings, no timestamps: this model reads a description, not a script.`;

/** Models whose prompt is a keyword list (ACE-Step). PROSE_RULES is not merely
 *  unhelpful here, it is the opposite instruction — a rewrite told to produce
 *  "one continuous paragraph" produces exactly the thing the tag encoder reads
 *  worst. */
const TAG_RULES = `- Output ONE line: comma-separated tags, strongest first. No
  sentences, no paragraph, no bullet list, no trailing full stop.`;

/** Models whose vendor guide TEACHES a structure without fixing an envelope
 *  (Seedance, Wan 3, Gemini Omni, Veo, FLUX 3). PROSE_RULES would forbid the
 *  shot numbering and timestamps these guides recommend; FORMAT_RULES would
 *  demand an envelope none of them defines. */
const VENDOR_RULES = `- Write the prompt the way this model's own guide teaches: its element
  order, its shot and timing syntax where the shot needs them, its dialogue
  convention and its way of naming attached references. Where the guide offers
  several formats, use the simplest one that carries this shot.
- Plain text only. No JSON, no YAML, no markdown headings or fences.`;

/** Models whose vendor guide defines the output structure (H3). */
const FORMAT_RULES = `- The guide above defines the OUTPUT FORMAT, not just the
  writing style. Reproduce its section names, labels and syntax exactly as it
  specifies them — the field names and their order, the shot markers and cut
  timestamps, the speaker IDs and dialogue tags, the reference labels, the
  quoting of on-screen text. This model was trained on that structure; prose
  that ignores it is a worse prompt no matter how well written.
- Emit the sections as plain text in the guide's order. Do not wrap them in
  JSON, YAML or markdown.`;

/**
 * The system prompt for one enhance turn.
 *
 * `docText` is the vendor guide, loaded from director/knowledge/ by whoever is
 * running the turn — the serverless function off its bundled copy, the worker
 * off the pod's. It is deliberately not bundled into the browser: these files
 * run to 39KB and the browser only ever needs the label.
 *
 * @param {{guide: object, kind: string, mode?: string, modeLabel?: string,
 *          docText?: string, alignment?: string, durationMs?: number,
 *          style?: string, refs?: number, hasStart?: boolean, words?: number,
 *          source?: string, writing?: "faithful"|"creative"}} o
 */
// EXAMPLES ARE FORMAT ONLY (A20). This prompt can carry the vendor's own
// documentation whole, and every worked example in it has subjects, props,
// sounds and settings of its own; one field of that exposure was already met
// (the `non_diegetic_music` cue five of MiniMax's six examples carry, handled
// below). A rewrite takes its content from the prompt it was given.
export const EXAMPLES_FORMAT_ONLY = "The examples in the guide show format only. Take every "
  + "subject, object, name, sound and setting from the prompt you are given, never from an example.";

export function enhanceSystem(o = {}) {
  const g = o.guide ?? guideFor(o);
  const strict = g.format === "h3";
  // The contract, the checks and the creative mode are about the H3 video
  // envelope; any other rewrite keeps the rules it always had.
  const h3Video = strict && o.kind === "video";
  const creative = h3Video && o.writing === "creative";
  const lines = [
    `You are a prompt engineer for ${g.label}.`,
    EXAMPLES_FORMAT_ONLY,
    "",
    creative ? SHARED_RULES_CREATIVE : SHARED_RULES,
    strict ? FORMAT_RULES
      : g.format === "tags" ? TAG_RULES
        : g.format === "vendor" ? VENDOR_RULES : PROSE_RULES,
  ];
  if (o.docText) {
    lines.push("", `--- ${g.label} prompt writing guide (vendor documentation) ---`,
      o.docText, `--- end of guide ---`);
  }
  if (g.rules) lines.push("", g.rules);
  if (g.note) lines.push("", `This generation is ${o.modeLabel || o.mode}: ${g.note}`);
  if (o.durationMs) {
    lines.push("", `The pass is ${(o.durationMs / 1000).toFixed(2)} seconds long. `
      + "Every cut timestamp must fall inside it and increase strictly.");
  }
  if (o.alignment) {
    lines.push("", "Begin the output with this line verbatim, then one blank line, "
      + `then the fields:\n${o.alignment}`);
  }
  if (o.refs && g.refLabel) {
    // The vendor's own spelling, because that is what its model was trained to
    // bind: "@Image1" on Seedance 2.5 and Omni, "Image 1" on Wan 3.
    const lab = (n) => g.refLabel.replace("{n}", String(n));
    lines.push("", `${o.refs} reference image${o.refs === 1 ? " is" : "s are"} attached, `
      + `in this order: ${lab(1)}${o.refs > 1 ? ` to ${lab(o.refs)}` : ""}. Name each one `
      + "that way, at the point in the prompt it applies. They carry identity and look; "
      + "the text still has to say who is in frame and how the shot is framed.");
  } else if (o.refs) {
    lines.push("", `${o.refs} reference image${o.refs === 1 ? " is" : "s are"} attached, `
      + `numbered Picture 1${o.refs > 1 ? `..${o.refs}` : ""} in that order. `
      + "They carry identity and look; the text still has to say who is in frame "
      + "and how the shot is framed.");
  }
  // Only when the mode note hasn't already said it — i2v/flf guides do.
  if (o.hasStart && !g.note) {
    lines.push("", "The opening frame is supplied and fixed — write the change away from it, "
      + "not a description of it.");
  }
  // NO SCORE ON A VIDEO REWRITE, and it goes AFTER the vendor guide because
  // the guide is what argues for one: five of the six worked examples in
  // MiniMax's own documentation carry a `non_diegetic_music` cue, so a
  // rewriter following it faithfully invents a soundtrack every time.
  //
  // A video enhance feeds exactly one path — `handle_clip_gen`, which sends
  // `payload.prompt` to ComfyUI VERBATIM — and that path's own audio default
  // is `non_diegetic_music: N/A`, written by `h3_prompt.with_audio_defaults`
  // ONLY when the prompt does not already carry the field. So an invented cue
  // does not add music to a shot; it OVERRIDES the studio's decision not to
  // bake one. A per-block score cannot be episode-consistent, it fights the
  // real one `score_mix` lays under the whole cut at assembly, and on an
  // extend or a chain it changes at the join — the same reasoning that makes
  // the ref-dialogue path compile music as a bare N/A.
  //
  // INVENTING is what is forbidden, not carrying: a prompt that asks for a
  // score keeps it, which is SHARED_RULES' own "invent nothing" read the
  // right way round. Diegetic sound is untouched — a radio in the shot is
  // something the scene contains, not something scored over it.
  if (o.kind === "video") {
    lines.push("", strict
      ? "DO NOT INVENT A MUSICAL SCORE. Unless the prompt you are given "
        + "already asks for background music, emit the music field exactly as "
        + "`non_diegetic_music: N/A` — whatever the guide's examples show. The "
        + "studio scores the finished cut, so a cue baked into one shot fights "
        + "it and changes at every join. Sound made by something in the shot "
        + "(a radio, an instrument, a speaker) is diegetic: describe it in the "
        + "soundscape field as usual."
      : "DO NOT INVENT A MUSICAL SCORE, soundtrack or background music. Unless "
        + "the prompt you are given already asks for one, write none — the "
        + "studio scores the finished cut, so a cue baked into one shot fights "
        + "it and changes at every join. Sound made by something in the shot "
        + "(a radio, an instrument, a speaker) is diegetic and may be "
        + "described as usual.");
  }
  if (o.style) {
    lines.push("", `The project's style guide, which the result must stay inside:\n${o.style}`);
  }
  if (!strict) {
    // ACE-Step's tags are the short case by a wide margin — a 130-word tag
    // stack is a paragraph wearing commas, and the guide above says so. Music 3
    // wants the fullest of the three: three described passes over one record.
    const words = o.words || g.words
      || (o.kind === "music" ? (g.id === "acestep" ? 35 : 110)
        // An SFX caption is the shortest thing here by design: one source, one
        // action, one space, and the length. Give it a paragraph's budget and
        // the rewrite pads it into a scene, which is the ONE failure mode this
        // model has (two events in a caption come back muddled).
        : o.kind === "sfx" ? 30
          : o.kind === "video" ? 130 : 80);
    lines.push("", `Target length: about ${words} words. Shorter is better than padded.`);
  }
  // THE OUTPUT CONTRACT (A11) goes LAST, after the vendor guide, because it is
  // what the answer is checked against in code (enhance_contract.js): the
  // labels in order, the dialogue grammar, the user's own lines listed word for
  // word, and the music field. `source` is the prompt being rewritten; without
  // it the block still states the labels and the grammar.
  if (h3Video) {
    lines.push("", contractBlock(o.source ?? "", {
      mode: o.mode, alignment: o.alignment, writing: o.writing,
      durationMs: o.durationMs, musicAsked: requestsMusic(o.source ?? ""),
    }));
  }
  return lines.join("\n");
}


/**
 * The system prompt for sharpening a VIDEO EDIT BRIEF.
 *
 * NOT `enhanceSystem`, and the difference is structural rather than one of
 * tone. That one rewrites a PROMPT: on an H3 family it is handed the vendor
 * documentation and told the guide defines the output FORMAT, so it correctly
 * returns the six-section envelope. An edit brief is not a prompt — the studio
 * compiles the envelope itself (`h3_prompt.compile_video_edit`) and
 * interpolates these words into two of its own sentences, "The one change: X."
 * and "Exactly one change is applied: X." So an envelope returned here would
 * be nested inside another envelope, and the render would read as garbage.
 * What this asks for is the CLAUSE that completes those two sentences.
 *
 * The second rule is the one that is easy to get backwards: a rewrite must NOT
 * describe the source shot. The envelope already declares `<Video 1>` fully
 * preserved "except where the requested change applies", so restating the
 * framing, the camera or the subjects re-specifies exactly what is being held
 * — and this file's own record of H3 obeying a picture over a sentence says
 * where that ends up.
 *
 * @param {{refs?: number}} o
 */
/**
 * The system prompt for writing or refining a song's LYRICS.
 *
 * A third shape beside the prompt rewrite and the edit clause, because the
 * music guides forbid exactly this: a style caption must never contain the
 * words ("they are a separate field"), so `enhanceSystem` on a lyric returns a
 * description of a record. This one returns the lyric sheet and nothing else.
 *
 * `style` is the caption the song will be rendered with and `seconds` its
 * length: the section count has to fit the running time, or the model either
 * rushes the words or stops singing halfway.
 */
export function lyricsSystem(o = {}) {
  const seconds = Math.max(0, Number(o.seconds) || 0);
  const style = String(o.style || "").trim();
  return [
    "You write SONG LYRICS for a music model that sings the words it is given.",
    "",
    "The user message is either a brief for a song (a subject, a story, a mood) "
    + "or a draft lyric. From a brief, write the lyric. From a draft, keep its "
    + "story, its images and its best lines and tighten the rest; do not replace "
    + "a draft with a different song.",
    "",
    "- Return the lyric sheet and NOTHING else: no title, no preamble, no notes, "
    + "no code fence.",
    "- Use section tags on their own line, in square brackets: [Intro], [Verse], "
    + "[Pre-Chorus], [Chorus], [Bridge], [Outro]. Put only a section name in a "
    + "tag. Instruments, moods and production notes belong in the style prompt; "
    + "written into a tag or a line they are sung aloud.",
    "- One sung line per line, 4 to 10 words. Lines a singer can breathe "
    + "through; no paragraphs.",
    "- The chorus is the same words each time it returns.",
    "- Concrete images over abstractions; say the thing the song is about.",
    "- Plain words. No stage directions in brackets or parentheses inside a line.",
    seconds
      ? `- The song runs about ${Math.round(seconds)} seconds. Write for that: `
        + "roughly one verse and a chorus per 40 seconds, and fewer sections "
        + "rather than rushed ones."
      : "- Keep it to a length that sings in two to three minutes unless the brief says otherwise.",
    style ? `\nThe song's style, for register and rhythm only (do not quote it):\n${style}` : "",
  ].filter((l) => l !== "").join("\n");
}

export function editSystem(o = {}) {
  const refs = Math.max(0, Number(o.refs) || 0);
  return [
    "You sharpen one VIDEO EDIT INSTRUCTION.",
    "The examples below show format only. Take every subject, object, name, sound "
    + "and setting from the instruction you are given, never from an example.",
    "",
    "The studio is holding a finished shot and will re-render it with the one "
    + "change the writer asks for. Your output is the words that NAME that "
    + "change: they are dropped verbatim into sentences that already read "
    + "\"The one change: …\" and \"Exactly one change is applied: …\", so write "
    + "the clause that completes them.",
    "",
    "- Return that clause and NOTHING else: no preamble, no surrounding "
    + "quotes, no note about what you changed, no trailing full stop.",
    "- Emit NO prompt structure. No field labels (subject_definitions, "
    + "summary, detailed_description, overall_soundscape), no `[video "
    + "editing]` marker, no <Video 1> or <Audio 1> tags, no [Shot N] markers "
    + "and no timestamps. The studio writes all of that around your words.",
    "- Do NOT describe the shot as it already is. Its framing, camera "
    + "movement, subjects, action, timing, lighting and sound are declared "
    + "preserved elsewhere; restating them invites the model to re-decide "
    + "them, which is the one thing an edit must not do. Write only the "
    + "difference.",
    "- Say what the change is TO, concretely — a colour, a garment, an object, "
    + "a position, a speed, a time of day — never that something should be "
    + "\"better\", \"more cinematic\" or \"different\".",
    "- NEVER LEAVE IT AS A REMOVAL, and this is the rule that earns this whole "
    + "turn. The model ADDS what it is told and cannot subtract: \"remove the "
    + "helmet from the floor\", \"no glove\", \"she should not be holding it\" "
    + "and \"only one person in the room\" each put the helmet, the glove, the "
    + "object and the second person into the description the render reads, and "
    + "it draws them. Measured, repeatedly, on this exact path. So write what "
    + "OCCUPIES THE SPACE instead: \"replace the helmet on the floor with the "
    + "same bare floor and scattered dust\", \"her bare hand\", \"her hands "
    + "empty at her sides\", \"the doorway behind her empty\". Name the "
    + "plainest thing the shot would already have there — the surface, the "
    + "wall, the floor, bare skin — and invent no new object to fill the gap. "
    + "That is the SAME request in words the model can perform, so it does not "
    + "count against the rule below about keeping the writer's meaning.",
    "- Do not ADD a change. If the brief names more than one, keep them all: "
    + "dropping what the writer asked for is not yours to do. Invent no third "
    + "— no mood, no camera move, no score, no extra person or object.",
    "- Keep the writer's meaning exactly. Fix spelling and grammar.",
    "- About 30 words. Shorter is better than padded.",
    "",
    refs
      ? `${refs} reference image${refs === 1 ? " is" : "s are"} attached, `
        + `numbered Picture 1${refs > 1 ? `..${refs}` : ""} in that order. Where `
        + "the change means one of them, name it as \"Picture 1\" — that label "
        + "is what binds the instruction to the picture, and a change that "
        + "means a staged reference and never names it is a picture the render "
        + "ignores. Refer to what a picture SHOWS, never to how it is framed."
      : "No reference images are attached, so refer to no picture.",
  ].join("\n");
}
