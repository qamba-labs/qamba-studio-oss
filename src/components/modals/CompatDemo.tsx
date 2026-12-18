// The compatibility check, run against the MOCKED machine — a harness screen,
// dev-only, reached at /ui/compat?desktop=…
//
// It exists because the check's answer depends on hardware this Mac does not
// have. "Does a 4090 get a green tick where a 16GB M3 gets a refusal" cannot
// be reviewed by looking at the M3, and the unit tests prove the arithmetic
// without proving that `compatEnv()` reads the machine correctly or that the
// panel renders three verdicts distinguishably. Switching `?desktop=` re-runs
// the real code path against a different machine.
//
// The graphs below are real shapes, not fixtures invented to pass: a Wan 2.2
// i2v graph (two 14GB halves and a text encoder), the SD 1.5 graph this
// engine actually rendered, and one that names a node pack from a repo the
// installer does not clone.
import React, { useEffect, useState } from "react";
import ModalShell from "./ModalShell";
import CompatPanel from "./CompatPanel";
import { ImportReportView, type Report } from "./CivitaiImportModal";
import { analyseGraph, compatEnv, type CompatEnv, type CompatReport } from "../../lib/compat";
import { getObjectInfo } from "../../lib/comfyLocal";
import { detectSlots, type ApiGraph } from "../../lib/workflowAdapter";

const WAN22: ApiGraph = {
  "1": { class_type: "UNETLoader",
         inputs: { unet_name: "wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors" } },
  "2": { class_type: "UNETLoader",
         inputs: { unet_name: "wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors" } },
  "3": { class_type: "CLIPLoader",
         inputs: { clip_name: "umt5_xxl_fp8_e4m3fn_scaled.safetensors", type: "wan" } },
  "4": { class_type: "VAELoader", inputs: { vae_name: "wan_2.1_vae.safetensors" } },
  "5": { class_type: "EmptyHunyuanLatentVideo",
         inputs: { width: 1280, height: 720, length: 121, batch_size: 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "a cat", clip: ["3", 0] } },
  "7": { class_type: "KSampler", inputs: { seed: 0, steps: 20, model: ["1", 0] } },
  "8": { class_type: "SaveImage", inputs: { images: ["7", 0] } },
};

const SD15: ApiGraph = {
  "1": { class_type: "CheckpointLoaderSimple",
         inputs: { ckpt_name: "v1-5-pruned-emaonly.safetensors" } },
  "2": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "3": { class_type: "CLIPTextEncode", inputs: { text: "a cat", clip: ["1", 1] } },
  "4": { class_type: "KSampler", inputs: { seed: 1, steps: 20, model: ["1", 0] } },
  "5": { class_type: "SaveImage", inputs: { images: ["4", 0] } },
};

const EXOTIC: ApiGraph = {
  "1": { class_type: "CheckpointLoaderSimple",
         inputs: { ckpt_name: "v1-5-pruned-emaonly.safetensors" } },
  "2": { class_type: "SeedVR2", inputs: { model: "seedvr2_ema_3b_fp8_e4m3fn.safetensors" } },
  "3": { class_type: "RIFE VFI", inputs: { multiplier: 2 } },
  "4": { class_type: "SomeoneElsesMysteryNode", inputs: {} },
  "5": { class_type: "SaveImage", inputs: { images: ["2", 0] } },
};

const CASES: [string, ApiGraph][] = [
  ["Wan 2.2 picture to video, 14B: two halves plus an encoder", WAN22],
  ["SD 1.5: what this engine actually rendered", SD15],
  ["A graph naming packs the installer does not add", EXOTIC],
];

/** The import report over a Civitai-shaped fixture (`?report=1`): the slots it
 *  tagged, the packs and files it is missing, and the repair engine's own
 *  proposals. Nothing here writes — Apply is the one control that would, and a
 *  review screen must not be pressed into spending a database write. */
