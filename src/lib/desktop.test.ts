// What a machine is offered, and the two budgets that decide it.
//
// This is the one piece of the setup wizard that makes a PROMISE, so it is the
// one piece worth pinning. Getting it wrong is not cosmetic: it tells someone
// their laptop will render a 35GB checkpoint, they wait through the download,
// and the first job dies.
//
// IT USED TO PIN A SECOND LIST. `MODEL_PRESETS` + `recommendPreset` were a
// hand-written machine-to-plan mapping sitting beside `engineCatalog`, which
// answers the same question from measured data — and by the time the H3 tier
// benchmark landed, the hand-written numbers were wrong (it offered "H3 int8,
// 21GB download, 20GB VRAM" for a set measured at 35GB and an 8GB floor).
// Nothing in the UI called it. The presets are gone; the machines below are the
// part worth keeping, and they now interrogate `bestFor` — the answer the
// wizard actually shows.
//
// The profiles are real machines, including this one (`cargo test --lib
// detect_always -- --nocapture` prints it): a 16GB M3 Air, a 4090, a 12GB
// 4070 Ti, and a box with no GPU at all.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";

import {
  isLocalMediaUrl, machineBudgetGb, machineHost, machineRamGb, needsWebviewFetch,
  setLocalMediaOrigin, usableVramMb,
  type HardwareProfile,
} from "./desktop.ts";
import {
  FAMILIES, bestFor, bestVariant, blockedFiles, familyBlocker, fitNote, fits, hostBlocker,
  ramNeedGb, studioVideoRamGap,
  type FitHost, type Media, type ModelFamily, type ModelVariant,
} from "./engineCatalog.ts";

const base = {
  os: "Darwin 26.5.1", arch: "aarch64", cpu: "Apple M3", cores: 8,
  free_disk_mb: 121_429, comfy_paths: [],
};

const M3_AIR: HardwareProfile = {
  ...base, ram_mb: 16_384,
  gpus: [{ name: "Apple M3", vendor: "apple", vram_mb: 16_384, unified: true }],
};
const RTX_4090: HardwareProfile = {
  ...base, cpu: "AMD Ryzen 9", ram_mb: 65_536,
  gpus: [{ name: "NVIDIA GeForce RTX 4090", vendor: "nvidia", vram_mb: 24_564, unified: false }],
};
const RTX_4070TI: HardwareProfile = {
  ...base, cpu: "Intel i7", ram_mb: 32_768,
  gpus: [{ name: "NVIDIA GeForce RTX 4070 Ti", vendor: "nvidia", vram_mb: 12_282, unified: false }],
};
const HEADLESS: HardwareProfile = { ...base, ram_mb: 8_192, gpus: [] };

/** An Apple-silicon Mac of `gb` GB. The probe reports the GPU's memory AS the
 *  machine's RAM and flags it unified (`hardware.rs`), so the M3 Air above is
 *  `mac(16)` under another name. */
const mac = (gb: number): HardwareProfile => ({
  ...base, ram_mb: gb * 1024,
  gpus: [{ name: `Apple M3 · ${gb}GB`, vendor: "apple", vram_mb: gb * 1024, unified: true }],
});

/** What the wizard computes before it asks anything. */
const budgets = (p: HardwareProfile | null) =>
  [machineBudgetGb(p), machineRamGb(p)] as const;

/** Exactly the wizard's call: both budgets AND the kind of machine. */
const pickFor = (media: Media, p: HardwareProfile | null) => {
  const [v, r] = budgets(p);
  return bestFor(media, v, null, r, machineHost(p));
};
const videoFor = (p: HardwareProfile | null) => pickFor("video", p);
const idOf = (x: { family: ModelFamily; variant: ModelVariant } | null) =>
  x ? `${x.family.id}/${x.variant.id}` : null;
const fam = (id: string) => FAMILIES.find((f) => f.id === id)!;

test("a 24GB card with 64GB of RAM gets the PREFERRED H3 rung, not the biggest", () => {
  // The pod's own unpruned set has the highest VRAM floor of any rung and is
  // beaten by the pruned one at every tier — 24GB less download, 11GB less RAM,
  // no measured quality difference. Plain biggest-that-fits would hand a 4090
  // the worse deal, which is exactly what `ModelVariant.preferred` exists for.
  const pick = videoFor(RTX_4090);
  assert.equal(pick?.family.id, "minimax-h3");
  assert.equal(pick?.variant.id, "h3-int8");
  assert.ok(pick && fits(pick.variant, ...budgets(RTX_4090)));
});

