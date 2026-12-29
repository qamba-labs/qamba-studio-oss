import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { BRAND_FILE, brandForBackend, brandForModel, type Brand } from "./brands.ts";

test("every brand points at a logo file that is in the repo", () => {
  for (const [b, meta] of Object.entries(BRAND_FILE)) {
    const ext = meta.ext ?? "svg";
    const url = new URL(`../assets/brands/${meta.file}.${ext}`, import.meta.url);
    assert.ok(existsSync(url), `${b}: ${meta.file}.${ext} is missing`);
    // Drawn as an <img> or a CSS mask — never inlined — but a logo carrying
    // script or an external reference has no business in the bundle at all.
    if (ext === "svg") {
      assert.doesNotMatch(readFileSync(url, "utf8"), /<script|href=|foreignObject/i, b);
    }
  }
});

test("the studio's families map to their makers", () => {
  const cases: [string, string, Brand | null][] = [
    ["minimax-h3", "local", "minimax"], ["seedance-2.5", "atlas", "bytedance"],
    ["seedream", "fal", "bytedance"], ["wan3", "atlas", "alibaba"], ["wan2.2", "local", "alibaba"],
    ["gemini-omni", "atlas", "gemini"], ["gemini", "google", "gemini"],
    ["openai", "openai", "openai"], ["ltx-2.5", "local", "lightricks"],
    ["krea2", "local", "krea"], ["flux2", "local", "bfl"], ["qwen21", "local", "qwen"],
    ["sensenova", "local", "sensenova"],
    ["kling", "atlas", "kling"], ["fish", "fish", "fish"], ["fish-drama", "local", "fish"],
    ["breeze", "local", "breeze"], ["suno", "atlas", "suno"],
    ["yue2", "local", "yue2"], ["acestep", "local", "acestep"],
    ["muse-video", "atlas", "meta"], ["happywan", "atlas", "alibaba"], ["seedance-2.6", "atlas", "bytedance"],
    ["pixverse", "atlas", "pixverse"], ["mureka", "atlas", "mureka"],
    // A community finetune has no maker logo, so the picker draws its own glyph.
    ["anima", "local", null],
  ];
  for (const [family, provider, want] of cases) {
    assert.equal(brandForModel({ family, provider }), want, family);
  }
});

test("a director backend shows its model's maker, whoever's account it runs on", () => {
  assert.equal(brandForBackend("studio-claude-opus"), "claude");
  assert.equal(brandForBackend("byok:anthropic:claude-sonnet-5"), "claude");
  assert.equal(brandForBackend("studio-gpt-6-luna"), "openai");
  assert.equal(brandForBackend("openai-compat-astra"), "openai");
  assert.equal(brandForBackend("studio-gemini-flash"), "gemini");
  assert.equal(brandForBackend("ollama-local"), "ollama");
  assert.equal(brandForBackend("auto"), null);
});
