// THE TWIN PIN. `src/lib/falVideo.ts` and `worker/providers/fal_video.py` build
// the same fal request from the same catalog dialect — one when the studio's
// pod runs the job, one when this machine does on the user's own key — and a
// disagreement between them is invisible: the same model, the same prompt, a
// different clip, with nothing saying which half was wrong.
//
// The fixture is emitted by the REAL Python (`gen_hosted_video_golden.py`)
// and carries the spec, the shot and the request beside the body, so this test
// transcribes nothing. `worker/tests/test_fal_video.py` fails the other suite
// the moment the Python moves and the fixture does not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { falVideoBody, falEndpoint, falDuration, falResolution, falAspect, falTierPx,
         type FalVideoSpec, type FalShot } from "./falVideo.ts";

interface Case {
  name: string; endpoint: string; served_mode: string;
  spec: FalVideoSpec; shot: FalShot;
  req: Record<string, unknown>;
  body: Record<string, unknown>;
}
const CASES: Case[] = JSON.parse(
  readFileSync(new URL("./__fixtures__/hosted_video_bodies.json", import.meta.url), "utf8")).fal;

test("the fixture is not empty — an empty one passes every case below", () => {
  assert.ok(CASES.length >= 8, `only ${CASES.length} golden cases`);
});

for (const c of CASES) {
  test(`fal body matches the worker: ${c.name}`, () => {
    const routed = falEndpoint(c.spec, String(c.req.mode));
    assert.ok(routed, `no endpoint for ${c.req.mode}`);
    assert.equal(routed.endpoint, c.endpoint);
    assert.equal(routed.mode, c.served_mode);
    const body = falVideoBody(routed.spec, c.shot, {
      prompt: String(c.req.prompt ?? ""),
      mode: routed.mode,
      seconds: (c.req.seconds as number) ?? null,
      width: (c.req.width as number) ?? null,
      height: (c.req.height as number) ?? null,
      seed: (c.req.seed as number) ?? null,
      negative: (c.req.negative as string) ?? null,
      audio: (c.req.audio as boolean) ?? null,
    });
    assert.deepEqual(body, c.body);
  });
}

// ── the decisions the fixture cannot show, because they are refusals ───────

test("a mode with no endpoint degrades DOWNWARD and says so", () => {
  // A chain on a model with no `flf` endpoint is an extend: a worse answer and
  // not a wrong one. Doing it silently is how a picker offers a mode the
  // render never performs, which is why `degraded` exists at all.
  const spec: FalVideoSpec = { endpoints: { t2v: "a/t", i2v: "a/i" } };
  const r = falEndpoint(spec, "flf");
  assert.equal(r?.mode, "i2v");
  assert.equal(r?.degraded, true);
});

test("a row with no endpoints at all is null, not a guess", () => {
  assert.equal(falEndpoint({}, "t2v"), null);
});

test("an endpoint may withdraw a field the model declares", () => {
  // Seedance's image-to-video takes `image_url` and `end_image_url` and NO
  // reference list — a model-level `image_urls` written there is dropped by
  // fal and the extend loses the sheets staged for it.
  const spec: FalVideoSpec = {
    endpoints: { i2v: { id: "x/i2v", images: null }, r2v: "x/r2v" },
    start: "image_url", images: "image_urls",
  };
  const i = falEndpoint(spec, "i2v")!;
  const body = falVideoBody(i.spec, { start: "A", images: ["R"] },
                            { prompt: "p", mode: "i2v" });
  assert.deepEqual(body, { prompt: "p", image_url: "A" });
  const r = falEndpoint(spec, "r2v")!;
  assert.deepEqual(
    falVideoBody(r.spec, { images: ["R"] }, { prompt: "p", mode: "r2v" }),
    { prompt: "p", image_urls: ["R"] });
});

test("duration is a STRING enum where the endpoint says so, and snaps", () => {
  // A number is a 422 at submit on the current video endpoints; an unlisted
  // whole second is one too.
  const spec: FalVideoSpec = { duration: "string", durations: ["auto", "4", "8", "12"] };
  assert.equal(falDuration(spec, 8), "8");
  assert.equal(falDuration(spec, 7), "8");
  assert.equal(falDuration(spec, 1), "4");
  assert.equal(falDuration({ duration: "int" }, 7.6), 8);
  assert.equal(falDuration({}, 8), null, "a model with no duration field sends none");
});

test("resolution is clamped to what the ENDPOINT serves", () => {
  // A tier list that tops out at 720p, and FLUX 3 starting at 720p: one
  // shared "1080p" would be a rejected request on one of them.
  assert.equal(falResolution({ resolutions: ["480p", "720p"] }, 1920, 1088), "720p");
  assert.equal(falResolution({ resolutions: ["720p", "1080p"] }, 640, 480), "720p");
  assert.equal(falResolution({}, 1920, 1088), null);
});

test("aspect is the SHORT-edge-independent ratio, or auto when nothing matches", () => {
  assert.equal(falAspect(1920, 1080), "16:9");
  assert.equal(falAspect(1080, 1920), "9:16");
  // 1280x736 is 1.74 — near enough 16:9 to name it.
  assert.equal(falAspect(1280, 736), "16:9");
  // A genuinely odd shape is better served by `auto` than by the nearest enum,
  // which would letterbox or crop the picture.
  assert.equal(falAspect(1000, 300), "auto");
  assert.equal(falAspect(null, null), "auto");
  // The endpoint's own free value, where it is not "auto" (H3's r2v).
  assert.equal(falAspect(1000, 300, "adaptive"), "adaptive");
  assert.equal(falAspect(736, 1280, "adaptive"), "9:16");
  // NO free value (H3's t2v): the nearest ratio always, nothing when unsized.
  assert.equal(falAspect(1000, 300, null), "21:9");
  assert.equal(falAspect(736, 1280, null), "9:16");
  assert.equal(falAspect(null, null, null), null);
});