test("a 12GB card with 32GB of RAM is refused the int8 rung ON RAM", () => {
  // It clears the VRAM floor (8GB) comfortably and wants 48GB of system memory,
  // which this machine does not have. The measurement that makes this real: a
  // 14G cgroup oom-killed a GGUF H3 run in 110 seconds.
  const [v, r] = budgets(RTX_4070TI);
  const h3 = FAMILIES.find((f) => f.id === "minimax-h3")!;
  const int8 = h3.variants.find((x) => x.id === "h3-int8")!;
  assert.ok(fits(int8, v), "the card is big enough");
  assert.ok(!fits(int8, v, r), "the memory is not");

  const pick = videoFor(RTX_4070TI);
  assert.equal(pick?.family.id, "minimax-h3", "a leaner H3 rung should still be offered");
  assert.notEqual(pick?.variant.id, "h3-int8");
  assert.ok((pick!.variant.ram_gb ?? 0) <= r);
});

test("unified memory is discounted, because it is not all available to a render", () => {
  // 16GB shared with the OS is not 16GB of VRAM. Treating it as such is how an
  // M3 Air gets promised a 35GB checkpoint.
  const [v] = budgets(M3_AIR);
  assert.ok(v < 10, `a 16GB unified machine reported a ${v}GB budget`);
  assert.ok(v < machineBudgetGb({ ...M3_AIR, gpus: [{ ...M3_AIR.gpus[0], unified: false }] }),
    "the discount is what does it");
});

test("a 16GB machine is offered no H3 at all — and that is the RAM, not the card", () => {
  // Both gates refuse it here, and the RAM one refuses even the 6GB rung. This
  // is the machine the benchmark's cgroup test was standing in for.
  const [v, r] = budgets(M3_AIR);
  const h3 = fam("minimax-h3");
  assert.ok(!h3.variants.some((x) => fits(x, v, r)), "no H3 rung may be offered here");
  assert.ok(!h3.variants.some((x) => fits(x, v, r, machineHost(M3_AIR))),
    "…read as the Mac it is, least of all");
  assert.ok(h3.variants.every((x) => (x.ram_gb ?? 0) > r),
    "every H3 rung wants more RAM than this machine has");
});

test("'more RAM would unlock H3' is said only where the card and the RAM are two things", () => {
  // THE NOTE'S WHOLE CLAIM is that the card is not what refused H3, so the fix
  // is memory and not a bigger GPU. On a DISCRETE 12GB card with 16GB of RAM
  // every H3 rung clears the VRAM floor and the leanest still wants 23GB, and
  // saying so is the point.
  const lowRam: HardwareProfile = { ...RTX_4070TI, ram_mb: 16_384 };
  assert.equal(studioVideoRamGap(...budgets(lowRam), false), 23);
  // With a rung that fits both axes there is nothing to explain.
  assert.equal(studioVideoRamGap(...budgets(RTX_4070TI), false), null);

  // ON UNIFIED MEMORY THE CARD IS THE RAM. A 16GB M3's "card" clears the 6GB
  // floor only because the same 16GB is counted twice — 9.6 as the card, 12 as
  // the RAM — so "this card could run it; a bigger GPU would not" is false on
  // every clause there. The wizard printed exactly that on the M3 Air.
  const [v, r] = budgets(M3_AIR);
  assert.ok(v + r > 16, "the double count this guards against");
  assert.equal(studioVideoRamGap(v, r, false), 23,
    "the same numbers on a discrete card DO name the gap — so the flag is what decides");
  assert.equal(studioVideoRamGap(v, r, true), null);

  // …and the wizard hands the flag in. Parsed rather than rendered: the
  // component builds a React tree and imports the Tauri bridge.
  const wizard = fs.readFileSync(
    path.join(process.cwd(), "src/components/modals/FirstRunSetupModal.tsx"), "utf8");
  assert.match(wizard, /studioVideoRamGap\(budgetGb, ramGb, !!gpu\?\.unified\)/);
});

