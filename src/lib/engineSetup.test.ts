import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DISK_HEADROOM_MB, diskVerdict, downloadFreeMb, explainFailure, familyState, filterCounts, isCanceled,
  passesFilter, runsOnAppleSilicon, rungRunsOnAppleSilicon,
} from "./engineSetup.ts";
import type { EngineFile, ModelFamily } from "./engineCatalog.ts";

const file = (filename: string, size_mb: number): EngineFile =>
  ({ filename, size_mb, url: "https://x/" + filename, dir: "checkpoints" } as EngineFile);

const fam = (vram: number[]): ModelFamily => ({
  id: "f", name: "F", license: "MIT", blurb: "", shared: [file("enc", 1000)],
  variants: vram.map((g, i) => ({
    id: `v${i}`, label: `v${i}`, vram_gb: g, quality: "", precision: "fp16",
    files: [file(`w${i}`, 4000)],
  })),
} as unknown as ModelFamily);

test("installed wins over everything, including hardware that cannot run it", () => {
  const f = fam([48]);
  assert.equal(familyState(f, new Set(["enc", "w0"]), 8, 16, true), "installed");
});

test("the shared file alone is not an install", () => {
  assert.equal(familyState(fam([4]), new Set(["enc"]), 8, 16, true), "available");
});

test("nothing fits is incompatible — but only once the hardware is known", () => {
  assert.equal(familyState(fam([24, 48]), new Set(), 8, 16, true), "incompatible");
  // budget 0 is what an unread probe looks like; it must not file everything as won't-run
  assert.equal(familyState(fam([24, 48]), new Set(), 0, Infinity, false), "checking");
});

test("on Apple silicon a family whose only fitting rung is fp8 or int8 is incompatible", () => {
  // The filter sorts families by `familyState`, the rows by `fits` — so both
  // have to be handed the host, or "Fits this machine" lists a family whose
  // every visible row is greyed out as a rung this GPU cannot run.
  const withPrecision = (precision: string) => ({
    ...fam([8]),
    variants: fam([8]).variants.map((v) => ({ ...v, precision })),
  }) as unknown as ModelFamily;
  const mac = { unified: true, mps: true };
  for (const p of ["fp8", "int8"]) {
    assert.equal(familyState(withPrecision(p), new Set(), 9.6, 12, true, mac), "incompatible", p);
    assert.equal(familyState(withPrecision(p), new Set(), 9.6, 12, true), "available", `${p} on a card`);
  }
  assert.equal(familyState(withPrecision("gguf"), new Set(), 9.6, 12, true, mac), "available");
  // Installed still wins: what is on disk is the user's own state.
  assert.equal(familyState(withPrecision("fp8"), new Set(["enc", "w0"]), 9.6, 12, true, mac), "installed");
});

test("the default filter shows what you have and what you could get", () => {
  assert.equal(passesFilter("installed", "fits"), true);
  assert.equal(passesFilter("available", "fits"), true);
  assert.equal(passesFilter("checking", "fits"), true);
  assert.equal(passesFilter("incompatible", "fits"), false);
  assert.equal(passesFilter("incompatible", "incompatible"), true);
  assert.deepEqual(
    filterCounts(["installed", "available", "incompatible", "incompatible"]),
    { fits: 2, apple: 0, installed: 1, incompatible: 2, all: 4 });
});

test("Apple silicon keeps a family that has a runnable rung and drops the rest", () => {
  const withPrecision = (precisions: string[]) => ({
    ...fam(precisions.map(() => 8)),
    variants: precisions.map((precision, i) => ({
      ...fam([8]).variants[0], id: `v${i}`, precision,
    })),
  }) as unknown as ModelFamily;
  assert.equal(runsOnAppleSilicon(withPrecision(["int8"])), false);
  assert.equal(runsOnAppleSilicon(withPrecision(["fp8", "int8"])), false);
  assert.equal(runsOnAppleSilicon(withPrecision(["int8", "gguf"])), true);
  assert.equal(runsOnAppleSilicon(withPrecision(["bf16"])), true);
  assert.equal(rungRunsOnAppleSilicon({ precision: "int8" }), false);
  assert.equal(rungRunsOnAppleSilicon({ precision: "gguf" }), true);
  const families = [withPrecision(["int8"]), withPrecision(["gguf"]), withPrecision(["fp16"])];
  assert.equal(filterCounts(families.map(() => "available"), families).apple, 2);
});

test("disk: what is on disk and what a .part holds are not charged again", () => {
  const files = [file("a", 4000), file("b", 2000)];
  const v = diskVerdict(files, new Set(["b"]), { a: 1000 }, 100_000);
  assert.equal(v.needMb, 3000);
  assert.equal(v.ok, true);
  assert.equal(v.afterMb, 97_000);
});

test("disk: a download that would leave less than the headroom is refused, with the gap", () => {
  const v = diskVerdict([file("a", 10_000)], new Set(), {}, 10_000 + DISK_HEADROOM_MB - 1);
  assert.equal(v.ok, false);
  assert.match(v.why!, /free up/);
});

test("disk: unknown free space is not a refusal", () => {
  assert.equal(diskVerdict([file("a", 10_000)], new Set(), {}, null).ok, true);
  assert.equal(diskVerdict([file("a", 10_000)], new Set(), {}, 0).ok, true);
});

test("free space is measured where the download lands", () => {
  const hw = { free_disk_mb: 50_000 };
  // measured on the models volume: that wins, linked or not
  assert.equal(downloadFreeMb({ models_free_mb: 2_000_000, models_linked: true }, hw), 2_000_000);
  // our own engine lives under the app data dir, which is what hw measures
  assert.equal(downloadFreeMb({ models_linked: false }, hw), 50_000);
  assert.equal(downloadFreeMb({ models_free_mb: null, models_linked: false }, hw), 50_000);
  // a LINKED ComfyUI with no measurement is unknown — never the app drive's number
  assert.equal(downloadFreeMb({ models_linked: true }, hw), null);
  assert.equal(downloadFreeMb({ models_free_mb: null, models_linked: true }, hw), null);
  assert.equal(downloadFreeMb(null, null), null);
  // and unknown does not refuse
  assert.equal(diskVerdict([file("a", 900_000)], new Set(), {},
    downloadFreeMb({ models_linked: true }, hw)).ok, true);
});

test("a stop is recognised as a stop, prefixed by the model key or not", () => {
  const rust = "canceled — the part already fetched is kept; Resume picks it up";
  assert.equal(isCanceled(rust), true);
  assert.equal(isCanceled(`wan22-5b/q6: ${rust}`), true);
  assert.equal(isCanceled("the server answered 403 Forbidden"), false);
});

test("failures are sorted into what Retry can fix and what it cannot", () => {
  assert.equal(explainFailure("the server sent an HTML page instead of a file").retry, false);
  assert.equal(explainFailure("the server answered 404 Not Found").retry, false);
  assert.equal(explainFailure("the server answered 403 Forbidden (hugging face token was sent)").headline,
               "Hugging Face refused the download");
  assert.equal(explainFailure("the server answered 403 Forbidden (hugging face token was sent)").retry, true);
  assert.equal(explainFailure("the download ended early — 10 of 20 bytes").retry, true);
  assert.equal(explainFailure("request failed: error sending request").retry, true);
  assert.equal(explainFailure("No space left on device (os error 28)").headline,
               "The disk filled up");
  assert.equal(explainFailure("something nobody anticipated").retry, true);
});
