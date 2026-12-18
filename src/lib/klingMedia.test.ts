import { test } from "node:test";
import assert from "node:assert/strict";
import {
  klingImageCall, klingImageCost, klingVideoCall, klingVideoCost,
} from "./klingMedia.ts";

const shot = (extra: Record<string, unknown> = {}) => ({ images: [], ...extra });

test("text-to-video is a prompt and settings, and refuses staged media", () => {
  const call = klingVideoCall("kling-4.0", shot(), {
    prompt: "a train at dusk", mode: "t2v", seconds: 10, width: 1920, height: 1080,
  });
  assert.equal(call.path, "/text-to-video/kling-4.0");
  assert.equal(call.seconds, 10);
  assert.equal(call.resolution, "1080p");
  assert.deepEqual(call.body, {
    prompt: "a train at dusk",
    settings: { duration: 10, resolution: "1080p", aspect_ratio: "16:9", dynamic_range: "sdr" },
    options: { watermark_info: { enabled: false } },
  });
  assert.throws(
    () => klingVideoCall("kling-4.0", shot({ start: "https://cdn.example/a.png" }),
      { prompt: "x", mode: "t2v" }),
    /cannot carry/,
  );
});

test("duration and resolution snap onto what that model publishes", () => {
  const short = klingVideoCall("kling-4.0", shot(), { prompt: "x", mode: "t2v", seconds: 1, width: 1280, height: 720 });
  assert.equal(short.seconds, 3);
  assert.equal(short.resolution, "720p");
  const long = klingVideoCall("kling-4.0", shot(), { prompt: "x", mode: "t2v", seconds: 90, width: 3840, height: 2160 });
  assert.equal(long.seconds, 30);
  assert.equal(long.resolution, "4k");
  const flash = klingVideoCall("kling-4.0-flash", shot(), {
    prompt: "x", mode: "t2v", seconds: 30, width: 1920, height: 1080,
  });
  assert.equal(flash.path, "/text-to-video/kling-4.0-flash");
  assert.equal(flash.seconds, 20);
  assert.equal(flash.resolution, "720p");
  assert.equal((flash.body.settings as { dynamic_range?: string }).dynamic_range, undefined);
});

test("keyframes go to image-to-video, and Flash has no closing frame", () => {
  const flf = klingVideoCall("kling-4.0", shot({
    start: "https://cdn.example/a.png", end: "https://cdn.example/b.png",
  }), { prompt: "walk to the window", mode: "flf", seconds: 5, width: 1080, height: 1920 });
  assert.equal(flf.path, "/image-to-video/kling-4.0");
  assert.deepEqual(flf.body.contents, [
    { type: "prompt", text: "walk to the window" },
    { type: "first_frame", url: "https://cdn.example/a.png", id: "frame_1" },
    { type: "last_frame", url: "https://cdn.example/b.png", id: "last_frame" },
  ]);
  assert.equal((flf.body.settings as { aspect_ratio?: string }).aspect_ratio, undefined);
  assert.throws(
    () => klingVideoCall("kling-4.0-flash", shot({
      start: "https://cdn.example/a.png", end: "https://cdn.example/b.png",
    }), { prompt: "x", mode: "flf" }),
    /first frame only/,
  );
  assert.throws(
    () => klingVideoCall("kling-4.0", shot({
      start: "https://cdn.example/a.png", images: ["https://cdn.example/c.png"],
    }), { prompt: "x", mode: "i2v" }),
    /reference mode/,
  );
});

test("reference mode is omni-video and does not drop a clip it cannot name", () => {
  const call = klingVideoCall("kling-4.0", shot({
    images: ["https://cdn.example/a.png"],
    videos: ["https://cdn.example/v.mp4"],
    videoMs: [4000],
  }), { prompt: "keep @image_1", mode: "r2v", seconds: 6, width: 1280, height: 720 });
  assert.equal(call.path, "/omni-video/kling-4.0");
  assert.equal(call.inputVideoSeconds, 4);
  assert.deepEqual(call.body.contents, [
    { type: "prompt", text: "keep @image_1" },
    { type: "refer_image", url: "https://cdn.example/a.png", id: "image_1" },
    { type: "feature_video", url: "https://cdn.example/v.mp4", id: "video_1" },
  ]);
  assert.throws(
    () => klingVideoCall("kling-4.0", shot({ audio: ["https://cdn.example/a.mp3"] }),
      { prompt: "x", mode: "r2v" }),
    /not audio/,
  );
  assert.throws(
    () => klingVideoCall("kling-4.0", shot({ videos: Array(6).fill("https://cdn.example/v.mp4") }),
      { prompt: "x", mode: "r2v" }),
    /at most 5/,
  );
});

test("the quote follows the published rate, including an unmeasured reference", () => {
  assert.equal(klingVideoCost("kling-4.0", "1080p", 10, 0), 2.35);
  assert.equal(klingVideoCost("kling-4.0", "720p", 5, 4), 0.94);
  assert.equal(klingVideoCost("kling-4.0", "4k", 5, 6), 3.619);
  assert.equal(klingVideoCost("kling-4.0-flash", "720p", 10, null), 1.26);
});

test("an image is one generation, and an edit without a picture is refused", () => {
  const still = klingImageCall({ prompt: "a red kite", width: 1280, height: 720 });
  assert.equal(still.path, "/image-generation/kling-4.0");
  assert.equal(still.resolution, "2k");
  assert.equal((still.body.settings as { n: number }).n, 1);
  assert.equal((still.body.settings as { aspect_ratio: string }).aspect_ratio, "16:9");
  const edit = klingImageCall({
    prompt: "@image_1 on a beach", mode: "edit", width: 1024, height: 1024,
    refs: ["https://cdn.example/a.png"],
  });
  assert.equal(edit.refs, 1);
  assert.equal(klingImageCost("2k", 1), 0.066);
  assert.throws(() => klingImageCall({ prompt: "x", mode: "edit" }), /at least one/);
});
