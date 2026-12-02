// The browser twin must build exactly what the worker builds for the same
// picture. The fixture is written by the REAL Python
// (scripts/gen_atlas_image_golden.py), so nothing here is transcribed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { atlasImageBody, atlasImageCost } from "./atlasImage.ts";

const FIXTURE = JSON.parse(readFileSync(
  new URL("./__fixtures__/atlas_image_bodies.json", import.meta.url), "utf8"));

test("the browser builds the worker's request, body and price, case for case", () => {
  for (const c of FIXTURE.cases) {
    const { endpoint, body } = atlasImageBody(c.endpoints, c.req, c.policy);
    assert.equal(endpoint, c.endpoint, c.name);
    assert.deepEqual(body, c.body, c.name);
    assert.equal(atlasImageCost(body), c.cost_usd, c.name);
  }
});

test("…and refuses what the worker refuses", () => {
  for (const c of FIXTURE.errors) {
    assert.throws(() => atlasImageBody(c.endpoints, c.req, c.policy), undefined, c.name);
  }
});
