import { test } from "node:test";
import assert from "node:assert/strict";
import {
  grokDuration, grokImage, grokImageAspect, grokImageEstimate, grokImageResolution,
  grokVideo, grokVideoAspect, grokVideoEstimate, grokVideoResolution, xaiUsdFromTicks,
} from "./grokMedia.ts";

const sleep = async () => {};

function fake(answers: unknown[]) {
  const calls: { path: string; body?: unknown }[] = [];
  let i = 0;
  const http = (async (_p: string, path: string, init?: { body?: unknown }) => {
    calls.push({ path, body: init?.body });
    return answers[i++];
  }) as Parameters<typeof grokImage>[1];
  return { http, calls };
}

test("one dollar is ten billion ticks, so 600,000,000 ticks is $0.06", () => {
  assert.equal(xaiUsdFromTicks(600_000_000), 0.06);
  assert.equal(xaiUsdFromTicks(200_000_000), 0.02);
  assert.equal(xaiUsdFromTicks(0), null);
  assert.equal(xaiUsdFromTicks(undefined), null);
});

test("image resolution and ratio follow the canvas, and the quote is medium", () => {
  assert.equal(grokImageResolution(null, null), "1k");
  assert.equal(grokImageResolution(1280, 736), "1k");
  assert.equal(grokImageResolution(1536, 1024), "1.5k");
  assert.equal(grokImageResolution(1920, 1088), "2k");
  assert.equal(grokImageAspect(1280, 736), "16:9");
  assert.equal(grokImageAspect(null, null), null);
  assert.equal(grokImageEstimate("grok-imagine-image-2.0", "1k", 0), 0.06);
  assert.equal(grokImageEstimate("grok-imagine-image-2.0", "2k", 2), 0.1);
});

test("a still with no references is a generation, and ticks beat the estimate", async () => {
  const f = fake([{
    data: [{ url: "https://imgen.x.ai/a.jpeg", mime_type: "image/jpeg" }],
    usage: { cost_in_usd_ticks: 600_000_000 },
  }]);
  const out = await grokImage({
    model: "grok-imagine-image-2.0", prompt: "a shop", width: 1280, height: 736,
  }, f.http);
  assert.equal(f.calls[0].path, "/v1/images/generations");
  const body = f.calls[0].body as { resolution: string; aspect_ratio: string; n: number };
  assert.equal(body.resolution, "1k");
  assert.equal(body.aspect_ratio, "16:9");
  assert.equal(body.n, 1);
  assert.equal(out.costUsd, 0.06);
  assert.equal(out.url, "https://imgen.x.ai/a.jpeg");
});

test("one reference edits, several go in images, and a missing bill uses the table", async () => {
  const one = fake([{ data: [{ url: "https://imgen.x.ai/e.jpeg" }] }]);
  const edited = await grokImage({
    model: "grok-imagine-image-2.0", prompt: "sketch it",
    images: ["https://cdn.example/a.png"],
  }, one.http);
  assert.equal(one.calls[0].path, "/v1/images/edits");
  assert.deepEqual((one.calls[0].body as { image: { url: string } }).image,
    { url: "https://cdn.example/a.png" });
  assert.equal("images" in (one.calls[0].body as object), false);
  assert.equal(edited.costUsd, 0.07);

  const many = fake([{ data: [{ b64_json: "QUJD", mime_type: "image/png" }] }]);
  const out = await grokImage({
    model: "grok-imagine-image-2.0", prompt: "combine them", width: 1024, height: 1024,
    images: ["https://cdn.example/a.png", "https://cdn.example/b.png"],
  }, many.http);
  const body = many.calls[0].body as { images: { url: string }[]; image?: unknown; aspect_ratio: string };
  assert.equal(body.images.length, 2);
  assert.equal(body.image, undefined);
  assert.equal(body.aspect_ratio, "1:1");
  assert.equal(out.b64, "QUJD");
  assert.equal(out.contentType, "image/png");
});