/* ── Apple silicon: one pool of memory, and a GPU that cannot run fp8/int8 ─ */
//
// Two gaps, both measured on 2026-09-27 against this M3 Air's own engine
// (ComfyUI 0.33.0, torch 2.13.0) — see `MPS_CANNOT_RUN` and `ramNeedGb` in
// engineCatalog.ts for the evidence and for which half is an assumption.

test("machineHost reads the same card the two budgets read", () => {
  assert.deepEqual(machineHost(M3_AIR), { unified: true, mps: true });
  assert.deepEqual(machineHost(mac(64)), { unified: true, mps: true });
  assert.deepEqual(machineHost(RTX_4090), { unified: false, mps: false });
  // No GPU, no profile: a discrete-card reading, which refuses nothing extra —
  // the budgets are what say "nothing here" for these, not the host.
  assert.deepEqual(machineHost(HEADLESS), { unified: false, mps: false });
  assert.deepEqual(machineHost(null), { unified: false, mps: false });
});

test("what each size of Mac is recommended", () => {
  // Hand-checked against the catalogue, card = 60% of the pool, RAM = pool
  // less 4GB. With no mirror, as every other pin here: gated families (LTX 2.5)
  // are not candidates.
  const EXPECT: [gb: number, image: string, video: string][] = [
    // Krea 2's smallest rung is 11GB. Klein 4B's fp8 cannot run on the GPU, and
    // 9B's Q3_K_M (8GB) yields to 4B's near-lossless Q5_K_M (7GB). No H3: every
    // rung wants 23GB+ of RAM, and here the "card" IS that RAM.
    [16, "flux2-klein-4b/klein4b-q5", "wan22-14b/wan14b-q3"],
    // Krea 2 fits from Q6_K up, and its fp8 rung is refused for what it is, not
    // for its size. H3 Q4_K_M cleared each axis ALONE (6 <= 19.2, 27 <= 28) —
    // that was the double count — and needs 33GB of a 28GB pool. Wan 14B's fp8
    // pair is refused too, so its Q4_K_M pair is the video pick.
    [32, "krea2/krea2-q6", "wan22-14b/wan14b-q4"],
    // 6 + 23 = 29 <= 32: H3's leanest rung fits the pool, Q4_K_M (33) does not.
    [36, "krea2/krea2-q6", "minimax-h3/h3-q3"],
    // 6 + 31 = 37 <= 44: the closest quantisation to the int8 weights.
    [48, "krea2/krea2-q6", "minimax-h3/h3-q5"],
    // The pruned int8 rung would fit the pool (8 + 48 = 56 <= 60) and is the
    // family's PREFERRED rung — and the GPU cannot execute int8. Q5_K_M it is.
    [64, "krea2/krea2-q6", "minimax-h3/h3-q5"],
  ];
  for (const [gb, image, video] of EXPECT) {
    assert.equal(idOf(pickFor("image", mac(gb))), image, `${gb}GB Mac, image`);
    assert.equal(idOf(pickFor("video", mac(gb))), video, `${gb}GB Mac, video`);
  }
  assert.equal(idOf(pickFor("image", M3_AIR)), idOf(pickFor("image", mac(16))),
    "the M3 Air is a 16GB Mac and nothing else");
});

test("an fp8 or int8 rung is refused on Apple silicon for what it IS, not its size", () => {
  // MPS stores fp8 and cannot cast it; ComfyUI's int8 layers call an op MPS
  // does not implement. So no amount of memory makes these runnable — and a
  // budget-shaped refusal ("needs ~18GB") would send someone to buy a Mac that
  // still could not run them.
  for (const gb of [16, 64, 192]) {
    const [v, r] = budgets(mac(gb));
    const host = machineHost(mac(gb));
    for (const f of FAMILIES) {
      for (const x of f.variants) {
        const refused = x.precision === "fp8" || x.precision === "int8";
        assert.equal(hostBlocker(x, host) !== null, refused, `${x.id}`);
        if (!refused) continue;
        assert.ok(!fits(x, v, r, host), `${gb}GB Mac offered ${x.id}`);
        const note = fitNote(x, v, r, host)!;
        assert.match(note, new RegExp(`${x.precision}.*Apple silicon`), `${x.id}: ${note}`);
      }
      assert.ok(!["fp8", "int8"].includes(bestVariant(f, v, r, host)?.precision ?? ""),
        `${gb}GB Mac: ${f.id}'s best rung is one its GPU cannot run`);
    }
  }
  // NOT VACUOUS: the same budgets on a card that is not Apple's DO reach for
  // them — the fp8 Krea 2 rung and the preferred int8 H3 rung.
  const [v, r] = budgets(mac(64));
  assert.equal(bestVariant(fam("krea2"), v, r)?.id, "krea2-fp8");
  assert.equal(bestVariant(fam("minimax-h3"), v, r)?.id, "h3-int8");
  // …and a discrete card is never refused on precision at all.
  for (const f of FAMILIES) for (const x of f.variants) {
    assert.equal(hostBlocker(x, machineHost(RTX_4090)), null);
    assert.equal(hostBlocker(x), null);
  }
});

