import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_GROK_CLI, grokChatPrompt, grokCliEnabled, grokCliMediaRows, grokCliSpec,
  grokHandoffPrompt, grokImagePrompt, grokVideoPrompt, mediaPathsFromStream,
  parseGrokModels, parseGrokResult, setGrokCliEnabled, withGrokCliRows,
} from "./grokCli.ts";

test("grok cli is off until this machine turns it on, and that choice is remembered", () => {
  const mem = new Map<string, string>();
  const store = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); },
  };
  try {
    setGrokCliEnabled(false, store);
    assert.equal(grokCliEnabled(), false);
    assert.equal(withGrokCliRows([{ id: "keep" } as never], false, EMPTY_GROK_CLI, true).length, 1);
    setGrokCliEnabled(true, store);
    assert.equal(grokCliEnabled(), true);
    assert.equal(store.getItem("qamba.grokCli"), "on");
    const rows = grokCliMediaRows(EMPTY_GROK_CLI, true);
    assert.deepEqual(rows.map((r) => r.id), ["grok-cli-image", "grok-cli-video"]);
    assert.equal(rows[0].capabilities.desktop, "blocked");
    assert.equal(grokCliMediaRows(EMPTY_GROK_CLI, false)[0].capabilities.desktop, undefined);
    assert.equal(grokCliSpec("grok-cli-image")?.adapter, "grok-cli-image");
    assert.equal(grokCliSpec("grok-cli-video")?.adapter, "grok-cli-video");
    assert.equal(grokCliSpec("grok-imagine-image-2.0"), null);
    const ready = grokCliMediaRows({ ...EMPTY_GROK_CLI, installed: true, loggedIn: true }, true);
    assert.equal(ready[1].capabilities.desktop, undefined);
    assert.equal(withGrokCliRows([], true, EMPTY_GROK_CLI, true).length, 2);
  } finally {
    setGrokCliEnabled(false, store);
  }
  assert.equal(store.getItem("qamba.grokCli"), null);
  assert.equal(grokCliEnabled(), false);
});

test("grok models output names the login and the model list", () => {
  const parsed = parseGrokModels(`You are logged in with grok.com.

Default model: grok-4.7

Available models:
  * grok-4.7 (default)
  - grok-4.6
  - grok-4.5
`);
  assert.equal(parsed.loggedIn, true);
  assert.equal(parsed.account, "grok.com");
  assert.equal(parsed.defaultModel, "grok-4.7");
  assert.deepEqual(parsed.models, ["grok-4.7", "grok-4.6", "grok-4.5"]);
});

test("a headless json result carries the text, the schema object, and the dollars", () => {
  const parsed = parseGrokResult(JSON.stringify({
    text: "{\"content\":\"pong\",\"tool_calls\":[]}",
    total_cost_usd: 0.01891,
    usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 },
    structured_output: { content: "pong", tool_calls: [] },
    is_error: false,
  }));
  assert.equal(parsed.structured?.content, "pong");
  assert.equal(parsed.costUsd, 0.01891);
  assert.equal(parsed.prompt, 10);
  assert.equal(parsed.cached, 4);
  assert.equal(parsed.completion, 2);
});

test("a stream names the image the tool wrote, and not an arbitrary path", () => {
  const line = JSON.stringify({
    type: "tool_call",
    tool_call: { function: { name: "image_gen", result: { success: {
      path: "/Users/me/.grok/sessions/x/images/1.jpg",
    } } } },
  });
  assert.deepEqual(mediaPathsFromStream(line + "\n" + JSON.stringify({ path: "/etc/passwd" })),
    ["/Users/me/.grok/sessions/x/images/1.jpg"]);
});

test("a director prompt lists studio tools only when the turn has them", () => {
  const plain = grokChatPrompt({ system: "you are the director", messages: [{ role: "user", content: "hi" }], model: "grok-4.7" });
  assert.match(plain, /you are the director/);
  assert.match(plain, /user: hi/);
  assert.doesNotMatch(plain, /tool_calls/);
  const tools = grokChatPrompt({
    system: "s", model: "m", messages: [],
    tools: [{ type: "function", function: { name: "add_scene", description: "add one", parameters: { type: "object" } } }],
  });
  assert.match(tools, /add_scene/);
  assert.match(tools, /Do not call any built-in Grok tool/);
});

test("a handoff prompt carries the shot so it can be pasted into Grok or Cursor", () => {
  const text = grokHandoffPrompt({
    prompt: "push in on the lake",
    model: "grok-imagine-video-1.5",
    seconds: 8,
    width: 1280,
    height: 736,
    firstFrame: "https://cdn.example/start.png",
    lastFrame: null,
    images: ["https://cdn.example/face.png"],
  });
  assert.match(text, /Paste this into Grok or Cursor/);
  assert.match(text, /push in on the lake/);
  assert.match(text, /grok-imagine-video-1\.5/);
  assert.match(text, /720p/);
  assert.match(text, /16:9/);
  assert.match(text, /https:\/\/cdn\.example\/start\.png/);
  assert.match(text, /https:\/\/cdn\.example\/face\.png/);
  assert.match(text, /reference_to_video/);
  assert.match(text, /\/v1\/videos\/generations/);
});

test("image and video prompts name the one tool they may call", () => {
  assert.match(grokImagePrompt({ prompt: "a lake", aspect: "16:9", resolution: "1k", editPaths: [] }), /image_gen/);
  assert.match(grokImagePrompt({ prompt: "sketch", aspect: null, resolution: "1k", editPaths: ["a.png"] }), /image_edit/);
  const video = grokVideoPrompt({
    prompt: "push in", aspect: "16:9", resolution: "720p", seconds: 8,
    firstFrame: "start.png", lastFrame: null, images: [],
  });
  assert.match(video, /reference_to_video/);
  assert.match(video, /first_frame: start.png/);
  assert.match(video, /resolution_name: 720p/);
});
