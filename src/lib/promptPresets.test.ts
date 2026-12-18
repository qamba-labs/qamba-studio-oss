import assert from "node:assert/strict";
import test from "node:test";

import { __resetStudioPlane } from "./studioPlane.ts";
import {
  addPresetSampleFromAsset, addPresetSampleFromFile, fileKind, listPresetTags,
  loadPresetSamples, loadPromptPresets, savePromptPreset, setPresetCover,
} from "./db/promptPresets.ts";
import { studioInsert } from "./studioLibrary.ts";
import type { Asset } from "./db/types.ts";

function reset(): void {
  __resetStudioPlane();
}

test("one cover per preset, and a non image or video is refused", async () => {
  reset();
  const preset = await savePromptPreset({ name: "Night", prompt: "a window", kind: "video", tags: ["night"] });
  const image = {
    id: "img-1", kind: "image", b2_key: "images/a.png", project_id: null,
    content_type: "image/png", bytes: 4, width: null, height: null, duration_ms: null,
    fps: null, origin: "uploaded", source_job_id: null, meta: {}, tags: [],
  } as Asset;
  const video = { ...image, id: "vid-1", kind: "video", b2_key: "videos/b.mp4", content_type: "video/mp4" } as Asset;
  studioInsert("studio_assets", [image, video]);
  await addPresetSampleFromAsset(preset.id, image.id, { cover: true, origin: "uploaded" });
  await addPresetSampleFromAsset(preset.id, video.id, { cover: true, origin: "uploaded" });
  const samples = (await loadPresetSamples([preset.id])).get(preset.id)!;
  assert.equal(samples.length, 2);
  assert.equal(samples.filter((s) => s.role === "cover").length, 1);
  assert.equal(samples.find((s) => s.asset.id === video.id)?.role, "cover");

  const audio = { ...image, id: "aud-1", kind: "audio", b2_key: "audio/c.mp3" } as Asset;
  studioInsert("studio_assets", [audio]);
  await assert.rejects(() => addPresetSampleFromAsset(preset.id, audio.id), /image and video/);

  const bad = new File([new Uint8Array([1, 2, 3])], "notes.txt", { type: "text/plain" });
  await assert.rejects(() => addPresetSampleFromFile(preset.id, bad), /image and video/);
  assert.equal(fileKind(bad), null);
  assert.equal(fileKind(new File([], "a.png", { type: "image/png" })), "image");
  assert.equal(fileKind(new File([], "a.mp4", { type: "" })), "video");
});

test("tags are free-form and autocomplete lists only tags that already exist", async () => {
  reset();
  await savePromptPreset({ name: "A", prompt: "one", tags: ["night", "close-up"] });
  await savePromptPreset({ name: "B", prompt: "two", tags: ["Night", "rain"] });
  const tags = await listPresetTags();
  assert.deepEqual(tags, ["close-up", "night", "rain"]);
  assert.ok(!tags.includes("wide"));
  assert.ok(!tags.includes("interior"));
  const found = await loadPromptPresets({ tag: "close-up" });
  assert.equal(found.length, 1);
  assert.equal(found[0].name, "A");
  await setPresetCover("missing", "nope").catch(() => {});
});