test("on unified memory a measured RAM figure is summed with the card's share", () => {
  // THE DOUBLE COUNT. H3's `vram_gb` and `ram_gb` were measured on a DISCRETE
  // card — a VRAM ceiling BESIDE separate host RAM — while a Mac's card budget
  // and RAM budget are 60% and all-but-4GB of the SAME memory. Reading them
  // independently offered a 32GB Mac H3 Q4_K_M: 6GB "on the card" and 27GB
  // "of RAM" out of one 32GB.
  //
  // THE SUM IS AN ASSUMPTION, NOT A MEASUREMENT: H3 has never been rendered on
  // unified memory. It is the conservative reading of the only numbers there
  // are, and a Mac measurement should replace it.
  const q4 = fam("minimax-h3").variants.find((x) => x.id === "h3-q4")!;
  const [v, r] = budgets(mac(32));
  const host = machineHost(mac(32));
  assert.ok(q4.vram_gb <= v && q4.ram_gb! <= r, "each axis alone clears it");
  assert.ok(fits(q4, v, r), "read as two pools, it fits");
  assert.equal(ramNeedGb(q4, host), 33);
  assert.ok(!fits(q4, v, r, host), "read as one pool, 6 + 27 > 28");
  assert.match(fitNote(q4, v, r, host)!, /33GB of shared memory/);
  // The family pill names the POOL, and the leanest rung that could run here —
  // not the 8GB int8 rung this GPU can never use.
  assert.equal(familyBlocker(fam("minimax-h3"), v, r, host), "needs ~29GB of memory · not this machine");

  // The rule, exactly, for every measured rung on every size of Mac.
  for (const gb of [16, 24, 32, 36, 48, 64, 96, 128, 192]) {
    const [cv, rv] = budgets(mac(gb));
    const h = machineHost(mac(gb));
    for (const x of FAMILIES.flatMap((f) => f.variants).filter((x) => x.ram_gb != null)) {
      const expected = !hostBlocker(x, h) && x.vram_gb <= cv && x.vram_gb + x.ram_gb! <= rv;
      assert.equal(fits(x, cv, rv, h), expected, `${x.id} on a ${gb}GB Mac`);
    }
  }
  // A discrete card keeps the two pools it was measured with.
  assert.equal(ramNeedGb(q4, machineHost(RTX_4070TI)), 27);
  assert.equal(ramNeedGb(q4), 27);
});

test("…and an UNMEASURED row is not summed with anything", () => {
  // Wan carries no `ram_gb`, so on a Mac it is judged on the card budget alone,
  // exactly as before — the pool rule only ever applies to a measured figure.
  const host = machineHost(M3_AIR);
  for (const x of FAMILIES.flatMap((f) => f.variants).filter((x) => x.ram_gb == null)) {
    assert.equal(ramNeedGb(x, host), 0, x.id);
  }
  const q3 = fam("wan22-14b").variants.find((x) => x.id === "wan14b-q3")!;
  assert.ok(fits(q3, ...budgets(M3_AIR), host), "9GB on a 9.6GB budget, no RAM figure to add");
});

