import { test } from "node:test";
import assert from "node:assert/strict";
import { anchorSpecs, hostedPrompt, runHostedImageJob } from "./hostedImage.ts";
import type { JobIO } from "./jobIO.ts";
import type { Asset, Job } from "./db/types.ts";

function plane(tables: Record<string, Record<string, unknown>[]>) {
  const writes: { table: string; op: string; row: Record<string, unknown> }[] = [];
  const from = (table: string) => {
    const filters: { op: string; key: string; value: unknown }[] = [];
    const q: Record<string, unknown> = {};
    const add = (op: string, key: string, value: unknown) => {
      filters.push({ op, key, value });
      return q;
    };
    Object.assign(q, {
      select: () => q, order: () => q, limit: () => q,
      eq: (k: string, v: unknown) => add("eq", k, v),
      lt: (k: string, v: unknown) => add("lt", k, v),
      neq: (k: string, v: unknown) => add("neq", k, v),
      update: (row: Record<string, unknown>) => {
        writes.push({ table, op: "update", row });
        return q;
      },
      upsert: (row: Record<string, unknown>) => {
        writes.push({ table, op: "upsert", row });
        return q;
      },
      then: (resolve: (v: unknown) => void) => {
        let rows = [...(tables[table] ?? [])];
        for (const f of filters) {
          rows = rows.filter((r) => {
            if (f.op === "eq") return r[f.key] === f.value;
            if (f.op === "lt") return Number(r[f.key]) < Number(f.value);
            if (f.op === "neq") return r[f.key] !== f.value;
            return true;
          });
        }
        resolve({ data: rows, error: null });
      },
    });
    return q;
  };
  return {
    from, writes,
    upload: async () => ({ key: "k" }),
    register: async (a: never) => a,
  } as JobIO & { writes: typeof writes };
}

const FACE = {
  kind: "character", role: "face", name: "Gate Visitor",
  identity: "A juvenile cat with a smoke-gray coat and pale gold eyes.",
  style: "anime",
};

function job(payload: Record<string, unknown>): Job {
  return {
    id: "job-1", kind: "image_gen", lane: "local", status: "running",
    project_id: "p1", payload,
  } as unknown as Job;
}

test("a body sheet names the entry, not an asset that does not exist yet", () => {
  assert.deepEqual(anchorSpecs({
    anchor_entry_id: "gate", anchor_roles: ["face"],
  }), [{ entry_id: "gate", roles: ["face"] }]);
  assert.equal(anchorSpecs({ prompt: "x" }), null);
});

test("a face sheet is composed for the provider, not left as the short fallback", () => {
  const prompt = hostedPrompt({
    prompt: "character reference, face portrait: a cat",
    prompt_spec: FACE,
    byok_providers: ["openai"],
  }, "openai", false, []);
  assert.match(prompt, /portrait/i);
  assert.match(prompt, /smoke-gray/);
  assert.doesNotMatch(prompt, /^character reference, face portrait/);
});

test("a hosted body sheet is drawn from the face plate and filed on the entry", async () => {
  const io = plane({
    bible_assets: [
      { entry_id: "gate", asset_id: "face-1", role: "face", slot: 0 },
      { entry_id: "gate", asset_id: "old", role: "face", slot: 90 },
    ],
  });
  let seen: Job | null = null;
  const res = await runHostedImageJob(job({
    runner: "hosted",
    model_key: "gpt-image-2.6-sunburst",
    byok_providers: ["openai"],
    prompt: "character reference, full body: a cat",
    prompt_spec: { ...FACE, role: "full_body" },
    anchor_entry_id: "gate",
    anchor_roles: ["face"],
    width: 1024, height: 1024,
    auto_accept: true,
    target: { bible_entry_id: "gate", role: "full_body", slot: 1 },
  }), {}, io, {
    run: async (shaped) => {
      seen = shaped;
      return { assets: [{ id: "body-1" } as Asset], seconds: 4, costUsd: 0.06 };
    },
  });
  assert.equal(res.assets[0]?.id, "body-1");
  assert.ok(seen);
  assert.equal(seen!.model_id, "gpt-image-2.6-sunburst");
  const p = seen!.payload as { ref_asset_ids: string[]; prompt: string; quality: string };
  assert.deepEqual(p.ref_asset_ids, ["face-1"]);
  assert.match(p.prompt, /full-body/i);
  assert.equal(p.quality, "medium");
  assert.deepEqual(io.writes, [{
    table: "bible_assets", op: "upsert",
    row: { entry_id: "gate", asset_id: "body-1", role: "full_body", slot: 1 },
  }]);
});

test("a coverage grid is not staged as the plate", async () => {
  const io = plane({
    bible_assets: [
      { entry_id: "gate", asset_id: "grid", role: "coverage", slot: 2 },
    ],
  });
  let refs: string[] = ["unset"];
  await runHostedImageJob(job({
    model_key: "gpt-image-2.6-sunburst",
    byok_providers: ["openai"],
    prompt: "character reference, full body: a cat",
    prompt_spec: { ...FACE, role: "full_body" },
    anchor_entry_id: "gate",
    anchor_roles: ["turnaround"],
  }), {}, io, {
    run: async (shaped) => {
      refs = (shaped.payload as { ref_asset_ids: string[] }).ref_asset_ids;
      return { assets: [{ id: "x" } as Asset], seconds: 1, costUsd: 0 };
    },
  });
  assert.deepEqual(refs, []);
});
