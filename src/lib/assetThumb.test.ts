import { test } from "node:test";
import assert from "node:assert/strict";
import { earlyFrameUrl, isMovingImage, mediaLabel, stillIdOf, thumbKind } from "./assetThumb.ts";
import { ratioOf } from "./resolution.ts";
import type { Asset } from "./db/types";

const asset = (p: Partial<Asset>): Asset => ({
  id: "a1", project_id: null, kind: "video", b2_key: "library/gen/x.mp4",
  content_type: null, bytes: null, width: null, height: null, duration_ms: null,
  fps: null, origin: "generated", source_job_id: null, meta: {}, tags: [],
  created_at: "2026-09-27T00:00:00Z", ...p,
} as Asset);

test("a timeline render is a moving image, not a picture", () => {
  // The Project assets list drew kind `render` as an <img> — a broken-image
  // glyph over a 191-second mp4.
  const render = asset({ kind: "render", b2_key: "renders/tl_1.mp4", duration_ms: 191000 });
  assert.equal(isMovingImage(render), true);
  assert.equal(thumbKind(render), "video");
});

test("a moving image with its own extracted frame draws the frame", () => {
  const frame = asset({ id: "f1", kind: "frame", b2_key: "frames/last_1.png" });
  const take = asset({ kind: "video", meta: { last_frame_asset_id: "f1" } });
  assert.equal(stillIdOf(take), "f1");
  assert.equal(thumbKind(take, frame), "still");
  // …but only a PICTURE counts as its frame — a mislinked id must not put a
  // video into an <img>.
  assert.equal(thumbKind(take, asset({ kind: "video" })), "video");
  assert.equal(thumbKind(take, null), "video");
});

test("pictures, audio and other files each get their own drawing", () => {
  assert.equal(thumbKind(asset({ kind: "image", b2_key: "i/x.png" })), "picture");
  assert.equal(thumbKind(asset({ kind: "frame", b2_key: "f/x.jpg" })), "picture");
  assert.equal(thumbKind(asset({ kind: "audio", b2_key: "a/x.mp3" })), "audio");
  // A `file` row is decided by what it holds: an mp4 plays, a pdf is an icon —
  // never a broken image.
  assert.equal(thumbKind(asset({ kind: "file", b2_key: "u/clip.mov" })), "video");
  assert.equal(thumbKind(asset({ kind: "file", b2_key: "u/notes.pdf", content_type: "application/pdf" })), "file");
  assert.equal(thumbKind(asset({ kind: "file", b2_key: "u/x", content_type: "video/mp4" })), "video");
});

test("a row with nothing more to say is named by its kind alone", () => {
  // It printed "image ·" — a separator with nothing after it.
  assert.equal(mediaLabel(asset({ kind: "image" })), "image");
  assert.equal(mediaLabel(asset({ kind: "video", duration_ms: 3800 })), "video · 3.8s");
  assert.equal(mediaLabel(asset({ kind: "image", width: 1280, height: 704 })), "image · 1280×704");
  assert.equal(mediaLabel(asset({ kind: "audio", meta: { original_name: "theme.mp3" } })), "theme.mp3");
});

test("the early-frame URL is a fragment, added once", () => {
  assert.equal(earlyFrameUrl("https://cdn.x/a.mp4"), "https://cdn.x/a.mp4#t=0.1");
  assert.equal(earlyFrameUrl("https://cdn.x/a.mp4#t=0.5"), "https://cdn.x/a.mp4#t=0.5");
  assert.equal(earlyFrameUrl(null), undefined);
});

test("an aspect label parses to its ratio, and nonsense to NaN", () => {
  assert.equal(ratioOf("16:9"), 16 / 9);
  assert.equal(ratioOf("9:16"), 9 / 16);
  assert.equal(ratioOf("1:1"), 1);
  assert.equal(ratioOf("4:3"), 4 / 3);
  assert.equal(ratioOf("1280x704"), 1280 / 704);
  assert.ok(Number.isNaN(ratioOf("wide")));
});
