// The Shots rail's fetch plan, and the shape of the context panel's queries.
//
// On 2026-09-25 a hidden tab on a 145-block storyboard sent ~24 REST calls a
// second for fifty minutes and took the Supabase API down with it. Most of it
// was the context panel: one loader subscribed to nine tables, re-run on every
// `jobs` progress write and `pod_status` heartbeat, fetching every take of
// every block and an asset row for each (seven 80-id requests) to draw 145
// thumbnails. These pin the three things that made it proportionate:
// fetch only what a row can draw, re-run only on what a row shows, and run
// nothing for a panel that is not open. The scheduling half — one run in
// flight, nothing while hidden — is hooks/liveSchedule.test.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  chunkIds, clipOf, shotAssetIds, shotTakeOf, shotTakePlan,
  type ShotBlock, type ShotClip, type ShotTake,
} from "./shotsRail.ts";
import { LOCAL_TABLE_SET } from "./localSchema.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Normalised to LF: a CRLF checkout would otherwise widen or break the parses
// below without failing them (see CLAUDE.md's Windows notes).
const read = (rel: string) => fs.readFileSync(path.join(HERE, rel), "utf8").replace(/\r\n/g, "\n");

/** The storm's own storyboard, in shape: 145 blocks, every one with an active
 *  take, 351 takes in all, and a placed clip per block on the cut. */
function storyboard() {
  const blocks: ShotBlock[] = [];
  const takes: ShotTake[] = [];
  const clips: ShotClip[] = [];
  for (let i = 0; i < 145; i++) {
    const id = `b${i}`;
    const n = 1 + (i % 3) + (i < 62 ? 1 : 0);          // 1-4 takes; 351 over the board
    for (let k = 0; k < n; k++) takes.push({ id: `${id}t${k}`, block_id: id, asset_id: `${id}a${k}` });
    blocks.push({ id, active_take_id: `${id}t${n - 1}` });
    clips.push({ block_id: id, take_id: null, asset_id: `${id}a${n - 1}` });
  }
  return { blocks, takes, clips };
}

const byId = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, x]));

test("the fixture is the storm's shape", () => {
  const { blocks, takes } = storyboard();
  assert.equal(blocks.length, 145);
  assert.equal(takes.length, 351);
});

test("a block with an active take needs THAT take, and none of its others", () => {
  const { blocks } = storyboard();
  const plan = shotTakePlan(blocks);
  assert.equal(plan.takeIds.length, 145);
  assert.deepEqual(plan.fallbackBlockIds, [], "no block falls back to fetching all its takes");
});

test("only the active takes' media is fetched — 145 rows, not one per take and clip", () => {
  const { blocks, takes, clips } = storyboard();
  const plan = shotTakePlan(blocks);
  const fetched = takes.filter((t) => plan.takeIds.includes(t.id));
  const ids = shotAssetIds(blocks, clips, byId(fetched), new Map());
  assert.equal(ids.length, 145);
  const active = new Set(blocks.map((b) => b.active_take_id));
  const assetToTake = new Map(takes.map((t) => [t.asset_id, t.id]));
  assert.ok(ids.every((a) => active.has(assetToTake.get(a) ?? "")),
    "every asset fetched is an active take's");
  // The loader used to ask for 351 take assets + the bible's + every clip's,
  // in 80-id requests. The rail alone is now two.
  assert.equal(chunkIds(ids).length, 2);
  assert.ok(chunkIds([...new Set([...takes.map((t) => t.asset_id), ...clips.map((c) => c.asset_id!)])]).length >= 5);
});

test("a block with NO active take falls back, and only that block's takes are fetched", () => {
  const blocks: ShotBlock[] = [
    { id: "a", active_take_id: "a1" },
    { id: "b", active_take_id: null },
  ];
  const plan = shotTakePlan(blocks);
  assert.deepEqual(plan.takeIds, ["a1"]);
  assert.deepEqual(plan.fallbackBlockIds, ["b"]);
  const fallback: ShotTake[] = [{ id: "b1", block_id: "b", asset_id: "bx" }];
  const takeById = byId([{ id: "a1", block_id: "a", asset_id: "ax" }, ...fallback]);
  const ids = shotAssetIds(blocks, [], takeById, new Map(fallback.map((t) => [t.block_id, t])));
  assert.deepEqual(ids.sort(), ["ax", "bx"]);
});