test("video prices by resolution, and a long side of 1080p is not 720p", () => {
  assert.equal(grokVideoResolution(832, 480), "480p");
  assert.equal(grokVideoResolution(1280, 736), "720p");
  assert.equal(grokVideoResolution(1920, 1088), "1080p");
  assert.equal(grokVideoResolution(null, null), "720p");
  assert.equal(grokVideoAspect(736, 1280), "9:16");
  assert.equal(grokDuration(null), 8);
  assert.equal(grokDuration(20), 15);
  assert.equal(grokDuration(0.4), 1);
  assert.equal(grokVideoEstimate("grok-imagine-video-1.5", "1080p", 10, 1), 2.51);
  assert.equal(grokVideoEstimate("grok-imagine-video-1.5-lite", "480p", 5, 0), 0.1);
});

test("text-to-video polls until done and books the ticks", async () => {
  const f = fake([
    { request_id: "req-1" },
    { status: "pending" },
    { status: "done", response: {
      video: { url: "https://vidgen.x.ai/a.mp4", duration: 8 },
      usage: { cost_in_usd_ticks: 1_120_000_000 },
    } },
  ]);
  const out = await grokVideo({
    model: "grok-imagine-video-1.5", prompt: "a lake", width: 1280, height: 736,
    seconds: 8, mode: "t2v", sleep,
  }, f.http);
  assert.equal(f.calls[0].path, "/v1/videos/generations");
  const body = f.calls[0].body as Record<string, unknown>;
  assert.equal(body.resolution, "720p");
  assert.equal(body.duration, 8);
  assert.equal(body.aspect_ratio, "16:9");
  assert.equal("image" in body, false);
  assert.equal(f.calls[1].path, "/v1/videos/req-1");
  assert.equal(out.url, "https://vidgen.x.ai/a.mp4");
  assert.equal(out.costUsd, 0.112);
});

test("a still is the first frame and does not also send a ratio", async () => {
  const f = fake([
    { request_id: "req-2" },
    { status: "done", video: { url: "https://vidgen.x.ai/b.mp4", duration: 12 } },
  ]);
  const out = await grokVideo({
    model: "grok-imagine-video-1.5", prompt: "push in", mode: "i2v",
    start: "https://cdn.example/still.png",
    images: ["https://cdn.example/face.png"],
    audios: ["https://cdn.example/voice.mp3"],
    seconds: 12, width: 1920, height: 1088, sleep,
  }, f.http);
  const body = f.calls[0].body as Record<string, unknown>;
  assert.deepEqual(body.image, { url: "https://cdn.example/still.png" });
  assert.equal("aspect_ratio" in body, false);
  assert.equal(body.resolution, "1080p");
  assert.deepEqual(body.reference_images, [{ url: "https://cdn.example/face.png" }]);
  assert.deepEqual(body.reference_audios, [{ url: "https://cdn.example/voice.mp3" }]);
  // No ticks: 12s at 1080p plus one still and one reference image.
  assert.equal(out.costUsd, grokVideoEstimate("grok-imagine-video-1.5", "1080p", 12, 2));
});

test("lite refuses reference-to-video and a closing frame is never claimed", async () => {
  await assert.rejects(() => grokVideo({
    model: "grok-imagine-video-1.5-lite", prompt: "x", mode: "r2v",
    images: ["https://cdn.example/a.png"], sleep,
  }, fake([]).http), /Lite/);
  await assert.rejects(() => grokVideo({
    model: "grok-imagine-video-1.5", prompt: "x", mode: "flf",
    start: "https://cdn.example/a.png", end: "https://cdn.example/b.png", sleep,
  }, fake([]).http), /end on a given frame/);
});

test("a failed video names the reason and does not look like a success", async () => {
  const f = fake([
    { request_id: "req-3" },
    { status: "failed", response: { error: { message: "rejected" } } },
  ]);
  await assert.rejects(() => grokVideo({
    model: "grok-imagine-video-1.5", prompt: "x", mode: "t2v", sleep,
  }, f.http), /rejected/);
});
