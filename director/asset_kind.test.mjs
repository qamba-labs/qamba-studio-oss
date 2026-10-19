// The picture rule the director's tools stage by. The CASES live in a fixture
// both languages read — worker/tests/test_director_editing.py runs the Python
// twin `_is_picture` over the same file — so the two cannot pass on different
// tables.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isPictureAsset } from "./asset_kind.js";

const CASES = JSON.parse(readFileSync(new URL("./__fixtures__/picture_cases.json", import.meta.url), "utf8"));

test("the picture rule answers every shared case", () => {
  assert.ok(CASES.length >= 10);
  for (const c of CASES) assert.equal(isPictureAsset(c.asset), c.picture, c.why);
});