test("a 16GB Mac is pointed at Klein 4B's Q5_K_M — not 9B's lossy Q3, not an fp8 it cannot run", () => {
  const [v, r] = budgets(M3_AIR);
  const host = machineHost(M3_AIR);
  const k4 = bestVariant(fam("flux2-klein-4b"), v, r, host)!;
  const k9 = bestVariant(fam("flux2-klein-9b"), v, r, host)!;
  assert.equal(k4.id, "klein4b-q5");
  assert.equal(k9.id, "klein9b-q3");
  // ON SIZE ALONE THE 9B WOULD WIN — 8GB against 7 — which is what plain
  // biggest-that-fits did: a rung its own note calls "visibly lossy — take the
  // 4B instead", under a non-commercial licence, over the 4B's near-lossless
  // Apache one. The rung's `yieldsTo` is what decides.
  assert.ok(k9.vram_gb > k4.vram_gb);
  assert.equal(k9.yieldsTo, "flux2-klein-4b");
  assert.equal(idOf(pickFor("image", M3_AIR)), "flux2-klein-4b/klein4b-q5");
  // Yielding is about the RECOMMENDATION. The 9B still fits and is still
  // offered in the engine window for whoever wants its prompt adherence.
  assert.ok(fits(k9, v, r, host));
  assert.equal(bestVariant(fam("flux2-klein-9b"), v, r, host)?.id, "klein9b-q3");
});

test("on a DISCRETE card nothing moved — at any budget", () => {
  // The rule before Apple silicon was told apart, rebuilt here from nothing
  // but the catalogue so this cannot pass by calling the code under test:
  // studio default when it fits, else the biggest best rung, first in
  // catalogue order on a tie. The M3 fix, the pool rule and the Klein yield
  // must not move a single discrete pick, at any budget or RAM.
  const oldFits = (x: ModelVariant, v: number, r: number) =>
    x.vram_gb <= v && (x.ram_gb ?? 0) <= r;
  const oldBest = (f: ModelFamily, v: number, r: number) =>
    f.variants.find((x) => x.preferred && oldFits(x, v, r))
      ?? [...f.variants].sort((a, b) => b.vram_gb - a.vram_gb).find((x) => oldFits(x, v, r))
      ?? null;
  const oldFor = (media: Media, v: number, r: number) => {
    let best: { family: ModelFamily; variant: ModelVariant } | null = null;
    for (const family of FAMILIES.filter((f) => f.media === media)) {
      const variant = oldBest(family, v, r);
      if (!variant || blockedFiles(family, variant, null).length) continue;
      if (family.studioDefaultFor) return { family, variant };
      if (!best || variant.vram_gb > best.variant.vram_gb) best = { family, variant };
    }
    return best;
  };
  const discrete: (FitHost | undefined)[] = [undefined, { unified: false, mps: false }];
  let n = 0;
  for (const media of ["image", "video", "audio"] as const) {
    for (let v = 0; v <= 100; v += 0.25) {
      for (const r of [Infinity, 8, 12, 16, 24, 28, 44, 60, 124]) {
        const want = idOf(oldFor(media, v, r));
        for (const host of discrete) {
          assert.equal(idOf(bestFor(media, v, null, r, host)), want, `${media} @ ${v}GB / ${r}GB RAM`);
          n++;
        }
      }
    }
  }
  assert.ok(n > 20_000, `only ${n} cases`);
  // …and the named machines, spelled out.
  assert.equal(idOf(pickFor("image", RTX_4090)), "krea2/krea2-fp8");
  assert.equal(idOf(pickFor("video", RTX_4090)), "minimax-h3/h3-int8");
  assert.equal(idOf(pickFor("image", RTX_4070TI)), "krea2/krea2-q3");
  assert.equal(idOf(pickFor("video", RTX_4070TI)), "minimax-h3/h3-q4");
});

test("the engine window asks every fit question with the host", () => {
  // THE FILTER, THE PILLS AND THE ROWS MUST AGREE. The wizard passes the host
  // (`engineCatalog.test.ts` parses that), and the engine window is the other
  // reader of the same functions — one call left out and a Mac's "Fits this
  // machine" list offers an fp8 rung its own row greys out. Parsed rather than
  // rendered, for the reason the wizard check above is.
  const src = fs.readFileSync(
    path.join(process.cwd(), "src/components/modals/EngineModal.tsx"), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /const host = machineHost\(hw\);/);
  const calls = [...src.matchAll(/\b(fits|bestVariant|familyBlocker|fitNote|familyState)\(([^()]*)\)/g)];
  assert.ok(calls.length >= 7, `the scanner found ${calls.length} calls`);
  for (const [, fn, args] of calls) {
    assert.match(args, /\bhost$/, `${fn}(${args}) in EngineModal does not pass the host`);
  }
  assert.match(src, /budgetGb=\{budgetGb\} ramGb=\{ramGb\} host=\{host\}/,
    "the variant rows never see the host");
});

