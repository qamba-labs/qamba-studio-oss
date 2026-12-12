// The vendor guides referenced by prompt_guides.js, as lazy chunks so a
// Director turn loads only its own model's documentation.
//
// THE VENDORS' OWN GUIDES ARE NOT IN THIS BUILD (director/knowledge/README.md):
// they are their publishers' documents and this project has no licence to
// redistribute them. Whatever of them is put into director/knowledge under the
// names below is bundled on the next build; whatever is not is simply left
// out of the turn, which then runs on the guide's own summary — the same rule
// worker/llm.py's `_read_knowledge` follows ("a missing doc should weaken the
// turn, not fail the job").
import { loadModelGuideDocs } from "../../director/modelGuide.js";

const modules = import.meta.glob<string>([
  "../../director/knowledge/elevenlabs_v4_guide.md",
  "../../director/knowledge/fish_drama_3_guide.md",
  "../../director/knowledge/flux3_video_editing.md",
  "../../director/knowledge/flux3_video_image_to_video.md",
  "../../director/knowledge/flux3_video_prompting_overview.md",
  "../../director/knowledge/flux3_video_text_to_video.md",
  "../../director/knowledge/gemini_omni_1_1_flash_blog.md",
  "../../director/knowledge/gemini_omni_api_guide.md",
  "../../director/knowledge/gemini_omni_prompt_guide.md",
  "../../director/knowledge/h3_official_base_modes.md",
  "../../director/knowledge/h3_official_ref_mode.md",
  "../../director/knowledge/seedance_2_0_faq_examples.md",
  "../../director/knowledge/seedance_2_0_prompt_guide.md",
  "../../director/knowledge/seedance_2_5_examples.md",
  "../../director/knowledge/seedance_2_5_prompt_guide.md",
  "../../director/knowledge/veo_3_1_api_guide.md",
  "../../director/knowledge/veo_3_1_prompt_guide.md",
  "../../director/knowledge/wan3_examples_edit_extend.md",
  "../../director/knowledge/wan3_examples_first_last_frame.md",
  "../../director/knowledge/wan3_examples_reference.md",
  "../../director/knowledge/wan3_prompt_guide.md",
], { query: "?raw", import: "default" });

const readers = Object.fromEntries(Object.entries(modules)
  .map(([path, read]) => [path.slice(path.lastIndexOf("/") + 1), read]));

export function browserGuideDocs(names: string[]): Promise<string> {
  const here = names.filter((n) => Object.hasOwn(readers, n));
  return here.length ? loadModelGuideDocs(here, readers) : Promise.resolve("");
}
