import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  assignVoices, baseName, providerForEntry, speakingRoles, voiceRefPayload,
} from "./voiceRefs.ts";
import { VOICES, castVoice } from "../../director/cast_voice.js";
import { EL_VOICES, elVoiceName } from "./elVoices.ts";
import type { BibleEntry, Beat } from "./db/types.ts";

const read = (p: string) =>
  fs.readFileSync(path.join(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");

const chr = (id: string, name: string, extra: Partial<BibleEntry> = {}) => ({
  id, project_id: "p", kind: "character", name, summary: null, doc: {},
  identity_line: null, voice_ref_asset_id: null, status: "draft", version: 1,
  created_at: "", updated_at: "", ...extra,
} as BibleEntry);

const beat = (dialogue: Beat["dialogue"]): Beat => ({
  id: "b", scene_id: "s", idx: 0, duration_ms: 3000, camera: null,
  action: "", dialogue, sfx: null, meta: {},
});

/* ── handing out ElevenLabs voices ───────────────────────────────────────── */

const LIBRARY = new Set(VOICES.map((v) => v.voice_id));

test("assignVoices hands out library voices, not preset names", () => {
  // The bar sent OpenAI's six preset names ("onyx") as `el_voice_id`, which is
  // not an ElevenLabs voice, so every clip recorded from it was refused.
  const roles = speakingRoles(
    [chr("1", "Ada", { doc: { voice: "deep and low" } }),
     chr("2", "Ben", { doc: { voice: "deep and low" } })],
    [beat([{ speaker_id: "1", speaker: "Ada", line: "Hello." },
           { speaker_id: "2", speaker: "Ben", line: "Hi." }])]);
  const got = assignVoices(roles);
  for (const v of got.values()) assert.ok(LIBRARY.has(v), v);
  assert.notEqual(got.get("1"), got.get("2"), "two people, two voices");
});

test("assignVoices avoids the voices the project already speaks in", () => {
  // A returning lead and a new supporting character otherwise get handed the
  // same voice, and nothing on screen shows it.
  const roles = speakingRoles(
    [chr("1", "Ada", { doc: { voice: "deep gravel" } })],
    [beat([{ speaker_id: "1", speaker: "Ada", line: "Hello." }])]);
  const first = assignVoices(roles).get("1")!;
  assert.equal(first, castVoice("deep gravel", new Set(), ""), "the worker's own rule");
  assert.notEqual(assignVoices(roles, [first]).get("1"), first);
});

test("a character already cast keeps the voice their lines are recorded in", () => {
  const mine = VOICES[3].voice_id;
  const roles = speakingRoles(
    [chr("1", "Ada", { doc: { voice: "deep", el_voice_id: mine } })],
    [beat([{ speaker_id: "1", speaker: "Ada", line: "Hello." }])]);
  assert.equal(assignVoices(roles, [mine]).get("1"), mine);
});

test("a character on a retired voice counts as the replacement", () => {
  const sarah = "EXAVITQu4vr4xnSDxMaL", talia = "OZ0L6eISlOejga3XjDFt";
  const roles = speakingRoles(
    [chr("1", "Ada", { doc: { el_voice_id: sarah } }),
     chr("2", "Bea", { doc: { voice: "soft, warm, gentle woman" } })],
    [beat([{ speaker_id: "1", speaker: "Ada", line: "Hello." },
           { speaker_id: "2", speaker: "Bea", line: "Hi." }])]);
  const got = assignVoices(roles, [sarah]);
  assert.equal(got.get("1"), talia);
  assert.notEqual(got.get("2"), talia, "Bea would sound like Ada");
  assert.equal(elVoiceName(sarah), "Talia", "the sheet names the voice they speak in");
  assert.ok(EL_VOICES.every((v) => LIBRARY.has(v.id) && v.hint));
});

/* ── who speaks ──────────────────────────────────────────────────────────── */

test("speakers come back in the order they first speak, with their first line", () => {
  const bible = [chr("1", "Ada"), chr("2", "Ben")];
  const roles = speakingRoles(bible, [
    beat([{ speaker_id: "2", speaker: "Ben", line: "You're late." },
          { speaker_id: "1", speaker: "Ada", line: "I'm not." }]),
    beat([{ speaker_id: "1", speaker: "Ada", line: "A later line." }]),
  ]);
  assert.deepEqual(roles.map((r) => r.entry.name), ["Ben", "Ada"]);
  assert.equal(roles[1].line, "I'm not.");
});

test("a name resolves without an id, because a fresh board has no ids", () => {
  const roles = speakingRoles([chr("1", "Ada")],
    [beat([{ speaker_id: "", speaker: "ada", line: "Hi." }])]);
  assert.equal(roles.length, 1);
});

test("an outfit variant answers to its base name", () => {
  const roles = speakingRoles([chr("1", "Ada — flight suit")],
    [beat([{ speaker_id: "", speaker: "Ada", line: "Hi." }])]);
  assert.equal(roles.length, 1);
});

test("a base name with two owners is a MISS, not a guess", () => {
  // Picking either would pin a clip to the wrong character, and every block
  // that character is in would then hear it. Skipping leaves them visibly
  // without a voice, which is the recoverable failure.
  const roles = speakingRoles([chr("1", "Rei"), chr("2", "Guide Rei")],
    [beat([{ speaker_id: "", speaker: "rei", line: "Hi." }])]);
  // "Rei" is a FULL name here, so it still resolves; the ambiguous case is a
  // base that belongs to neither entry outright.
  assert.deepEqual(roles.map((r) => r.entry.id), ["1"]);
  const other = speakingRoles([chr("1", "Rei — coat"), chr("2", "Rei — armour")],
    [beat([{ speaker_id: "", speaker: "Rei", line: "Hi." }])]);
  assert.deepEqual(other, []);
});

test("a character who does not speak is not offered a voice", () => {
  assert.deepEqual(speakingRoles([chr("1", "Ada")], [beat(null)]), []);
});

test("having a clip is reported, not filtered", () => {
  // The bar counts BOTH — "3 of 5 have a voice" needs the ones that do.
  const roles = speakingRoles([chr("1", "Ada", { voice_ref_asset_id: "a1" })],
    [beat([{ speaker_id: "1", speaker: "Ada", line: "Hi." }])]);
  assert.equal(roles[0].have, true);
});

/* ── the payload ─────────────────────────────────────────────────────────── */

test("the delivery note is not cut off mid-phrase", () => {
  // MEASURED on the live bible: 63 of the 92 characters carrying a
  // `doc.voice` are over the old 80-character cap (max 384, mean 92). That
  // cap was sized for ElevenLabs, where this field is keyword-matched onto
  // ONE v3 audio tag; on Breeze and Qwen it is the natural-language
  // instruction a voice is DESIGNED from, and the tail is where the writer
  // puts the part that makes it a particular person. Captain Rhea Dorne's
  // reached the engine as "...a clipped frontier-station " — the accent gone,
  // mid-phrase, silently.
  const voice = "A gravelly contralto with a slow deliberate pace and "
    + "a clipped frontier-station accent.";
  assert.equal(voice.length, 87);
  const [role] = speakingRoles([chr("1", "Rhea", { doc: { voice } })],
    [beat([{ speaker_id: "1", speaker: "Rhea", line: "Listen up." }])]);
  assert.equal(voiceRefPayload(role, { provider: "breeze", voice: null }).emotion,
    voice, "the whole descriptor, accent and all");
  // ...still bounded, and by more than the longest thing in the bible.
  const long = "x".repeat(900);
  const [big] = speakingRoles([chr("2", "Big", { doc: { voice: long } })],
    [beat([{ speaker_id: "2", speaker: "Big", line: "Hi." }])]);
  assert.equal(String(voiceRefPayload(big, {}).emotion).length, 400);
});


test("the clip says the character's own first line", () => {
  const [role] = speakingRoles([chr("1", "Ada", { doc: { voice: "warm alto" } })],
    [beat([{ speaker_id: "1", speaker: "Ada", line: "I'm not late." }])]);
  const p = voiceRefPayload(role, { provider: "breeze", voice: null });
  assert.equal(p.text, "I'm not late.");
  assert.equal(p.provider, "breeze");
  assert.equal(p.emotion, "warm alto");
  assert.equal(p.bible_entry_id, "1");
  // WHOSE voice, as opposed to where the clip lands. Without it the named
  // provider's branch resolves nothing and the line is read by a stock voice.
  assert.equal(p.speaker_entry_id, "1");
  assert.deepEqual(p.byok_providers, ["breeze"]);
  assert.equal(p.label, "voice ref · Ada");
  // No preset was picked, so none is sent — the provider's own default wins
  // rather than a preset that means nothing to it.
  assert.ok(!("voice" in p));
});

test("with no engine named the worker casts them, and ElevenLabs is the key it may need", () => {
  const [role] = speakingRoles([chr("1", "Ada")],
    [beat([{ speaker_id: "1", speaker: "Ada", line: "Hi." }])]);
  const p = voiceRefPayload(role, {});
  assert.ok(!("provider" in p));
  assert.deepEqual(p.byok_providers, ["elevenlabs"]);
  // OpenAI's speech models were shut down on 2027-01-06, so no job names its
  // key: Rust would hand it to a process that has nothing to speak with.
  for (const provider of [undefined, "breeze", "qwen", "elevenlabs"]) {
    assert.ok(!(voiceRefPayload(role, { provider }).byok_providers as string[])
      .includes("openai"));
  }
});

test("a speaker with no line yet still gets a clip", () => {
  const [role] = speakingRoles([chr("1", "Ada")],
    [beat([{ speaker_id: "1", speaker: "Ada", line: "" }])]);
  assert.match(String(voiceRefPayload(role, {}).text), /how Ada sounds/);
});

test("an empty delivery note is omitted rather than sent blank", () => {
  const [role] = speakingRoles([chr("1", "Ada")],
    [beat([{ speaker_id: "1", speaker: "Ada", line: "Hi." }])]);
  assert.ok(!("emotion" in voiceRefPayload(role, {})));
});

test("the label drops a variant's outfit suffix", () => {
  assert.equal(baseName("Ada — flight suit"), "Ada");
});

test("bible_entry_id is what makes the clip the character's anchor", () => {
  // `handle_tts` pins the result onto the entry off this key and the
  // reviewer's speaker verifier baselines every take against it. A payload
  // without it registers an ordinary library asset and the character stays
  // voiceless — which looks like the job having failed when it succeeded.
  const tts = read("worker/handlers/tts.py");
  assert.ok(tts.includes("bible_entry_id"));
});

test("providerForEntry reads the casting already on the entry", () => {
  // Explicit voice_provider wins when set
  assert.equal(providerForEntry({ voice_provider: "breeze" }), "breeze");
  assert.equal(providerForEntry({ voice_provider: "elevenlabs" }), "elevenlabs");
  // Retired: a sheet that saved it says nothing, so the casting decides.
  assert.equal(providerForEntry({ voice_provider: "openai" }), null);
  assert.equal(providerForEntry({ voice_provider: "openai", el_voice_id: "v1" }), "elevenlabs");
  assert.equal(providerForEntry({ voice_provider: "breeze", el_voice_id: "v1" }), "breeze");
  assert.equal(providerForEntry({ breeze_voice: { asset_id: "a1" } }), "breeze");
  // EVERY local engine keeps its designed clip at `doc.<engine>_voice`, so the
  // inference walks them rather than naming Breeze — a character cast on the
  // second one read as UNCAST, and the sheet then opened on Breeze and offered
  // to re-record a voice that already existed.
  assert.equal(providerForEntry({ voice_provider: "qwen" }), "qwen");
  assert.equal(providerForEntry({ qwen_voice: { asset_id: "a2" } }), "qwen");
  assert.equal(providerForEntry({ qwen_voice: { asset_id: "a2" }, el_voice_id: "v1" }), "qwen");
  assert.equal(providerForEntry({ el_voice_id: "v1" }), "elevenlabs");
  // Uncast sends nothing, which is what the planner sends and what
  // `_pick_provider` is written to answer.
  assert.equal(providerForEntry({}), null);
  assert.equal(providerForEntry(null), null);
  // A breeze row with no clip yet is not a cast voice.
  assert.equal(providerForEntry({ breeze_voice: {} }), null);
});

test("voiceRefPayload passes el_voice_id when ElevenLabs voice is specified", () => {
  const role = {
    entry: { id: "e1", project_id: "p1", name: "Dr. Sato", kind: "character", doc: {} },
    line: "Hello world", descriptor: "gravelly", have: false,
  };
  const payload = voiceRefPayload(role, { provider: "elevenlabs", voice: "v_sarah" });
  assert.equal(payload.provider, "elevenlabs");
  assert.equal(payload.el_voice_id, "v_sarah");
  assert.equal(payload.voice, "v_sarah");
});

/* ── OpenAI's speech models are gone (2027-01-06) ────────────────────────── */

test("no shipped code names a retired OpenAI speech model or its endpoint", () => {
  // The Python half is test_desktop_planner.py. The browser never called them,
  // and nothing here may start to. Comments may still say why; the catalogue
  // row's display name lives in scripts/gen_model_catalog.py and the file it writes.
  const walk = (dir: string): string[] => fs.readdirSync(path.join(process.cwd(), dir),
    { withFileTypes: true }).flatMap((e) => {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) return e.name === "node_modules" || e.name === "knowledge" ? [] : walk(p);
      return /\.(ts|tsx|js|jsx|mjs)$/.test(e.name) && !/\.test\.|\.gen\./.test(e.name) ? [p] : [];
    });
  const files = ["src", "api", "director", "supabase/functions", "mcp"]
    .filter((dir) => fs.existsSync(path.join(process.cwd(), dir))).flatMap(walk);
  assert.ok(files.length > 200, `the scan found ${files.length} files`);
  const bad = files.filter((f) =>
    /gpt-4o-mini-tts|(?<![\w-])tts-1(-hd)?(?![\w-])|api\.openai\.com\/v1\/audio|\/audio\/speech/
      .test(read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")));
  assert.deepEqual(bad, []);
});

test("the openai-tts row is off, and the migration writes what the sync writes", () => {
  // Two writers of one row. A sync run after the migration that still said
  // `enabled` would quietly put a dead model back in every picker.
  const py = read("scripts/gen_model_catalog.py");
  const row = py.slice(py.indexOf('row("openai-tts"'), py.indexOf('row("elevenlabs-v3"'));
  assert.match(row, /enabled=False/);
  const sql = read("supabase/migrations/20261226100000_retire_openai_tts.sql");
  assert.match(sql, /set enabled = false/);
  const joined = (s: string, from: string, q: string) => {
    const at = s.indexOf(from);
    assert.ok(at > 0, from);
    const run = s.slice(at + from.length)
      .match(new RegExp(`^[:,]?\\s*((?:${q}[^${q}]*${q}\\s*)+)`))!;
    return [...run[1].matchAll(new RegExp(`${q}([^${q}]*)${q}`, "g"))].map((m) => m[1]).join("");
  };
  const caps = row.slice(row.indexOf("capabilities="));  // `pricing` has a note too
  for (const k of ["blocked", "note"]) {
    assert.equal(joined(caps, `"${k}"`, '"'), joined(sql, `'${k}'`, "'"), k);
  }
});

test("an OpenAI key no longer claims to unlock speech", () => {
  // `speak` is what routes a speech job to this machine and lists a voice
  // engine under the user's own key.
  const src = read("src/lib/byokProviders.ts");
  const openai = src.slice(src.indexOf('id: "openai"'));
  const unlocks = openai.match(/unlocks:\s*\[([^\]]*)\]/)![1];
  assert.ok(!unlocks.includes('"speak"'), unlocks);
  assert.ok(unlocks.includes('"chat"'), "it still runs the director");
});
