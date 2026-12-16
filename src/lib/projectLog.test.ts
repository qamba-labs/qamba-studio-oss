import { test } from "node:test";
import assert from "node:assert/strict";
import { projectLog, readableError } from "./projectLog.ts";

const JSON_ERROR = "anthropic 404: {\"type\":\"error\",\"error\":{\"type\":\"not_found_error\",\"message\":\"model: gpt-6-luna\"},\"request_id\":\"req_1\"}";

test("a provider error keeps the message and drops the JSON envelope", () => {
  assert.equal(readableError(JSON_ERROR), "anthropic 404: model: gpt-6-luna");
  assert.equal(readableError(JSON_ERROR).includes("{"), false);
});

test("each job is an item, newest first, and a payload is not copied onto it", () => {
  const brief = "x".repeat(50_000);
  const log = projectLog({
    tables: {
      jobs: [
        {
          id: "old", kind: "image_gen", status: "done", created_at: "2026-12-16T07:00:00.000Z",
          progress_note: "26s on gpt-image-2.6-sunburst",
          payload: { label: "Gate Visitor · face reference", prompt: brief },
        },
        {
          id: "new", kind: "llm_task", status: "error", created_at: "2026-12-16T08:00:00.000Z",
          error_msg: JSON_ERROR,
          payload: { task: "plan_storyboard", brief },
        },
      ],
    },
  });
  const jobs = log.sections.find((s) => s.id === "jobs");
  assert.ok(jobs);
  assert.equal(jobs.items.length, 2);
  assert.equal(jobs.items[0].key, "jobs:new");
  assert.equal(jobs.items[0].title, "Director task · error");
  assert.equal(jobs.items[0].tone, "bad");
  assert.equal(jobs.items[0].detail, "anthropic 404: model: gpt-6-luna");
  assert.equal(jobs.items[1].title, "Image · done");
  assert.equal(jobs.items[1].detail, "26s on gpt-image-2.6-sunburst");
  assert.equal(jobs.items[1].tone, "ok");
  const dumped = JSON.stringify(log);
  assert.ok(dumped.length < 2000, `the list copied a payload (${dumped.length} bytes)`);
  assert.equal(dumped.includes("\"type\""), false);
});

test("story rows stay in file order and read as items, not JSON", () => {
  const log = projectLog({
    tables: {
      scenes: [
        { id: "a", idx: 0, slug: "RAIN-ROAD", scene_prompt: "Open on the abandonment." },
        { id: "b", idx: 1, slug: "THE_GATE", scene_prompt: "The gate opens." },
      ],
      beats: [{ id: "c", idx: 0, action: "The cat sits in the rain." }],
      assets: [{ id: "d", kind: "image", origin: "generated", b2_key: "byok/openai/face.png" }],
      chat_messages: [{
        id: "e", role: "user", created_at: "2026-12-16T07:27:24.050Z",
        content: [{ type: "text", text: "A cat trains under a Shaolin master." }],
      }],
      bible_entries: [{ id: "f", name: "Mainecoon", kind: "character", summary: "A huge brown-tabby." }],
    },
  });
  assert.deepEqual(log.sections.map((s) => s.id), [
    "chat_messages", "scenes", "beats", "assets", "bible_entries",
  ]);
  const scenes = log.sections.find((s) => s.id === "scenes")!;
  assert.deepEqual(scenes.items.map((it) => it.title), ["RAIN-ROAD", "THE GATE"]);
  assert.equal(log.sections.find((s) => s.id === "beats")!.items[0].title, "Beat 1");
  assert.equal(log.sections.find((s) => s.id === "assets")!.items[0].title, "face.png");
  assert.equal(log.sections.find((s) => s.id === "assets")!.items[0].detail, "generated · image");
  assert.equal(log.sections.find((s) => s.id === "chat_messages")!.items[0].title, "You");
  assert.match(log.sections.find((s) => s.id === "chat_messages")!.items[0].detail, /Shaolin/);
  for (const s of log.sections) for (const it of s.items) {
    assert.equal(it.title.includes("{"), false, it.title);
    assert.equal(it.detail.includes("{"), false, it.detail);
  }
});

test("a long table keeps the newest items and reports the rest", () => {
  const jobs = Array.from({ length: 100 }, (_, i) => ({
    id: `j${i}`, kind: "image_gen", status: "done",
    created_at: new Date(Date.UTC(2026, 11, 16, 0, i)).toISOString(),
    progress_note: `note ${i}`,
  }));
  const log = projectLog({ tables: { jobs } });
  const section = log.sections[0];
  assert.equal(section.total, 100);
  assert.equal(section.items.length, 80);
  assert.equal(section.items[0].detail, "note 99");
  assert.equal(section.items[79].detail, "note 20");
});

test("unsynced writes are their own items, and a non-snapshot is refused", () => {
  const log = projectLog({
    tables: { projects: [{ id: "p", title: "Master Mainecoon", medium: "series", style: "anime" }] },
    pending: [{ table: "projects", pk: "77af8926-52a6-45ba-ae85-a0b20a5fcaee", op: "upsert", rev: 1 }],
  });
  const pending = log.sections.find((s) => s.id === "pending");
  assert.equal(pending?.items[0].title, "Saved project");
  assert.equal(pending?.items[0].detail, "77af8926…");
  assert.equal(projectLog(null).readable, false);
  assert.equal(projectLog("not json").readable, false);
  assert.equal(projectLog({ tables: {} }).readable, true);
  assert.deepEqual(projectLog({ tables: {} }).sections, []);
});
