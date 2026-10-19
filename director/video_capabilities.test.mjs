// The browser half of the capability contract answers the shared golden
// cases; worker/tests/test_video_capabilities.py runs the SAME file against the
// Python twin, so the two cannot drift into two limits (COSTU-20).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as VC from "./video_capabilities.js";

const golden = JSON.parse(readFileSync(new URL("./video_capabilities.cases.json", import.meta.url), "utf8"));
const arg = (a) => (typeof a === "string" && a.startsWith("@") ? golden.rows[a.slice(1)] : a);

for (const [i, c] of golden.cases.entries()) {
  test(`case ${i}: ${c.fn}(${JSON.stringify(c.args).slice(0, 90)})`, () => {
    const fn = VC[c.fn];
    assert.equal(typeof fn, "function", `${c.fn} is exported`);
    const args = c.args.map(arg);
    if (c.error) {
      assert.throws(() => fn(...args), (e) => e instanceof VC.CapabilityError && e.code === c.error,
        `expected CapabilityError ${c.error}`);
      return;
    }
    const got = fn(...args);
    if ("value" in c) {
      assert.deepEqual(got, c.value);
      return;
    }
    for (const [k, v] of Object.entries(c.expect)) assert.deepEqual(got[k], v, `${c.fn}.${k}`);
  });
}

test("the contract's H3 block ceiling is h3_timing's MAX_CONTENT_MS, read off the Python source", () => {
  const src = readFileSync(new URL("../worker/h3_timing.py", import.meta.url), "utf8");
  const max = Number(/^MAX_FRAMES = (\d+)/m.exec(src)[1]);
  const warm = Number(/^DEFAULT_WARMUP_F = (\d+)/m.exec(src)[1]);
  const ext = Number(/^EXTENDED_MAX_FRAMES = (\d+)/m.exec(src)[1]);
  const minContent = Number(/^MIN_CONTENT_MS = (\d+)/m.exec(src)[1]);
  const h3 = VC.gridLimits("h3");
  assert.equal(h3.cap_frames, max);
  assert.equal(h3.warmup_frames, warm);
  assert.equal(h3.block_min_ms, minContent);
  assert.equal(VC.gridLimits("h3", { extended: true }).max_frames, ext);
  assert.equal(h3.block_max_ms, Math.round(((max - warm) * 1000) / 24));
});

test("every legal max frame count is ON its grid, and the floored clip ceiling round-trips", () => {
  for (const id of ["h3", "ltx"]) {
    for (const extended of [false, true]) {
      const g = VC.gridLimits(id, { extended });
      assert.equal((g.max_frames - g.frame_rem) % g.frame_base, 0, `${id} max on grid`);
      assert.equal(VC.padFrames(id, VC.msToFramesCeil(g.clip_max_ms, g.fps)), g.max_frames, `${id} clip max`);
      assert.ok(VC.padFrames(id, VC.msToFramesCeil(g.clip_max_ms + 1, g.fps)) > g.max_frames, `${id} one ms above`);
    }
  }
});

test("Atlas durations come from the schema and never include the vendor's -1", () => {
  for (const ep of Object.keys(JSON.parse(readFileSync(new URL("./atlas_schemas.json", import.meta.url), "utf8")))) {
    for (const s of VC.atlasDurations(ep)) assert.ok(Number.isInteger(s) && s > 0, `${ep} ${s}`);
  }
});

test("every Atlas endpoint in the schema snapshot has media limits in the contract", () => {
  const eps = Object.keys(JSON.parse(readFileSync(new URL("./atlas_schemas.json", import.meta.url), "utf8")));
  const contract = JSON.parse(readFileSync(new URL("./video_capabilities.json", import.meta.url), "utf8"));
  assert.deepEqual([...eps].sort(), Object.keys(contract.atlas_media).sort());
  for (const ep of eps) assert.ok(VC.atlasBillable(ep).length, `${ep} names what it bills`);
});