const REPORT_GRAPH: ApiGraph = {
  "2": { class_type: "LoadImage", inputs: { image: "start.png" } },
  "4": { class_type: "EmptySD3LatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
  "5": { class_type: "UNETLoader", inputs: { unet_name: "krea2_turbo_fp8.safetensors" } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "a glasshouse at dawn", clip: ["5", 0] } },
  "9": { class_type: "Krea2EditRebalance", inputs: { conditioning: ["6", 0], image1: ["2", 0] } },
  "11": { class_type: "KSampler", inputs: { seed: 7, steps: 8, model: ["5", 0], positive: ["9", 0] } },
  "18": { class_type: "SaveImage", inputs: { images: ["11", 0], filename_prefix: "krea2" } },
};

function ReportDemo({ env }: { env: CompatEnv | null }) {
  if (!env) return <div className="qh qh-dlg"><div className="qh-demo"><div className="qh-empty">Reading the machine…</div></div></div>;
  const slots = detectSlots(REPORT_GRAPH);
  const r: Report = {
    name: "Krea2 multi-reference", slots, issues: [], warnings: [], unmapped: [],
    nodeCount: Object.keys(REPORT_GRAPH).length, api: REPORT_GRAPH,
    saved: {
      id: "00000000-0000-4000-8000-000000000001", owner_id: null, project_id: null,
      name: "Krea2 multi-reference", base_model: "krea2", source: "civitai", source_url: null,
      civitai_model_id: null, civitai_version_id: null, ui_graph: null, api_graph: REPORT_GRAPH,
      slots, requirements: { classes: [], files: [] }, status: "draft", last_error: null,
      last_tested_at: null, created_at: "", updated_at: "",
    } as never,
    checkedAgainst: env.classes ? `this computer's engine (${env.classes.size} node classes)` : null,
    compat: analyseGraph(REPORT_GRAPH, env, slots),
    origin: "Imported from Civitai",
    thumb: null,
  };
  return <ImportReportView r={r} onBack={() => {}} onCloseAll={() => {}} />;
}

export default function CompatDemo() {
  const [env, setEnv] = useState<CompatEnv | null>(null);
  const asReport = new URLSearchParams(location.search).has("report");

  useEffect(() => {
    // Ask the engine for its node list when one answers. Without it the node
    // half of every verdict is "not checked" — which is the honest state for a
    // stopped engine and worth being able to see too: run this screen with
    // `&engine=installed` instead of `&engine=running`.
    void getObjectInfo().catch(() => null).then((oi) => compatEnv(oi)).then(setEnv);
  }, []);

  const gpu = env?.hardware?.gpus?.[0];
  const reports: [string, CompatReport][] = env
    ? CASES.map(([label, g]) => [label, analyseGraph(g, env, detectSlots(g))])
    : [];

  if (asReport) {
    return (
      <ModalShell icon={null} title="Import report" width={1180}
                  onClose={() => { /* harness: nothing to close to */ }}>
        <ReportDemo env={env} />
      </ModalShell>
    );
  }

  return (
    <ModalShell icon={null} title="Will this run here?" width={760}
                onClose={() => { /* harness: nothing to close to */ }}>
      <div className="qh qh-dlg">
        <header className="qh-head">
          <div className="qh-head-titles">
            <h2 className="qh-head-title">Will this run here?</h2>
            <span className="qh-head-sub">
              {gpu ? `${gpu.name}, ${(gpu.vram_mb / 1024).toFixed(0)} GB${gpu.unified ? " shared memory" : ""}`
                   : "No graphics card found"}
            </span>
          </div>
        </header>
        <div className="qh-demo">
          {!env && <div className="qh-empty">Reading the machine…</div>}
          {reports.map(([label, r]) => (
            <React.Fragment key={label}>
              <div className="lbl">{label}</div>
              <CompatPanel r={r} boxed />
            </React.Fragment>
          ))}
        </div>
      </div>
    </ModalShell>
  );
}
