// `/ui/lorastack` — the LoRA stack editor against fixture rows, for the claims
// only a picture can check: the author's range band sits under the slider
// where its numbers are, a strength outside it turns amber, the tail sliders
// appear only when the render will split, and the trigger note says who adds
// the word. Queues nothing.
import React, { useState } from "react";
import { LoraStack, type LoraDef } from "./ImageModelPicker";
import type { LoraPick } from "../../lib/projectSettings";
import type { ModelCatalogRow } from "../../lib/db/types";

const row = (id: string, styleLoras: LoraDef[], extra: Record<string, unknown> = {}): ModelCatalogRow => ({
  id, family: "demo", display_name: id, kind: "video", provider: "local",
  modes: ["t2v"], sizes: null, max_seconds: 15, fps: 24, frame_base: 17, frame_rem: 5,
  dim_step: 32, pricing: {}, capabilities: { styleLoras, maxLoras: 4, ...extra },
  enabled: true, sort: 1,
});

const STUDIO = row("minimax-h3", [
  { key: "combat", label: "Combat Base V2", hint: "motion adapter" },
  { key: "camera", label: "Camera motion", hint: "needs its token", trigger: "camera motion" },
], { splitPass: true });

const HUB = row("local:minimax-h3/h3-int8", [
  { key: "hubstyle.safetensors", label: "Hub style", trigger: "hubstyle",
    range: { min: 0.4, max: 0.8 }, triggerPlaced: false },
]);

export default function LoraStackDemo() {
  const [a, setA] = useState<LoraPick[]>([
    { key: "combat", strength: 1.0, stage2: 0.3 }, { key: "camera", strength: 0.8 },
  ]);
  const [b, setB] = useState<LoraPick[]>([{ key: "hubstyle.safetensors", strength: 1.2 }]);
  return (
    <div style={{ position: "fixed", inset: 0, display: "grid", placeItems: "center",
                  background: "#07090d", color: "var(--body-dim)", fontFamily: "var(--font-ui)" }}>
      <div className="ws-card" style={{ width: 360, display: "flex", flexDirection: "column", gap: 14 }}>
        <div data-demo="studio">
          <div className="ws-mlabel">studio render · split pass on</div>
          <LoraStack model={STUDIO} value={a} onChange={setA} tail />
        </div>
        <div data-demo="hub">
          <div className="ws-mlabel">this machine · a hub LoRA</div>
          <LoraStack model={HUB} value={b} onChange={setB} />
        </div>
      </div>
    </div>
  );
}
