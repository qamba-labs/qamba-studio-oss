import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_KLING_MCP, KLING_MCP_FLASH, KLING_MCP_IMAGE, KLING_MCP_VIDEO,
  isKlingEpisodeModel, klingMcpBlockSeconds, klingMcpEnabled, klingMcpMediaRows,
  klingMcpPlan, klingMcpResultUrl, klingMcpSpec, klingMcpWhy, parseKlingMcpAccount,
  setKlingMcpEnabled, withKlingMcpRows,
} from "./klingMcp.ts";

test("a who_am_i body names the account, and a signed-out body does not", () => {
  assert.deepEqual(
    parseKlingMcpAccount(`{"user":{"userId":10000001},"authMode":"oauth"}`),
    { loggedIn: true, account: "10000001" },
  );
  assert.deepEqual(
    parseKlingMcpAccount(`{"user":{"userId":"abc"}}`),
    { loggedIn: true, account: "abc" },
  );
  assert.deepEqual(parseKlingMcpAccount("not signed in"), { loggedIn: false, account: "" });
});

test("a result prefers the clean url of the kind that was asked for", () => {
  const body = JSON.stringify({
    works: [{
      contentType: "video",
      url: "https://cdn.klingai.com/wm.mp4",
      urlWithoutWatermark: "https://cdn.klingai.com/clean.mp4",
    }, {
      contentType: "image",
      url: "https://cdn.klingai.com/still.png",
    }],
  });
  assert.equal(klingMcpResultUrl(body, "video"), "https://cdn.klingai.com/clean.mp4");
  assert.equal(klingMcpResultUrl(body, "image"), "https://cdn.klingai.com/still.png");
  assert.equal(klingMcpResultUrl("no json here", "video"), null);
});

test("a plan is the same refusal as the API, then the CLI fields", () => {
  const t2v = klingMcpPlan(KLING_MCP_VIDEO, { images: [] }, {
    prompt: "a street", mode: "t2v", seconds: 10, width: 1280, height: 720,
  });
  assert.equal(t2v.tool, "text_to_video");
  assert.equal(t2v.model, "kling-video-v4_0");
  assert.equal(t2v.duration, 10);
  assert.equal(t2v.resolution, "720p");
  assert.equal(t2v.aspectRatio, "16:9");
  assert.equal(t2v.pollSecs, 600);

  assert.throws(
    () => klingMcpPlan(KLING_MCP_FLASH, { start: "a.png", end: "b.png", images: [] }, {
      prompt: "walk", mode: "flf", seconds: 5,
    }),
    /first frame only/,
  );

  const edit = () => klingMcpPlan(KLING_MCP_IMAGE, { images: [] }, {
    prompt: "repaint", mode: "edit",
  });
  assert.throws(edit, /at least one reference/);

  const image = klingMcpPlan(KLING_MCP_IMAGE, { images: ["ref.png"] }, {
    prompt: "repaint", mode: "edit", width: 1024, height: 1024,
  });
  assert.equal(image.tool, "image_to_image");
  assert.equal(image.model, "kling-image-v4_0");
  assert.deepEqual(image.images, ["ref.png"]);
  assert.equal(image.imgResolution, "2k");
});

test("the subscription rows appear only while the switch is on", () => {
  const mem = new Map<string, string>();
  const store = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); },
  };
  try {
    setKlingMcpEnabled(false, store);
    assert.equal(klingMcpEnabled(), false);
    assert.equal(withKlingMcpRows([{ id: "keep" } as never], false, EMPTY_KLING_MCP, true).length, 1);
    setKlingMcpEnabled(true, store);
    assert.equal(store.getItem("qamba.klingMcp"), "on");
    const rows = withKlingMcpRows([], true, EMPTY_KLING_MCP, true);
    assert.deepEqual(rows.map((r) => r.id), [KLING_MCP_VIDEO, KLING_MCP_FLASH, KLING_MCP_IMAGE]);
    assert.equal(rows[0].provider, "kling");
    assert.equal(klingMcpMediaRows(EMPTY_KLING_MCP, true)[0].capabilities.desktop, "blocked");
    assert.equal(klingMcpSpec(KLING_MCP_VIDEO)?.model, "kling-video-v4_0");
    assert.equal(klingMcpSpec(KLING_MCP_FLASH)?.model, "kling-video-v4_0_flash");
    assert.equal(klingMcpSpec("kling-4.0"), null);
    const ready = klingMcpMediaRows({ ...EMPTY_KLING_MCP, installed: true, loggedIn: true }, true);
    assert.equal(ready[0].capabilities.desktop, undefined);
  } finally {
    setKlingMcpEnabled(false, store);
  }
  assert.equal(klingMcpEnabled(), false);
});

test("an episode id is either balance, and flash stops at 20 seconds", () => {
  assert.equal(isKlingEpisodeModel("kling-4.0"), true);
  assert.equal(isKlingEpisodeModel("kling-4.0-flash"), true);
  assert.equal(isKlingEpisodeModel(KLING_MCP_VIDEO), true);
  assert.equal(isKlingEpisodeModel(KLING_MCP_FLASH), true);
  assert.equal(isKlingEpisodeModel("kling-image-4.0"), false);
  assert.equal(klingMcpBlockSeconds("kling-4.0", 0, 40_000), 30);
  assert.equal(klingMcpBlockSeconds(KLING_MCP_FLASH, 0, 40_000), 20);
  assert.equal(klingMcpBlockSeconds("kling-4.0-flash", 0, 40_000), 20);
  assert.equal(klingMcpWhy(false, EMPTY_KLING_MCP, true), null);
  assert.match(klingMcpWhy(true, EMPTY_KLING_MCP, true)!, /not installed/);
});
