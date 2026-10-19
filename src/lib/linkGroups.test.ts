// node --test src/lib/linkGroups.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { clipPlays, expandToGroups, linkGroupOf, remapGroups } from "./linkGroups.ts";

const clips = [
  { id: "pic", link_group_id: "g1" }, { id: "title", link_group_id: "g1" }, { id: "music", link_group_id: "g1" },
  { id: "solo", link_group_id: null }, { id: "b", link_group_id: "g2" }, { id: "c", link_group_id: "g2" },
];

test("pressing any member selects the whole group", () => {
  assert.deepEqual(linkGroupOf(clips, clips[1]).sort(), ["music", "pic", "title"]);
  assert.deepEqual(linkGroupOf(clips, clips[3]), ["solo"]);
});

test("a selection widens to whole groups, order kept", () => {
  assert.deepEqual(expandToGroups(clips, ["solo", "c"]), ["solo", "b", "c"]);
  assert.deepEqual(expandToGroups(clips, ["gone"]), ["gone"]);
});

test("a pasted group is regrouped under a NEW id; a lone member is not a group", () => {
  let n = 0;
  const fresh = () => `new${++n}`;
  assert.deepEqual(remapGroups(["g1", "g1", null, "g2"], fresh), ["new1", "new1", null, null]);
});

test("a disabled clip does not play; everything else does", () => {
  assert.equal(clipPlays({ disabled: true }), false);
  assert.equal(clipPlays({ disabled: false }), true);
  assert.equal(clipPlays({}), true, "a row from before the column plays");
});

// The render's twin of clipPlays, pinned to its source.
import { readFileSync } from "node:fs";
test("the render skips disabled clips on V1 and on the audio lanes", () => {
  const py = readFileSync(new URL("../../worker/handlers/render.py", import.meta.url), "utf8");
  assert.match(py, /clips = \[c for c in clips if not c\.get\("disabled"\)\]/);
  assert.match(py, /\[c for c in sb\.get\(f"clips\?track_id=eq\.\{t\['id'\]\}&order=t_start_ms"\)\s*\n?\s*if not c\.get\("disabled"\)\]/);
});
