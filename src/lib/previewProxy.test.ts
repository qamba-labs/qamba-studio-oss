// node --test src/lib/previewProxy.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keepSrc, previewKey, proxyKeyOf } from "./previewProxy.ts";

const orig = { b2_key: "library/shot.mov", meta: { proxy_key: "proxies/a1.mp4" } };

test("a preview prefers the proxy, and falls back to the original", () => {
  assert.equal(previewKey(orig), "proxies/a1.mp4");
  assert.equal(previewKey({ b2_key: "library/x.mp4", meta: {} }), "library/x.mp4");
  assert.equal(previewKey({ b2_key: "library/x.mp4" }), "library/x.mp4");
  assert.equal(proxyKeyOf({ b2_key: "k", meta: { proxy_key: "  " } }), null);
  assert.equal(proxyKeyOf({ b2_key: "k", meta: { proxy_key: 7 } }), null);
});

test("a playing element keeps the URL it mounted with; a pause lets the proxy in", () => {
  const pin = { assetId: "a1", url: "https://cdn/library/shot.mov" };
  assert.equal(keepSrc(pin, "a1", "https://cdn/proxies/a1.mp4", true, false), pin.url);
  assert.equal(keepSrc(pin, "a1", "https://cdn/proxies/a1.mp4", false, false), "https://cdn/proxies/a1.mp4");
});

test("a take swap and a failed load both override the pin", () => {
  const pin = { assetId: "a1", url: "https://cdn/library/shot.mov" };
  assert.equal(keepSrc(pin, "a2", "https://cdn/b.mp4", true, false), "https://cdn/b.mp4");
  assert.equal(keepSrc(pin, "a1", "https://cdn/proxies/a1.mp4", true, true), "https://cdn/proxies/a1.mp4");
  assert.equal(keepSrc(undefined, "a1", "u", true, false), "u");
});

test("the editor's playing surfaces go through previewKey; the frame extractor does not", () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(src("../components/timeline/PreviewPlayer.tsx"), /mediaUrl\(previewKey\(a\)\)/);
  assert.match(src("../components/timeline/TrimFramePopover.tsx"), /previewKey\(asset\)/);
  // An extracted frame becomes a generation's ANCHOR — it is kept, so it comes
  // from the original, like a render.
  assert.doesNotMatch(src("./frameExtractor.ts"), /previewKey|proxy_key/);
});
