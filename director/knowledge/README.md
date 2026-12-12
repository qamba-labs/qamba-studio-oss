# Craft guides the planner reads

Every `.md` in this directory is read off disk at run time by
`worker/llm.py::builtin_knowledge` and handed to the planning stages as
grounding. The files here are this project's own: shot grammar, blocking,
VFX staging, the music-video and comedy notes, and a distillation of how a
MiniMax H3 prompt is put together (`h3_prompt_craft.md`).

Which of them load depends on who is in the room — the wizard's expert
checkboxes map to `llm.EXPERTS`, and a medium's own guide always loads. Adding
a file is not enough on its own: name it from an expert's list, from
`MEDIUM_DOCS`, or from a model's entry in `director/prompt_guides.js`.

## The vendor documents are NOT here

`director/prompt_guides.js` names the vendors' own prompt-writing guides for
the models it knows: `h3_official_base_modes.md` and `h3_official_ref_mode.md`
(MiniMax H3), which `worker/llm.py::format_reference` also looks for, and the
hosted video and speech vendors' guides:

- `elevenlabs_v4_guide.md`
- `fish_drama_3_guide.md`
- `flux3_video_editing.md`
- `flux3_video_image_to_video.md`
- `flux3_video_prompting_overview.md`
- `flux3_video_text_to_video.md`
- `gemini_omni_1_1_flash_blog.md`
- `gemini_omni_api_guide.md`
- `gemini_omni_prompt_guide.md`
- `seedance_2_0_faq_examples.md`
- `seedance_2_0_prompt_guide.md`
- `seedance_2_5_examples.md`
- `seedance_2_5_prompt_guide.md`
- `veo_3_1_api_guide.md`
- `veo_3_1_prompt_guide.md`
- `wan3_examples_edit_extend.md`
- `wan3_examples_first_last_frame.md`
- `wan3_examples_reference.md`
- `wan3_prompt_guide.md`

Those are their publishers' documents, in their words; this project has no
licence to redistribute them, so they are not in this repository and not in
the installer.

Nothing breaks without them. `_read_knowledge` returns `""` for a file that is
not there and `format_reference` returns `""` in turn, so a plan runs on the
craft guides alone, and a Director turn runs on the guide's own summary
(`src/lib/directorGuideDocs.ts` leaves a missing document out rather than
refusing the turn); what it loses is the model knowing precisely what its
words compile into. If you want that back, put a vendor's guide in this
directory under exactly the filename `prompt_guides.js` gives it: the worker
picks it up on the next run, and the app's Director on the next build.

Worth knowing either way: the guides are what the planner READS, never what it
writes. The H3 prompt format is produced by deterministic Python
(`worker/h3_prompt.py`), never by a model — see `h3_prompt_craft.md` and the
compiler's own header.
