import { test } from "node:test";
import assert from "node:assert/strict";
import { BATCH_COLUMNS, BATCH_SCAN_MAX, batchMembers, loadBatchMembers } from "./batchAssets.ts";

const a = (id: string, batch?: string, project = "p1") =>
  ({ id, kind: "image", b2_key: `k/${id}`, project_id: project,
     meta: batch ? { batch: { id: batch, index: 0, count: 3 } } : {} });

test("only the named batch's outputs are kept; single outputs are left alone", () => {
  const rows = [a("1", "B"), a("2"), a("3", "C"), a("4", "B")];
  assert.deepEqual(batchMembers(rows, "B").map((r) => r.id), ["1", "4"]);
});

test("the loader pages the whole project, bounded to it, and never uses contains or a json path", async () => {
  const calls: string[] = [];
  const all = Array.from({ length: 1500 }, (_, i) => a(String(i), i % 700 === 0 ? "B" : undefined));
  const from = (t: string) => {
    calls.push(`from:${t}`);
    const q: any = {
      select: (s: string) => { calls.push(`select:${s}`); return q; },
      is: (c: string, v: unknown) => { calls.push(`is:${c}=${v}`); return q; },
      eq: (c: string, v: unknown) => { calls.push(`eq:${c}=${v}`); return q; },
      order: () => q,
      contains: () => { throw new Error("contains must not be used"); },
      range: (f: number, t2: number) => Promise.resolve({ data: all.slice(f, t2 + 1), error: null }),
    };
    return q;
  };
  const got = await loadBatchMembers("B", "p1", from);
  assert.deepEqual(got.members.map((r) => r.id), ["0", "700", "1400"]);
  assert.equal(got.truncated, false);
  assert.ok(calls.some((c) => c.startsWith("select:") && !c.includes("*")), "selects named columns, not *");   // one is past the first 1000-row page
  assert.ok(calls.includes("eq:project_id=p1"));
  assert.ok(calls.includes("is:deleted_at=null"));
});

test("an asset with no project is looked up among project-less rows, not the whole table", async () => {
  const calls: string[] = [];
  const q: any = {
    select: () => q, eq: (c: string) => { calls.push(`eq:${c}`); return q; },
    is: (c: string, v: unknown) => { calls.push(`is:${c}=${v}`); return q; }, order: () => q,
    gte: () => q, lte: () => q,
    range: () => Promise.resolve({ data: [], error: null }),
  };
  await loadBatchMembers("B", null, () => q);
  assert.ok(calls.includes("is:project_id=null"));
  assert.ok(!calls.includes("eq:project_id"));
});

const pager = (rows: any[], calls: string[] = []) => {
  const q: any = {
    select: (c: string) => { calls.push(`select:${c}`); return q; }, eq: () => q, is: () => q, order: () => q,
    gte: () => { calls.push("gte"); return q; }, lte: () => { calls.push("lte"); return q; },
    range: (f: number, t: number) => Promise.resolve({ data: rows.slice(f, t + 1), error: null }),
  };
  return () => q;
};

test("cap boundary: exactly BATCH_SCAN_MAX rows reads as possibly incomplete; one fewer does not", async () => {
  const mk = (n: number) => Array.from({ length: n }, (_, i) => a(String(i)));
  assert.equal((await loadBatchMembers("B", "p1", pager(mk(BATCH_SCAN_MAX)))).truncated, true);
  assert.equal((await loadBatchMembers("B", "p1", pager(mk(BATCH_SCAN_MAX - 1)))).truncated, false);
});

test("a resumed batch with outputs days apart is one batch; no time window is applied", async () => {
  const calls: string[] = [];
  const rows = [
    { ...a("late", "B"), created_at: "2026-09-30T09:00:00Z" },
    { ...a("other"), created_at: "2026-09-28T09:00:00Z" },
    { ...a("early", "B"), created_at: "2026-09-25T09:00:00Z" },
  ];
  const got = await loadBatchMembers("B", "p1", pager(rows, calls));
  assert.deepEqual(got.members.map((r) => r.id), ["late", "early"]);
  assert.ok(!calls.includes("gte") && !calls.includes("lte"));
  assert.ok(calls.some((c) => c === `select:${BATCH_COLUMNS}`));
});
