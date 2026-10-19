// What the composer's hint line says about memory, on four machines at once —
// for `/ui/preflight`. The verdicts are arithmetic (unit-tested); what only a
// picture can check is that a refusal reads as a refusal, keeps its "try
// anyway", and that a render which merely streams weights says nothing.
import { useState } from "react";
import type { HardwareProfile } from "../../lib/desktop";
import { preflightLocal, refuses } from "../../lib/renderPreflight";

const mk = (name: string, vramGb: number, unified: boolean, ramGb: number): HardwareProfile => ({
  os: unified ? "macos" : "windows", arch: unified ? "aarch64" : "x86_64", cpu: name, cores: 8,
  ram_mb: ramGb * 1024, free_disk_mb: 1e6, comfy_paths: [],
  gpus: [{ name, vendor: unified ? "apple" : "nvidia", vram_mb: vramGb * 1024, unified }],
});
const MACHINES: HardwareProfile[] = [
  mk("M3 Air 16GB", 16, true, 16), mk("M3 Max 64GB", 64, true, 64),
  mk("RTX 4090", 24, false, 64), mk("RTX 4070 Ti", 12, false, 64),
];
const SHAPES = [
  { width: 864, height: 480, frames: 124, images: 1 },
  { width: 1280, height: 704, frames: 243, images: 1 },
];

function Line({ hw, shape }: { hw: HardwareProfile; shape: (typeof SHAPES)[number] }) {
  const [override, setOverride] = useState(false);
  const pf = preflightLocal("local:minimax-h3/h3-int8", shape, hw);
  const warn = !!pf && (pf.check.verdict === "tight" || pf.check.verdict === "over");
  const blocked = refuses(pf) && !override;
  return (
    <div data-machine={hw.gpus[0].name} data-verdict={pf?.check.verdict ?? "none"}
         style={{ display: "grid", gridTemplateColumns: "170px 1fr", gap: 10, alignItems: "baseline" }}>
      <span className="mono" style={{ fontSize: 10.5, color: "#7c8599" }}>
        {hw.gpus[0].name} · {shape.width}×{shape.height}·{shape.frames}f
      </span>
      <div className={"gd-hint" + (warn ? " warn" : "")} style={{ textAlign: "left" }}>
        {warn && pf?.note ? (
          <>
            {pf.note}
            {blocked && (
              <button type="button" className="gd-hint-act" onClick={() => setOverride(true)}>
                try anyway
              </button>
            )}
          </>
        ) : `${shape.width}×${shape.height} · ${shape.frames}f @24fps · ⌘↵ to queue`}
      </div>
    </div>
  );
}

export default function PreflightDemo() {
  return (
    <div className="ws-card" style={{ display: "flex", flexDirection: "column", gap: 10, padding: 18, margin: 20 }}>
      {MACHINES.flatMap((hw) => SHAPES.map((s) => (
        <Line key={`${hw.gpus[0].name}-${s.frames}`} hw={hw} shape={s} />
      )))}
    </div>
  );
}