test("an UNMEASURED ram_gb never refuses anything", () => {
  // "Nobody measured it" is not "it needs nothing", but it is certainly not a
  // reason to refuse — a family with no RAM figure must behave exactly as it
  // did before the axis existed.
  const noRam = FAMILIES.flatMap((f) => f.variants).filter((x) => x.ram_gb == null);
  assert.ok(noRam.length, "some rows are still unmeasured; that is the case under test");
  for (const x of noRam) assert.equal(fits(x, x.vram_gb, 0.001), true, x.id);
});

test("no GPU means nothing local, and a null profile never claims capability", () => {
  assert.equal(videoFor(HEADLESS), null);
  assert.equal(bestFor("image", machineBudgetGb(HEADLESS)), null);
  assert.equal(videoFor(null), null);
});

test("nothing offered ever exceeds the budgets it was derived from", () => {
  // The invariant that actually matters — on both axes, and on a Mac on the ONE
  // pool both axes come out of, with nothing its GPU cannot execute.
  const machines = {
    M3_AIR, RTX_4090, RTX_4070TI, HEADLESS,
    MAC_8: mac(8), MAC_32: mac(32), MAC_36: mac(36), MAC_48: mac(48), MAC_64: mac(64),
    MAC_128: mac(128),
  };
  for (const [name, hw] of Object.entries(machines)) {
    const [v, r] = budgets(hw);
    const host = machineHost(hw);
    for (const media of ["image", "video", "audio"] as const) {
      const pick = pickFor(media, hw);
      if (!pick) continue;
      assert.ok(pick.variant.vram_gb <= v,
        `${name}/${media}: offered ${pick.variant.label} (${pick.variant.vram_gb}GB) on a ${v.toFixed(1)}GB card`);
      assert.ok(ramNeedGb(pick.variant, host) <= r,
        `${name}/${media}: offered ${pick.variant.label} needing ${ramNeedGb(pick.variant, host)}GB against ${r.toFixed(0)}GB`);
      assert.equal(hostBlocker(pick.variant, host), null,
        `${name}/${media}: offered ${pick.variant.label}, which this GPU cannot run`);
    }
  }
});

test("machineRamGb leaves headroom, and treats unknown as unbounded", () => {
  assert.equal(machineRamGb(RTX_4090), 64 - 4);
  assert.equal(machineRamGb(M3_AIR), 16 - 4);
  // A machine that reported no memory must not be refused everything — the
  // probe failing is not the same as the machine being small.
  assert.equal(machineRamGb(null), Infinity);
  assert.equal(machineRamGb({ ...M3_AIR, ram_mb: 0 }), Infinity);
});

test("usableVramMb takes the biggest card, since nothing splits a checkpoint", () => {
  const twoCards: HardwareProfile = {
    ...base, ram_mb: 65_536,
    gpus: [
      { name: "RTX 3060", vendor: "nvidia", vram_mb: 12_288, unified: false },
      { name: "RTX 4090", vendor: "nvidia", vram_mb: 24_564, unified: false },
    ],
  };
  assert.equal(usableVramMb(twoCards), 24_564);
  assert.equal(usableVramMb(HEADLESS), 0);
  assert.equal(usableVramMb(null), 0);
});

/* ── the mock bridge's shape ─────────────────────────────────────────────── */

test("the mock's engine status carries every field the real one does", () => {
  // A HARNESS THAT READS A SHAPE PRODUCTION NEVER SEES proves nothing. Every
  // `/ui/*` screen is driven by this mock, so a field Rust added and the mock
  // did not is a state those screens can never reach — and the one that
  // matters most is the newest, since it is the one under review.
  //
  // One direction only: the mock may legitimately carry harness-only extras.
  const rs = fs.readFileSync(
    path.join(process.cwd(), "src-tauri/src/engine.rs"), "utf8").replace(/\r\n/g, "\n");
  const body = rs.split("pub struct EngineStatus {")[1].split("\n}")[0];
  const fields = [...body.matchAll(/^ {4}pub ([a-z_]+):/gm)].map((m) => m[1]);
  assert.ok(fields.length > 12, `the EngineStatus scanner found ${fields.length}`);

  const mock = fs.readFileSync(
    path.join(process.cwd(), "src/lib/desktop.mock.ts"), "utf8");
  const missing = fields.filter((f) => !new RegExp(`\\b${f}:`).test(mock));
  assert.deepEqual(missing, [], `the mock never answers: ${missing.join(", ")}`);

  // ...and the TS type too, or a screen cannot read what the mock returns.
  const ts = fs.readFileSync(
    path.join(process.cwd(), "src/lib/desktop.ts"), "utf8");
  const typed = ts.split("export interface EngineStatus {")[1].split("\n}")[0];
  const untyped = fields.filter((f) => !new RegExp(`\\b${f}\\??:`).test(typed));
  assert.deepEqual(untyped, [], `desktop.ts does not declare: ${untyped.join(", ")}`);
});

