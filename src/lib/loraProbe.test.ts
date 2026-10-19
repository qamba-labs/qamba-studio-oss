import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  adalnWidth, describeProbe, familyVerdict, probeHeader, rungVerdict, sanitiseProbe,
  type HeaderTensor, type LoraHeaderInfo,
} from "./loraProbe.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./__fixtures__/lora_headers.json", import.meta.url), "utf8")) as {
  cases: { name: string; tensors: Record<string, number[]>; adaln_width: number | null; adaln_modules: number }[];
};

const tensorsOf = (t: Record<string, number[]>): HeaderTensor[] =>
  Object.entries(t).map(([name, shape]) => ({ name, dtype: "BF16", shape }));
const header = (t: Record<string, number[]>, metadata: Record<string, unknown> = {}): LoraHeaderInfo =>
  ({ size: 1234, tensors: tensorsOf(t), metadata });

test("the AdaLN width agrees with the converter's, case for case (shared fixture)", () => {
  for (const c of FIXTURE.cases) {
    assert.equal(adalnWidth(tensorsOf(c.tensors)), c.adaln_width, c.name);
    const p = probeHeader(header(c.tensors));
    assert.equal(p.adaln?.modules ?? 0, c.adaln_modules, c.name);
  }
});

test("the table-trained H3 adapters read as the pruned layout, partial on the full rung", () => {
  const p = probeHeader(header(FIXTURE.cases[0].tensors));
  assert.deepEqual(p.adaln, { width: 8, layout: "table", modules: 2 });
  assert.deepEqual(p.naming, ["diffusers"]);
  assert.deepEqual(p.ranks, [128]);
  assert.deepEqual(p.blocks, { count: 2, max: 49 });
  assert.equal(rungVerdict(p, "table", false).level, "ok");
  assert.equal(rungVerdict(p, "full", false).level, "partial");
  const conv = rungVerdict(p, "full", true);
  assert.equal(conv.level, "warn");
  assert.match(conv.why ?? "", /converted once/);
  assert.equal(rungVerdict(p, undefined, false).level, "ok");       // a non-H3 rung
});

test("the mirror case: a full-layout hub adapter on the desktop's pruned rung", () => {
  const p = probeHeader(header(FIXTURE.cases[1].tensors));
  assert.equal(p.adaln?.layout, "full");
  assert.deepEqual(p.naming, ["kohya"]);
  assert.equal(rungVerdict(p, "table", false).level, "partial");
  assert.equal(rungVerdict(p, "full", false).level, "ok");
});

test("an adapter with no AdaLN part fits every rung", () => {
  const p = probeHeader(header(FIXTURE.cases[2].tensors));
  assert.equal(p.adaln, null);
  for (const layout of ["table", "full"] as const) assert.equal(rungVerdict(p, layout, false).level, "ok");
});

test("a LoKr reads as LoKr, and is not refused (ComfyUI applies it whole)", () => {
  const p = probeHeader(header({
    "diffusion_model.blocks.0.attn.qkv_proj.lokr_w1": [8, 8],
    "diffusion_model.blocks.0.attn.qkv_proj.lokr_w2": [2688, 672],
    "diffusion_model.blocks.0.attn.qkv_proj.alpha": [],
  }));
  assert.deepEqual(p.naming, ["lokr"]);
  assert.equal(familyVerdict(p, "minimax-h3").level, "ok");
});

test("a PDD head bank is refused by name, not by guessing a width", () => {
  const p = probeHeader(header({
    "diffusion_model.blocks.0.attn.qkv_proj.lora_A.weight": [64, 5376],
    "diffusion_model.blocks.0.attn.qkv_proj.lora_B.weight": [21504, 64],
    "diffusion_model.proj_out.weight": [32, 5376, 64],
  }));
  assert.deepEqual(p.markers, ["pdd-heads"]);
  const v = familyVerdict(p, "minimax-h3");
  assert.equal(v.level, "refuse");
  assert.match(v.why ?? "", /PDD/);
});

test("an Anima v1 adapter is refused on the 40-block model; a 2.9B one is not", () => {
  const v1: Record<string, number[]> = {};
  for (let i = 0; i < 28; i++) {
    v1[`diffusion_model.blocks.${i}.self_attn.q_proj.lora_A.weight`] = [16, 2048];
    v1[`diffusion_model.blocks.${i}.self_attn.q_proj.lora_B.weight`] = [2048, 16];
  }
  const v = familyVerdict(probeHeader(header(v1)), "anima");
  assert.equal(v.level, "refuse");
  assert.match(v.why ?? "", /wrong layers/);
  // the same file is not judged against a family whose depth nobody measured
  assert.equal(familyVerdict(probeHeader(header(v1)), "sdxl").level, "ok");
  const deep = { ...v1 };
  for (let i = 28; i < 40; i++) {
    deep[`diffusion_model.blocks.${i}.self_attn.q_proj.lora_A.weight`] = [16, 2048];
    deep[`diffusion_model.blocks.${i}.self_attn.q_proj.lora_B.weight`] = [2048, 16];
  }
  assert.equal(familyVerdict(probeHeader(header(deep)), "anima").level, "ok");
});

test("an H3 adapter addressing blocks past the fiftieth is partial", () => {
  const p = probeHeader(header({
    "diffusion_model.blocks.55.mlp.fc1.lora_A.weight": [16, 5376],
    "diffusion_model.blocks.55.mlp.fc1.lora_B.weight": [28672, 16],
  }));
  assert.equal(familyVerdict(p, "minimax-h3").level, "partial");
});

test("a file with no LoRA tensors is refused; DoRA on H3 only warns", () => {
  const ckpt = probeHeader(header({ "model.diffusion_model.input_blocks.0.0.weight": [320, 4, 3, 3] }));
  assert.equal(familyVerdict(ckpt, "sd15").level, "refuse");
  const dora = probeHeader(header({
    "diffusion_model.blocks.0.attn.qkv_proj.lora_A.weight": [8, 5376],
    "diffusion_model.blocks.0.attn.qkv_proj.lora_B.weight": [21504, 8],
    "diffusion_model.blocks.0.attn.qkv_proj.dora_scale": [21504, 1],
  }));
  assert.equal(familyVerdict(dora, "minimax-h3").level, "warn");
});

test("the metadata's base model is kept verbatim, and the probe round-trips through storage", () => {
  const p = probeHeader(header(FIXTURE.cases[0].tensors, { ss_base_model_version: "minimax_h3_fl2va" }));
  assert.equal(p.base, "minimax_h3_fl2va");
  assert.deepEqual(sanitiseProbe(JSON.parse(JSON.stringify(p))), p);
  assert.equal(sanitiseProbe({ v: 99 }), undefined);
  assert.equal(sanitiseProbe("junk"), undefined);
  assert.match(describeProbe(p), /diffusers · rank 128 · AdaLN pruned\/table · 2 blocks/);
});
