import assert from "node:assert/strict";
import test from "node:test";

import { LocalStore, type StoreSnapshot } from "./localStore.ts";

test("an external project save merges by record id and keeps a pending delete", () => {
  const memory: StoreSnapshot = {
    version: 1,
    project_id: "p",
    updated_at: "2026-01-01T00:00:00.000Z",
    revision: 4,
    pending: [{ table: "scenes", pk: "gone", op: "delete", rev: 4 }],
    tables: {
      scenes: [
        { id: "keep", scene_prompt: "local newer", updated_at: "2026-02-01T00:00:00.000Z" },
        { id: "added-here", scene_prompt: "mine", updated_at: "2026-02-01T00:00:00.000Z" },
      ],
    },
  };
  const disk: StoreSnapshot = {
    version: 1,
    project_id: "p",
    updated_at: "2026-01-02T00:00:00.000Z",
    revision: 5,
    tables: {
      scenes: [
        { id: "keep", scene_prompt: "disk older", updated_at: "2026-01-01T00:00:00.000Z" },
        { id: "gone", scene_prompt: "deleted locally", updated_at: "2026-01-01T00:00:00.000Z" },
        { id: "from-mcp", scene_prompt: "outside", updated_at: "2026-03-01T00:00:00.000Z" },
      ],
    },
  };
  const merged = LocalStore.mergeSnapshots(memory, disk);
  const ids = merged.tables.scenes.map((s) => s.id).sort();
  assert.deepEqual(ids, ["added-here", "from-mcp", "keep"]);
  assert.equal(merged.tables.scenes.find((s) => s.id === "keep")?.scene_prompt, "local newer");
  assert.equal(merged.revision, 6);
});
