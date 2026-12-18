// `/ui/lorastack` — the LoRA stack editor against fixture rows, for the claims
// only a picture can check: the author's range band sits under the slider
// where its numbers are, a strength outside it turns amber, the tail sliders
// appear only when the render will split, and the trigger note says who adds
// the word. Queues nothing.
import React, { useState } from "react";
import { ChevronDown, Film, Image as ImageIcon, Mic } from "lucide-react";
import { LoraStack, type LoraDef } from "./ImageModelPicker";
import TieredModelMenu, { ModelTile, type Quality } from "./TieredModelMenu";
import Dropdown from "./Dropdown";
import "../../styles/qs-tools.css";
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

// `?pickers` — the Pickers board: three model menus laid out open, side by
// side, over fixture rows that cover every row state the board draws (chosen,
// installed, a download offer, a missing key, a studio-cloud row). Rendered
// statically so all three can be compared with the board in one picture; the
// real menus are the same component inside a Dropdown.
const P = (o: Partial<ModelCatalogRow> & { id: string; display_name: string }): ModelCatalogRow => ({
  family: o.id, kind: "image", provider: "local", modes: ["t2i"], sizes: null, max_seconds: null,
  fps: null, frame_base: null, frame_rem: null, dim_step: 16, pricing: {}, capabilities: {},
  enabled: true, sort: 1, ...o,
});
const offer = (gb: number) => ({ desktop: "offer", desktopFix: "models",
  desktopWhy: `get it in the engine window · from ${gb}GB` });
const VOICES: ModelCatalogRow[] = [
  P({ id: "local:breeze/v2", family: "breeze", display_name: "Breeze", kind: "audio", modes: ["tts"] }),
  P({ id: "local:qwen3-tts/1.7b", family: "qwen-tts", display_name: "Qwen3-TTS", kind: "audio",
      modes: ["tts"], enabled: false, capabilities: offer(9) }),
  P({ id: "elevenlabs-v4", family: "elevenlabs", display_name: "ElevenLabs v4", kind: "audio",
      provider: "elevenlabs", modes: ["tts"], capabilities: { byok: true } }),
  P({ id: "fish-s2", family: "fish", display_name: "Fish Audio", kind: "audio", provider: "fish",
      modes: ["tts"], capabilities: { byok: true, needsKey: "fish" } }),
  P({ id: "breeze-cloud", family: "breeze", display_name: "Breeze", kind: "audio", modes: ["tts"] }),
  P({ id: "fish-drama-3", family: "fish", display_name: "Fish Drama 3", kind: "audio", modes: ["tts"] }),
];
const IMAGES: ModelCatalogRow[] = [
  P({ id: "local:flux2-klein/q4", family: "flux2-klein", display_name: "Flux 2 Klein" }),
  P({ id: "local:krea2/fp8", family: "krea2", display_name: "Krea 2", enabled: false, capabilities: offer(15) }),
  P({ id: "gpt-image-2", family: "openai", display_name: "GPT Image 2", provider: "openai",
      modes: ["t2i", "edit"], capabilities: { byok: true } }),
  P({ id: "nano-banana-2", family: "gemini", display_name: "Nano Banana 2.1", provider: "google",
      capabilities: { byok: true, needsKey: "google" } }),
  P({ id: "krea2", family: "krea2", display_name: "Krea 2", sizes: [{ id: "1k", label: "1024", dims: {} }] }),
  P({ id: "minimax-h3-image-local", family: "minimax-h3-image", display_name: "MiniMax H3-Image",
      modes: ["t2i", "edit"], capabilities: { multiRef: 16 } }),
  P({ id: "qwen-edit", family: "qwen-edit", display_name: "Qwen Image Edit", modes: ["edit"] }),
];
const VIDEOS: ModelCatalogRow[] = [
  P({ id: "local:wan22-5b/q6", family: "wan22-5b", display_name: "Wan 2.2 5B", kind: "video", modes: ["t2v", "i2v"] }),
  P({ id: "wan3", family: "wan3", display_name: "Wan 3.0", kind: "video", provider: "alibaba",
      capabilities: { byok: true, needsKey: "alibaba" } }),
  P({ id: "seedance-2.5", family: "seedance", display_name: "Seedance 2.5", kind: "video", provider: "fal",
      capabilities: { byok: true, needsKey: "fal" } }),
  P({ id: "h3-pdd-local", family: "minimax-h3", display_name: "MiniMax H3 PDD", kind: "video",
      modes: ["t2v", "i2v", "flf", "r2v"], max_seconds: 15 }),
  P({ id: "h3-sol-local", family: "minimax-h3", display_name: "MiniMax H3 Sol", kind: "video", max_seconds: 15 }),
  P({ id: "ltx-25-local", family: "ltx", display_name: "LTX 2.5", kind: "video", max_seconds: 10 }),
];

