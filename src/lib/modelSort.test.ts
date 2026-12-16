import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compareVersionDesc,
  defaultTtsModel,
  familyGroupKey,
  groupAndSortModels,
  groupBackendsByProvider,
  parseVersionTuple,
  type SortableModel,
} from "./modelSort.ts";

test("parseVersionTuple extracts model versions without confusing param counts or resolutions", () => {
  assert.deepEqual(parseVersionTuple("ElevenLabs v4"), [4]);
  assert.deepEqual(parseVersionTuple("ElevenLabs v3 · tags"), [3]);
  assert.deepEqual(parseVersionTuple("Fish Audio Drama 3"), [3]);
  assert.deepEqual(parseVersionTuple("Fish Audio · S2 (hosted)"), [2]);
  assert.deepEqual(parseVersionTuple("Qwen3-TTS 1.7B (local)"), [3]);
  assert.deepEqual(parseVersionTuple("Seedance 2.5 · Atlas"), [2, 5]);
  assert.deepEqual(parseVersionTuple("Seedance 2.0 Mini · Atlas"), [2, 0]);
  assert.deepEqual(parseVersionTuple("MiniMax H3 API · 2K"), [3]);
  assert.deepEqual(parseVersionTuple("Qwen-Image-Edit 2511"), []);
  assert.deepEqual(parseVersionTuple("MMAudio · Large 44k v2"), [2]);
});

test("groupAndSortModels puts ElevenLabs first in TTS and groups Fish Audio variants newest-first", () => {
  const ttsRows: SortableModel[] = [
    { id: "openai-tts", family: "openai-tts", display_name: "OpenAI · gpt-4o-mini-tts", modes: ["tts"], sort: 50, enabled: true },
    { id: "elevenlabs-v3", family: "elevenlabs", display_name: "ElevenLabs v3 · tags", modes: ["tts"], sort: 57, enabled: true },
    { id: "fish-s2", family: "fish", display_name: "Fish Audio · S2 (hosted)", modes: ["tts"], sort: 52, enabled: true },
    { id: "breeze-tts-2", family: "breeze", display_name: "Breeze TTS 2 (local)", modes: ["tts"], sort: 53, enabled: true },
    { id: "qwen3-tts", family: "qwen3-tts", display_name: "Qwen3-TTS 1.7B (local)", modes: ["tts"], sort: 54, enabled: true },
    { id: "elevenlabs-v4", family: "elevenlabs", display_name: "ElevenLabs v4", modes: ["tts"], sort: 51, enabled: true },
    { id: "fish-drama-3", family: "fish-drama", display_name: "Fish Audio Drama 3", modes: ["tts"], sort: 58, enabled: true },
  ];

  const sorted = groupAndSortModels(ttsRows, { mode: "tts" });
  assert.deepEqual(
    sorted.map((r) => r.id),
    [
      "elevenlabs-v4",
      "elevenlabs-v3",
      "openai-tts",
      "fish-drama-3",
      "fish-s2",
      "breeze-tts-2",
      "qwen3-tts",
    ],
  );
});

test("defaultTtsModel picks ElevenLabs v4 (or v3) before OpenAI", () => {
  const rows = [
    { id: "openai-tts", family: "openai-tts", enabled: true },
    { id: "elevenlabs-v3", family: "elevenlabs", enabled: true },
    { id: "elevenlabs-v4", family: "elevenlabs", enabled: true },
  ];
  assert.equal(defaultTtsModel(rows)?.id, "elevenlabs-v4");
  assert.equal(defaultTtsModel(rows.filter((r) => r.id !== "elevenlabs-v4"))?.id, "elevenlabs-v3");
  assert.equal(defaultTtsModel([{ id: "openai-tts", family: "openai-tts", enabled: true }])?.id, "openai-tts");
});

