// `falPriceUsd` against the case table `worker/tests/test_fal_price.py` also
// reads — the twin of `fal_video.price_usd`, so the browser and the worker
// cannot book one fal render at two prices (COSTU-40).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { falPriceUsd } from "./falVideo.ts";

const cases = JSON.parse(readFileSync(new URL("./__fixtures__/fal_price_cases.json", import.meta.url), "utf8")).cases;

test("every shared fal price case", () => {
  for (const c of cases) {
    const got = falPriceUsd(c.pricing, c.body, c.seconds ?? null, c.area ?? null);
    assert.ok(Math.abs(got - c.usd) < 1e-6, `${c.name}: ${got} vs ${c.usd}`);
  }
});