function Board() {
  const [voice, setVoice] = useState("local:breeze/v2");
  const [image, setImage] = useState("gpt-image-2");
  const [video, setVideo] = useState("h3-pdd-local");
  const [quality, setQuality] = useState<Quality>("medium");
  const [draft, setDraft] = useState(true);
  // `&live`: the same three menus behind real Dropdown triggers, so the
  // popover's grow-in and the phone bottom sheet can be looked at.
  const live = new URLSearchParams(window.location.search).has("live");
  const col = (kind: string, Icon: typeof Mic, models: ModelCatalogRow[], value: string,
               onPick: (id: string) => void, extra?: React.ReactNode, q = false) => {
    const m = models.find((x) => x.id === value);
    if (live) {
      return (
        <Dropdown width={336} sheetTitle={`${kind} model`}
          trigger={({ toggle, open }) => (
            <button className="qs-ptrigger" aria-expanded={open} onClick={toggle} data-kind={kind}>
              <Icon size={14} style={{ color: "var(--ink2)" }} />
              {m && <ModelTile m={m} />}
              <span className="k">{kind}</span><span className="v">{m?.display_name}</span>
              <ChevronDown size={14} style={{ color: "var(--ink2)" }} />
            </button>
          )}>
          {(close) => (
            <TieredModelMenu models={models} value={value} onPick={onPick} close={close}
                             quality={q ? quality : undefined} onQuality={q ? setQuality : undefined}>
              {extra}
            </TieredModelMenu>
          )}
        </Dropdown>
      );
    }
    return (
      <div style={{ flex: "1 1 300px", minWidth: 0, maxWidth: 336, display: "flex", flexDirection: "column", gap: 8 }}>
        <button className="qs-ptrigger" aria-expanded="true" style={{ alignSelf: "flex-start" }}>
          <Icon size={14} style={{ color: "var(--ink2)" }} />
          {m && <ModelTile m={m} />}
          <span className="k">{kind}</span><span className="v">{m?.display_name}</span>
          <ChevronDown size={14} style={{ color: "var(--ink2)" }} />
        </button>
        <div className="ws-menu ns-l2 qs-drop dn qs-pickpanel" role="listbox"
             style={{ position: "static", maxHeight: "none", width: "100%" }}>
          <TieredModelMenu models={models} value={value} onPick={onPick}
                           quality={q ? quality : undefined} onQuality={q ? setQuality : undefined}>
            {extra}
          </TieredModelMenu>
        </div>
      </div>
    );
  };
  return (
    <div style={{ minHeight: "100vh", display: "flex", flexWrap: "wrap", alignItems: "flex-start",
                  justifyContent: "center", gap: 20, padding: "28px 24px", background: "var(--bg)" }}>
      {col("Voices", Mic, VOICES, voice, setVoice, <>
        <span className="qs-cap">One engine speaks for the whole cast, so voices stay consistent between episodes.</span>
        <button className="qs-plink"><Mic size={14} />Clone a voice</button>
      </>)}
      {col("Images", ImageIcon, IMAGES, image, setImage,
        <span className="qs-cap">Used for character sheets, places and storyboard panels.</span>, true)}
      {col("Video", Film, VIDEOS, video, setVideo, <>
        <label className="qs-pfrow"><span style={{ flex: 1, color: "var(--ink)" }}>Draft first at 480p</span>
          <button type="button" role="switch" aria-checked={draft} className="qs-switch"
                  onClick={() => setDraft((d) => !d)} aria-label="Draft first at 480p" /></label>
        <span className="qs-cap">Changing the model does not re-render shots you already have.</span>
      </>)}
    </div>
  );
}

export default function LoraStackDemo() {
  if (new URLSearchParams(window.location.search).has("pickers")) return <Board />;
  const [a, setA] = useState<LoraPick[]>([
    { key: "combat", strength: 1.0, stage2: 0.3 }, { key: "camera", strength: 0.8 },
  ]);
  const [b, setB] = useState<LoraPick[]>([{ key: "hubstyle.safetensors", strength: 1.2 }]);
  return (
    <div style={{ position: "fixed", inset: 0, display: "grid", placeItems: "center",
                  background: "#131315", color: "#CFCFCB", fontFamily: "var(--font-ui)" }}>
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