test("aspect is per ENDPOINT, and a null fallback is not read as 'auto'", () => {
  // H3 on fal: t2v's enum is six ratios with no free value (default 16:9, so a
  // portrait t2v with no field came back landscape), r2v adds "adaptive", i2v
  // declares none. `??` would turn t2v's null back into "auto" — a 422.
  const spec: FalVideoSpec = {
    aspect: false,
    endpoints: {
      t2v: { id: "h/t", aspect: true, aspectFallback: null },
      i2v: "h/i",
      r2v: { id: "h/r", aspect: true, aspectFallback: "adaptive" },
    },
  };
  const body = (mode: string, w: number | null, h: number | null) =>
    falVideoBody(falEndpoint(spec, mode)!.spec, {}, { prompt: "p", mode, width: w, height: h });
  assert.equal(body("t2v", 736, 1280).aspect_ratio, "9:16");
  assert.equal(body("t2v", 1000, 300).aspect_ratio, "21:9");
  assert.equal("aspect_ratio" in body("t2v", null, null), false);
  assert.equal(body("r2v", 1000, 300).aspect_ratio, "adaptive");
  assert.equal("aspect_ratio" in body("i2v", 736, 1280), false);
});

test("the reference cap counts the start frame against it", () => {
  const spec: FalVideoSpec = { start: "image_url", images: "image_urls", maxRefs: 3 };
  const shot: FalShot = { start: "A", images: ["1", "2", "3", "4", "5"] };
  const body = falVideoBody(spec, shot, { prompt: "p", mode: "i2v" });
  assert.deepEqual(body.image_urls, ["1", "2"], "start took one of the three");
});

// ── the dialect keys `scripts/validate_catalog_live.py` made necessary ──────

test("each reference list keeps its OWN ceiling, and the tighter cap wins", () => {
  // H3's reference endpoint takes 9 images, 3 videos, 3 audio clips — one
  // shared ceiling would have sent a fourth video into a field that rejects it.
  const spec: FalVideoSpec = {
    images: "ri", videos: "rv", audios: "ra", maxImages: 2, maxVideos: 1, maxAudios: 1,
  };
  const body = falVideoBody(spec, { images: ["1", "2", "3"], videos: ["v", "w"], audio: ["a", "b"] },
                            { prompt: "p", mode: "r2v" });
  assert.deepEqual([body.ri, body.rv, body.ra], [["1", "2"], ["v"], ["a"]]);
  const both = falVideoBody({ ...spec, maxRefs: 2, maxImages: 5 },
                            { images: ["1", "2", "3"], videos: ["v"] }, { prompt: "p", mode: "r2v" });
  assert.deepEqual([both.ri, both.rv], [["1", "2"], undefined], "the total ran out first");
});

test("a pinned field is sent on every request and an `extra` cannot undo it", () => {
  // fal's H3 default `prompt_expansion_mode: "balanced"` rewrites every compiled
  // envelope server-side — invariant #6, broken by somebody else.
  const spec: FalVideoSpec = { pin: { prompt_expansion_mode: "disabled" } };
  const body = falVideoBody(spec, {}, {
    prompt: "p", mode: "t2v", extra: { prompt_expansion_mode: "quality" } });
  assert.equal(body.prompt_expansion_mode, "disabled");
});

test("a seed is withdrawn where the endpoint declares none, and kept where it does", () => {
  // Sending it anyway is not an error at fal — it is DROPPED, behind a record
  // that says the render is reproducible.
  const spec: FalVideoSpec = { seed: false, endpoints: { t2v: "x/t", r2v: { id: "x/r", seed: true } } };
  const t = falEndpoint(spec, "t2v")!;
  assert.equal(falVideoBody(t.spec, {}, { prompt: "p", mode: "t2v", seed: 4 }).seed, undefined);
  const r = falEndpoint(spec, "r2v")!;
  assert.equal(falVideoBody(r.spec, {}, { prompt: "p", mode: "r2v", seed: 4 }).seed, 4);
});

test("an INTEGER duration snaps onto the endpoint's range", () => {
  // H3 on fal takes 5..15; a 3s chain asked for 3, a 422 at submit.
  const spec: FalVideoSpec = { duration: "int", durations: ["5", "6", "7", "15"] };
  assert.equal(falDuration(spec, 3), 5);
  assert.equal(falDuration(spec, 6.2), 6);
  assert.equal(falDuration(spec, 30), 15);
  assert.equal(falDuration({ duration: "int" }, 3), 3, "no range declared, no snapping");
});

test("K tiers are short edges, not the digit in front of the K", () => {
  // "2K" read as 2 sorted below 480p, so the ladder could never choose it.
  assert.equal(falTierPx("2K"), 1440);
  assert.equal(falTierPx("4k"), 2160);
  assert.equal(falTierPx("768P"), 768);
  const tiers = { resolutions: ["480P", "768P", "2K", "4K"] };
  assert.equal(falResolution(tiers, 1280, 736), "768P");
  assert.equal(falResolution(tiers, 2560, 1440), "2K");
  assert.equal(falResolution(tiers, 3840, 2160), "4K");
});