/* ── which transport can actually read a URL ────────────────────────────── */

test("a local project's media goes through the WEBVIEW — Rust speaks http/https only", () => {
  // macOS and Linux: what convertFileSrc builds.
  assert.equal(needsWebviewFetch("asset://localhost/%2FUsers%2Fme%2Fmedia%2Fx.mp4"), true);
  // Windows: Tauri's asset protocol, which IS http and still not Rust's to fetch.
  assert.equal(needsWebviewFetch("http://asset.localhost/C%3A%2Fmedia%2Fx.mp4"), true);
  assert.equal(needsWebviewFetch("https://asset.localhost/x.png"), true);
  // Same-origin by construction.
  assert.equal(needsWebviewFetch("blob:tauri://localhost/8f2c-11ee"), true);
  assert.equal(needsWebviewFetch("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(needsWebviewFetch("file:///Users/me/x.png"), true);
});

test("the engine, the CDN and every remote host still go through RUST", () => {
  // ComfyUI sends no Access-Control-Allow-Origin — Rust is the only way in.
  assert.equal(needsWebviewFetch("http://127.0.0.1:8188/upload/image"), false);
  assert.equal(needsWebviewFetch("http://localhost:8188/view?filename=x.png"), false);
  // B2 will not approve `tauri://localhost` as an origin at all.
  assert.equal(needsWebviewFetch("https://media.example.com/library/x.mp4"), false);
  assert.equal(needsWebviewFetch("https://civitai.com/api/v1/models"), false);
});

test("our own loopback media server goes through the WEBVIEW too", () => {
  // It LOOKS like an ordinary remote http URL and is neither remote nor
  // Rust's to fetch: loopback is not on the capability allow-list, and
  // widening it to all of 127.0.0.1 would hand page content the user's own
  // ComfyUI. The server sends `Access-Control-Allow-Origin: *`, so the
  // webview reads it directly.
  const origin = "http://127.0.0.1:53411/9f2c-token";
  try {
    setLocalMediaOrigin(origin);
    assert.equal(needsWebviewFetch(`${origin}/proj-1/blocks/EP03/take.mp4`), true);
    assert.equal(isLocalMediaUrl(`${origin}/proj-1/x.png`), true);
    // A DIFFERENT loopback port is somebody else's server — the engine's, most
    // likely — and still Rust's to fetch.
    assert.equal(needsWebviewFetch("http://127.0.0.1:8188/upload/image"), false);
    assert.equal(isLocalMediaUrl("http://127.0.0.1:8188/upload/image"), false);
    // Right port, wrong token: not ours, and it would 404 anyway.
    assert.equal(isLocalMediaUrl("http://127.0.0.1:53411/other/proj-1/x.png"), false);
  } finally {
    setLocalMediaOrigin(null);
  }
});

test("with no media server, nothing is mistaken for one", () => {
  // The web build, and every moment before `bootLocalPlane` has asked.
  setLocalMediaOrigin(null);
  assert.equal(isLocalMediaUrl("http://127.0.0.1:53411/t/p/x.png"), false);
  assert.equal(needsWebviewFetch("http://127.0.0.1:53411/t/p/x.png"), false);
});

test("a host that merely STARTS like the asset protocol is not it", () => {
  // Matched on the hostname, not the prefix: this is somebody's real server.
  assert.equal(needsWebviewFetch("https://asset.localhost.example.com/x.png"), false);
  assert.equal(needsWebviewFetch("https://notasset.localhost/x.png"), false);
});

test("an unparseable or relative URL is the webview's problem, not a crash", () => {
  assert.equal(needsWebviewFetch("/api/upload"), false);
  assert.equal(needsWebviewFetch(""), false);
  assert.equal(needsWebviewFetch("::::"), false);
});