test("a row draws active take, else the clip's pinned take, else any take — the rail's own order", () => {
  const takeById = byId<ShotTake>([
    { id: "act", block_id: "b", asset_id: "A" },
    { id: "pin", block_id: "b", asset_id: "P" },
  ]);
  const anyTake = new Map<string, ShotTake>([["b", { id: "any", block_id: "b", asset_id: "N" }]]);
  const clip = { block_id: "b", take_id: "pin", asset_id: "C" };
  assert.equal(shotTakeOf({ id: "b", active_take_id: "act" }, clip, takeById, anyTake)?.id, "act");
  assert.equal(shotTakeOf({ id: "b", active_take_id: null }, clip, takeById, anyTake)?.id, "pin");
  assert.equal(shotTakeOf({ id: "b", active_take_id: null }, undefined, takeById, anyTake)?.id, "any");
  assert.equal(shotTakeOf({ id: "b", active_take_id: null }, undefined, new Map(), new Map()), null);
});

test("a pin naming ANOTHER block's take is ignored — that is a different shot's footage", () => {
  // `take_id` is a plain uuid and a clip's `block_id` moves under it
  // (block_from_clip, a copy), so a pin can name a take of some other block.
  // Loaded here because that block's take is active — which is exactly when it
  // is in the map and the row would otherwise draw the wrong shot.
  const takeById = byId<ShotTake>([{ id: "xAct", block_id: "x", asset_id: "X" }]);
  const own = new Map<string, ShotTake>([["b", { id: "bAny", block_id: "b", asset_id: "B" }]]);
  const clip = { block_id: "b", take_id: "xAct", asset_id: "C" };
  assert.equal(shotTakeOf({ id: "b", active_take_id: null }, clip, takeById, own)?.id, "bAny");
  assert.equal(shotTakeOf({ id: "b", active_take_id: null }, clip, takeById, new Map()), null);
  // …and with no take of its own the row falls to the clip's media, not X's.
  assert.deepEqual(shotAssetIds([{ id: "b", active_take_id: null }], [clip], takeById, new Map()), ["C"]);
});

test("a clip's own media is fetched only where no take resolved", () => {
  const blocks: ShotBlock[] = [
    { id: "a", active_take_id: "a1" },
    { id: "b", active_take_id: null },
  ];
  const clips: ShotClip[] = [
    { block_id: "a", take_id: null, asset_id: "clipA" },
    { block_id: "b", take_id: null, asset_id: "clipB" },
  ];
  const takeById = byId<ShotTake>([{ id: "a1", block_id: "a", asset_id: "takeA" }]);
  assert.deepEqual(shotAssetIds(blocks, clips, takeById, new Map()).sort(), ["clipB", "takeA"]);
});

test("the placed clip is the FIRST one naming the block, as the rail has always read it", () => {
  const clips = [
    { block_id: "x", take_id: null, asset_id: "1" },
    { block_id: "b", take_id: null, asset_id: "2" },
    { block_id: "b", take_id: null, asset_id: "3" },
  ];
  assert.equal(clipOf(clips, "b")?.asset_id, "2");
  assert.equal(clipOf(clips, "none"), undefined);
});

test("chunkIds keeps every id, in order, in runs of at most the size", () => {
  const ids = Array.from({ length: 161 }, (_, i) => `id${i}`);
  const runs = chunkIds(ids, 80);
  assert.deepEqual(runs.map((r) => r.length), [80, 80, 1]);
  assert.deepEqual(runs.flat(), ids);
  assert.deepEqual(chunkIds([]), []);
});

/* ── the context panel's queries, read from its source ───────────────────── */

/** Every `useLiveQuery(…)` call in a file, as the text between its parens.
 *  Skips strings and comments so a paren inside one cannot end a call early. */
