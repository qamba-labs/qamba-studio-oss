import { test } from "node:test";
import assert from "node:assert/strict";
import { inlineSpans } from "./markdownInline.ts";

// The H3 draft the Studio Cloud Director actually wrote on 2026-10-04
// (receipt 8890f6f0), trimmed: its field names are the case this exists for.
const H3_DRAFT = "integrated_multimodal_description: [Shot 1] A lone courier. "
  + "(S1) says: <d>[English] Not this way.</d>\n\noverall_soundscape: rain.\n\n"
  + "non_diegetic_music: N/A\n\n**Duration note:** 10.00 seconds total.";

test("H3's native field names are never read as emphasis", () => {
  assert.deepEqual(inlineSpans(H3_DRAFT), ["**Duration note:**"]);
  assert.deepEqual(inlineSpans("snake_case_name and __init__like_this"), []);
});

test("underscore emphasis still works between words", () => {
  assert.deepEqual(inlineSpans("a _real_ italic and __real bold__."), ["_real_", "__real bold__"]);
  assert.deepEqual(inlineSpans("(_quoted_)"), ["_quoted_"]);
});

test("the other spans are unchanged", () => {
  assert.deepEqual(inlineSpans("`a_b_c` **x** *y* un*frig*ly [l](https://x.y) ![a](asset:12345678-aaaa)"),
    ["`a_b_c`", "**x**", "*y*", "*frig*", "[l](https://x.y)", "![a](asset:12345678-aaaa)"]);
});
