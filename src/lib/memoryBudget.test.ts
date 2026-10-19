/**
 * The memory preflight is a TWIN: the pod asks worker/memory_budget.py and the
 * desktop asks memoryBudget.ts, so both read one golden fixture the Python
 * wrote (`python worker/memory_budget.py --golden`; its own suite re-runs it
 * with --check). Two answers to "does a 719-frame pass fit" would be two
 * studios. The desktop half — which rung a model is, what the machine has —
 * is pinned below against the catalogue's own measured floors.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { footprint, judge, maxFrames, memoryNote, profileFor, type MemoryProfile } from "./memoryBudget.ts";
import { blockCap, preflightLocal, refuses, variantFor } from "./renderPreflight.ts";
import type { HardwareProfile } from "./desktop.ts";

interface Case {
  name: string;
  in: {
    profile: MemoryProfile; width: number; height: number; frames: number;
    weights_gb: number; slice_gb: number; vram_gb: number; ram_gb?: number;
    images?: number; ref_video_frames?: number[]; ram_need_gb?: number;
    grid?: [number, number]; hi?: number;
  };
  out: Record<string, number | string | boolean | null>;
}
const CASES: Case[] = JSON.parse(readFileSync(
  new URL("./__fixtures__/memory_budget_cases.json", import.meta.url), "utf8"));

const near = (a: unknown, b: unknown) =>
  typeof a === "number" && typeof b === "number" ? Math.abs(a - b) <= 0.011 : a === b;

for (const c of CASES) {
  test(`twin: ${c.name}`, () => {
    const a = c.in;
    const fp = footprint(a.profile, a.width, a.height, a.frames, {
      weights_gb: a.weights_gb, slice_gb: a.slice_gb, images: a.images ?? 0,
      ref_video_frames: a.ref_video_frames ?? [], ram_need_gb: a.ram_need_gb ?? null,
    });
    const got: Record<string, unknown> = {
      ...judge(fp, a.vram_gb, a.ram_gb ?? null),
      max_frames: maxFrames(a.profile, a.width, a.height, {
        weights_gb: a.weights_gb, slice_gb: a.slice_gb, vram_gb: a.vram_gb,
        ram_gb: a.ram_gb ?? null, images: a.images ?? 0, grid: a.grid ?? [17, 5],
        hi: a.hi ?? 719, ram_need_gb: a.ram_need_gb ?? null,
      }),
    };
    for (const [k, want] of Object.entries(c.out)) {
      assert.ok(near(got[k], want), `${k}: got ${got[k]} want ${want}`);
    }
  });
}

test("the measured pod cases land where they did", () => {
  const byName = (s: string) => CASES.find((c) => c.name.startsWith(s))!.out.verdict;
  assert.equal(byName("pod: the 294-frame edit"), "tight");
  assert.equal(byName("pod: a 702-frame"), "stream");
  assert.equal(byName("pod: the 311-frame PDD"), "tight");
  assert.equal(byName("pod: an ordinary"), "ok");
});

test("profiles are read off model ids and family ids alike", () => {
  assert.equal(profileFor("minimax-h3-pdd"), "h3");
  assert.equal(profileFor("local:minimax-h3/h3-q4"), "h3");
  assert.equal(profileFor("wan22-5b"), "wan5b");
  assert.equal(profileFor("wan21-1.3b"), "wan1b");
  assert.equal(profileFor("ltx25"), "ltx");
  assert.equal(profileFor("krea2"), null);
});

const mac16: HardwareProfile = {
  os: "macos", arch: "aarch64", cpu: "M3", cores: 8, ram_mb: 16384, free_disk_mb: 1e6,
  gpus: [{ name: "Apple M3", vendor: "apple", vram_mb: 16384, unified: true }], comfy_paths: [],
};
const rtx4090: HardwareProfile = {
  os: "windows", arch: "x86_64", cpu: "i9", cores: 24, ram_mb: 65536, free_disk_mb: 1e6,
  gpus: [{ name: "RTX 4090", vendor: "nvidia", vram_mb: 24564, unified: false }], comfy_paths: [],
};

test("the wizard's model keys resolve to the rung the desktop map loads", () => {
  assert.equal(variantFor("minimax-h3")?.variant.id, "h3-int8");
  assert.equal(variantFor("h3-pdd-local")?.variant.id, "h3-int8");
  assert.equal(variantFor("minimax-h3-q4")?.variant.id, "h3-q4");
  assert.equal(variantFor("local:minimax-h3/h3-q5")?.variant.id, "h3-q5");
  assert.equal(variantFor("krea2"), null);
});

test("a 10-second 720p H3 block on a 16GB Mac is refused, with the length that fits", () => {
  const p = preflightLocal("minimax-h3", { width: 1280, height: 704, frames: 243 }, mac16)!;
  assert.equal(p.check.verdict, "over");
  assert.ok(refuses(p));
  assert.match(p.note ?? "", /this machine has/);
});

test("a 24GB card renders that block, and says when it is running near the ceiling", () => {
  const p = preflightLocal("minimax-h3", { width: 1280, height: 704, frames: 243, images: 3 }, rtx4090)!;
  assert.notEqual(p.check.verdict, "over");
  assert.ok(!refuses(p));
  assert.ok(p.maxFrames && p.maxFrames >= 150, `maxFrames ${p.maxFrames}`);
});

test("stills and unknown models are not preflighted — nothing is claimed", () => {
  assert.equal(preflightLocal("local:krea2/krea2-fp8", { width: 1024, height: 1024, frames: 1 }, rtx4090), null);
  assert.equal(preflightLocal("minimax-h3", { width: 1280, height: 704, frames: 243 }, null), null);
});

test("an estimated family warns and never refuses", () => {
  const fp = footprint("wan14b", 1920, 1080, 241, { weights_gb: 30, slice_gb: 8 });
  const c = judge(fp, 8, null);
  assert.equal(c.verdict, "tight");
  assert.match(memoryNote(c, { frames: 241 }) ?? "", /^estimated/);
});

test("an episode's block cap: none on a big card, a shorter block on a small one, none at all on too small", () => {
  const big: HardwareProfile = { ...rtx4090, gpus: [{ ...rtx4090.gpus[0], vram_mb: 98304 }] };
  assert.equal(blockCap("minimax-h3", 1280, 704, big, { passFrames: 365, warmupF: 22 }), null);
  const cap = blockCap("minimax-h3", 1280, 704, rtx4090, { passFrames: 365, warmupF: 22 })!;
  assert.ok(cap.ms && cap.ms < 15000 && cap.ms > 5000, `cap ${cap.ms}`);
  // A 16GB Mac cannot stream the pruned rung at all (48GB of RAM measured).
  const none = blockCap("minimax-h3", 1280, 704, mac16, { passFrames: 365, warmupF: 22 })!;
  assert.equal(none.ms, null);
});