function liveQueryCalls(src: string): string[] {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const start = src.indexOf("useLiveQuery(", at);
    if (start < 0) return out;
    let i = start + "useLiveQuery(".length;
    let depth = 1;
    while (i < src.length && depth > 0) {
      const c = src[i];
      if (c === '"' || c === "'" || c === "`") {
        const q = c;
        i++;
        while (i < src.length && src[i] !== q) { if (src[i] === "\\") i++; i++; }
      } else if (c === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") i++;
      } else if (c === "/" && src[i + 1] === "*") {
        i = src.indexOf("*/", i + 2) + 1;
      } else if (c === "(") depth++;
      else if (c === ")") depth--;
      i++;
    }
    out.push(src.slice(start + "useLiveQuery(".length, i - 1));
    at = i;
  }
}

/** The tables a call names — its subscription list and any `.from()` inside
 *  an inline loader, which is a superset of what it re-runs on. (Every table
 *  here is a local project's; there is no realtime publication to read.) */
const tablesIn = (call: string) =>
  new Set([...call.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).filter((t) => LOCAL_TABLE_SET.has(t)));

test("the parser finds calls and ignores parens inside strings", () => {
  const calls = liveQueryCalls('x = useLiveQuery(() => f("(("), ["jobs"], []); y = useLiveQuery(g, [], [a]);');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].endsWith('["jobs"], []'));
});

test("the context panel has no catch-all query any more", () => {
  const calls = liveQueryCalls(read("../components/shell/ContextPanel.tsx"));
  assert.ok(calls.length >= 6, `${calls.length} queries`);
  for (const c of calls) {
    assert.ok(tablesIn(c).size <= 3,
      `a query bound to ${[...tablesIn(c)].join(", ")} — the nine-table loader was the storm`);
  }
});

test("every context-panel query is switched by the panel it serves — a closed panel runs nothing", () => {
  for (const c of liveQueryCalls(read("../components/shell/ContextPanel.tsx"))) {
    assert.match(c, /enabled:\s*[A-Za-z(]/, `no \`enabled\` on: ${c.slice(0, 90)}…`);
  }
});

test("the Shots rail does not re-run on jobs, pod_status or assets ticks", () => {
  const shots = liveQueryCalls(read("../components/shell/ContextPanel.tsx"))
    .filter((c) => c.includes("loadShots("));
  assert.equal(shots.length, 1);
  const tables = tablesIn(shots[0]);
  for (const t of ["jobs", "pod_status", "assets"]) {
    assert.ok(!tables.has(t), `the rail re-runs on ${t}`);
  }
  assert.deepEqual([...tables].sort(), ["block_takes", "generation_blocks", "storyboards"]);
  assert.match(shots[0], /minIntervalMs:\s*\d{3,}/, "and it is throttled");
});

test("the rail reads narrow block rows, never select('*') on generation_blocks", () => {
  const src = read("../components/shell/ContextPanel.tsx");
  assert.doesNotMatch(src, /from\("generation_blocks"\)\s*\.select\("\*"\)/);
  const cols = src.match(/const SHOT_BLOCK_COLS = "([^"]+)"/)?.[1] ?? "";
  for (const heavy of ["compiled_prompt", "ref_plan", "audio_refs", "*"]) {
    assert.ok(!cols.split(",").includes(heavy), `SHOT_BLOCK_COLS carries ${heavy}`);
  }
  for (const needed of ["id", "idx", "status", "t_start_ms", "t_end_ms", "mode", "active_take_id", "params"]) {
    assert.ok(cols.split(",").includes(needed), `SHOT_BLOCK_COLS lacks ${needed}, which the rail reads`);
  }
});

test("the loader reads the timeline's clips at run time, not from a stale closure", () => {
  const src = read("../components/shell/ContextPanel.tsx");
  const loader = src.slice(src.indexOf("async function loadShots("), src.indexOf("interface CastData"));
  assert.match(loader, /useTimelineStore\.getState\(\)\.clips/);
});

test("the top bar's queue badge is throttled", () => {
  // `jobs` alone: this build has no pod chip and no `pod_status` to watch.
  const calls = liveQueryCalls(read("../components/shell/TopBar.tsx"))
    .filter((c) => /\["jobs"\]/.test(c));
  assert.equal(calls.length, 1);
  assert.match(calls[0], /minIntervalMs:\s*\d{3,}/);
});
