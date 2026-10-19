import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PER_PASS, reconcileLocalLoras, type ReconcileDeps } from "./loraReconcile.ts";
import type { LocalLora, LocalLoraMap } from "./localLoras.ts";
import type { EngineStatus } from "./desktop.ts";

const status = (files: string[]) => ({ files, file_mb: {}, nodes: [] } as unknown as EngineStatus);

function harness(reg: LocalLoraMap, over: Partial<ReconcileDeps> = {}) {
  const calls: string[] = [];
  const deps: ReconcileDeps = {
    header: async (f) => {
      calls.push(`header ${f}`);
      return { size: 10, metadata: {}, tensors: [
        { name: "diffusion_model.blocks.0.adaln_proj.linear.lora_A.weight", dtype: "BF16", shape: [4, 8] },
        { name: "diffusion_model.blocks.0.adaln_proj.linear.lora_B.weight", dtype: "BF16", shape: [96768, 4] },
      ] };
    },
    extract: async (f) => {
      calls.push(`extract ${f}`);
      return { extracted: ["a.safetensors", "b.safetensors"], existing: [], skipped: [["README.md", "not a model"]] };
    },
    registry: () => reg,
    register: (l) => { reg[l.filename] = l; },
    update: (f, p) => { reg[f] = { ...reg[f], ...p } as LocalLora; },
    forget: (f) => { delete reg[f]; },
    ...over,
  };
  return { deps, calls };
}

const lora = (filename: string, extra: Partial<LocalLora> = {}): LocalLora =>
  ({ filename, family: "minimax-h3", name: "Galaxy", trigger: "gx", ...extra });

test("a file that has landed is probed once, and a probed one is left alone", async () => {
  const reg: LocalLoraMap = { "g.safetensors": lora("g.safetensors") };
  const { deps, calls } = harness(reg);
  const r = await reconcileLocalLoras(status(["g.safetensors"]), deps);
  assert.deepEqual(r.probed, ["g.safetensors"]);
  assert.equal(reg["g.safetensors"].probe?.adaln?.layout, "table");
  await reconcileLocalLoras(status(["g.safetensors"]), deps);
  assert.deepEqual(calls, ["header g.safetensors"]);
});

test("nothing is read before the file is on disk", async () => {
  const reg: LocalLoraMap = { "g.safetensors": lora("g.safetensors") };
  const { deps, calls } = harness(reg);
  await reconcileLocalLoras(status([]), deps);
  assert.deepEqual(calls, []);
});

test("a pack is unpacked into adapters that inherit the download's metadata", async () => {
  const reg: LocalLoraMap = { "p.zip": lora("p.zip", { range: { min: 0.6, max: 0.9 }, words: ["gx", "gy"] }) };
  const { deps } = harness(reg);
  const r = await reconcileLocalLoras(status(["p.zip"]), deps);
  assert.deepEqual(r.unpacked, ["p.zip"]);
  assert.equal(reg["p.zip"], undefined);
  assert.equal(reg["a.safetensors"].name, "Galaxy · a");
  assert.deepEqual(reg["b.safetensors"].range, { min: 0.6, max: 0.9 });
  assert.equal(reg["b.safetensors"].family, "minimax-h3");
});

test("a failure is recorded on the entry and not retried every poll", async () => {
  const reg: LocalLoraMap = { "p.zip": lora("p.zip") };
  let n = 0;
  const { deps } = harness(reg, { extract: async () => { n++; throw new Error("refused: '../x' climbs out"); } });
  await reconcileLocalLoras(status(["p.zip"]), deps);
  await reconcileLocalLoras(status(["p.zip"]), deps);
  assert.equal(n, 1);
  assert.match(reg["p.zip"].problem ?? "", /could not unpack.*climbs out/);
});

test("work is capped per pass", async () => {
  const reg: LocalLoraMap = {};
  const files: string[] = [];
  for (let i = 0; i < MAX_PER_PASS + 3; i++) {
    reg[`l${i}.safetensors`] = lora(`l${i}.safetensors`);
    files.push(`l${i}.safetensors`);
  }
  const { deps, calls } = harness(reg);
  await reconcileLocalLoras(status(files), deps);
  assert.equal(calls.length, MAX_PER_PASS);
  await reconcileLocalLoras(status(files), deps);
  assert.equal(calls.length, MAX_PER_PASS + 3);
});