test("video families group together cleanly with newer versions above older ones", () => {
  const videoRows: SortableModel[] = [
    { id: "atlas-seedance2-mini", family: "seedance-2", display_name: "Seedance 2.0 Mini · Atlas", sort: 42, enabled: true },
    { id: "wan22-local", family: "wan2.2", display_name: "Wan 2.2 14B", sort: 14, enabled: true },
    { id: "atlas-wan3", family: "wan3", display_name: "Wan 3.0 · Atlas", sort: 41, enabled: true },
    { id: "ltx-ttgl-local", family: "ltx-2.3", display_name: "LTX 2.3 · TTGL", sort: 20, enabled: true },
    { id: "ltx-25-local", family: "ltx-2.5", display_name: "LTX 2.5 · native audio", sort: 22, enabled: true },
    { id: "atlas-seedance2.5", family: "seedance-2.5", display_name: "Seedance 2.5 · Atlas", sort: 40, enabled: true },
    { id: "atlas-seedance2.5-flash", family: "seedance", display_name: "Seedance 2.5 Flash · Atlas", sort: 39, enabled: true },
  ];

  const sorted = groupAndSortModels(videoRows);
  const wanIdx = sorted.filter((r) => familyGroupKey(r) === "wan").map((r) => r.id);
  const ltxIdx = sorted.filter((r) => familyGroupKey(r) === "ltx").map((r) => r.id);
  const sdIdx = sorted.filter((r) => familyGroupKey(r) === "seedance").map((r) => r.id);
  assert.deepEqual(wanIdx, ["atlas-wan3", "wan22-local"]);
  assert.deepEqual(ltxIdx, ["ltx-25-local", "ltx-ttgl-local"]);
  assert.deepEqual(sdIdx, ["atlas-seedance2.5", "atlas-seedance2.5-flash", "atlas-seedance2-mini"]);

  // Every Wan row must be adjacent in the flat list, and every Seedance row adjacent.
  const firstSd = sorted.findIndex((r) => familyGroupKey(r) === "seedance");
  assert.equal(familyGroupKey(sorted[firstSd + 1]), "seedance");
  assert.equal(familyGroupKey(sorted[firstSd + 2]), "seedance");
});

test("groupBackendsByProvider organizes Director models under vendor headers newest-first", () => {
  const groups = groupBackendsByProvider([
    { id: "studio-gemini-flash", tier: "cloud", model: "Gemini 3.8 Flash" },
    { id: "studio-gemini-4-hydrogen", tier: "cloud", model: "Gemini 4 Hydrogen" },
    { id: "studio-gemini-4-carbon", tier: "cloud", model: "Gemini 4 Carbon" },
    { id: "studio-gpt-6-luna", tier: "cloud", model: "GPT-6 Luna" },
    { id: "openai-compat-astra", tier: "cloud", model: "GPT-6.2 Astra" },
    { id: "openai-compat-6-sol", tier: "cloud", model: "GPT-6.2 Sol" },
    { id: "openai-compat", tier: "cloud", model: "GPT-5.6 Luna" },
    { id: "studio-claude-opus", tier: "cloud", model: "Claude Opus 5.5" },
    { id: "claude-api-sonnet", tier: "cloud", model: "Claude Sonnet 5.5" },
    { id: "claude-api-fable", tier: "cloud", model: "Claude Fable 5.2" },
  ]);

  assert.deepEqual(groups.map((g) => g.provider), ["google", "openai", "anthropic"]);
  assert.deepEqual(
    groups[0].rows.map((r) => r.model),
    ["Gemini 4 Carbon", "Gemini 4 Hydrogen", "Gemini 3.8 Flash"],
  );
  assert.deepEqual(
    groups[1].rows.map((r) => r.model),
    ["GPT-6.2 Astra", "GPT-6.2 Sol", "GPT-6 Luna", "GPT-5.6 Luna"],
  );
  assert.deepEqual(
    groups[2].rows.map((r) => r.model),
    ["Claude Opus 5.5", "Claude Sonnet 5.5", "Claude Fable 5.2"],
  );
  assert.ok(compareVersionDesc("Gemini 4 Carbon", "Gemini 3.8 Flash") < 0);
});

test("a Grok backend groups under xAI", () => {
  const groups = groupBackendsByProvider([
    { id: "byok:xai:grok-4.7", tier: "byok", model: "Grok 4.7" },
  ]);
  assert.equal(groups[0].provider, "xai");
  assert.equal(groups[0].label, "xAI Grok");
});
