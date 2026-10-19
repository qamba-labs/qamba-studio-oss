// THE TWIN PIN for fal image rows whose modes are separate endpoints
// (Seedream 5's `text-to-image` and `edit`). The fixture is written by the REAL
// Python — `seedream.build_request` via `gen_hosted_video_golden.py` — and
// carries the spec, the request and the body (or the refusal), so nothing here
// is transcribed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FalImageError, falImageRequest, type FalImageSpec } from "./falImage.ts";

interface Case {
  name: string; row: string; spec: FalImageSpec;
  req: { prompt: string; mode?: string; width?: number | null; height?: number | null;
         refs?: string[] };
  endpoint?: string; served_mode?: string; body?: Record<string, unknown>; error?: string;
}
const CASES: Case[] = JSON.parse(readFileSync(
  new URL("./__fixtures__/hosted_video_bodies.json", import.meta.url), "utf8")).fal_image;

test("the image fixture is not empty, and carries a refusal", () => {
  assert.ok(CASES.length >= 4, `only ${CASES.length} image cases`);
  assert.ok(CASES.some((c) => c.error), "no refusal case — the edit guard is unpinned");
});

for (const c of CASES) {
  test(`fal image request matches the worker: ${c.name}`, () => {
    if (c.error) {
      assert.throws(() => falImageRequest(c.spec, c.req), (e: unknown) =>
        e instanceof FalImageError && e.message === c.error);
      return;
    }
    const r = falImageRequest(c.spec, c.req);
    assert.equal(r.endpoint, c.endpoint);
    assert.equal(r.mode, c.served_mode);
    assert.deepEqual(r.body, c.body);
  });
}

test("references never reach the text-to-image endpoint", () => {
  // It does not declare `image_urls`, so fal would drop them and render a
  // picture that ignores every reference.
  const spec: FalImageSpec = { endpoints: { t2i: "x/t2i", edit: "x/edit" },
                               images: "image_urls" };
  assert.equal(falImageRequest(spec, { prompt: "p", mode: "t2i", refs: ["R"] }).endpoint, "x/edit");
  assert.equal(falImageRequest(spec, { prompt: "p", mode: "t2i" }).body.image_urls, undefined);
});

test("a missing endpoint is refused rather than substituted", () => {
  const spec: FalImageSpec = { endpoints: { t2i: "x/t2i" }, images: "image_urls" };
  assert.throws(() => falImageRequest(spec, { prompt: "p", refs: ["R"] }), FalImageError);
});
