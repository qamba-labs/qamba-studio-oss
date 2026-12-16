// The engine window's UPDATE card (COSTU-43): shown when OUR engine's ComfyUI
// core or one of its node packs is not at the revision this build pins
// (infra/comfy_lock.json), and when an update left the previous core behind to
// roll back to.
//
// Before this there was no card at all. The install step skipped any core with
// a main.py and any pack with an __init__.py, so an engine installed at an
// older pin stayed there through every build — which is how a machine could
// download every Qwen Image 2.1 weight and still fail on a node its v0.33 core
// never had (COSTU-44).
import { Loader2, RefreshCw, Undo2 } from "lucide-react";
import type { EngineStatus } from "../../lib/desktop";

const MUTE = "var(--low)";

export default function EngineUpdateCard({ status, installing, onUpdate, onRollback }: {
  status: EngineStatus;
  installing: boolean;
  onUpdate: () => void;
  onRollback: () => Promise<void>;
}) {
  const stale = status.nodes_stale ?? [];
  const pending = !!status.core_stale || stale.length > 0;
  const what = [status.core_stale ? "ComfyUI" : null, ...stale].filter(Boolean) as string[];
  return (
    <div className="ws-card" style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 3 }}>
          {pending ? "An engine update is available" : "The previous ComfyUI is kept"}
        </div>
        <p style={{ fontSize: 12, margin: 0, lineHeight: 1.55, color: "var(--body-dim)", maxWidth: 560 }}>
          {pending
            ? <>This engine is not at the revisions this build is tested with: {what.join(", ")}.
               Updating keeps your models, node packs, settings and outputs, and keeps the
               current ComfyUI beside the new one so you can go back.</>
            : <>An update left the ComfyUI it replaced beside this one. Going back restores it,
               with your models and outputs, if the new one misbehaves.</>}
        </p>
        {status.running && (
          <p className="mono" style={{ fontSize: 10.5, margin: "5px 0 0", color: MUTE }}>
            stop the engine first — its Python has these files open
          </p>
        )}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "stretch" }}>
        {pending && (
          <button className="ws-primary" disabled={installing || status.running} onClick={onUpdate}>
            {installing ? <Loader2 size={13} className="ns-spin" /> : <RefreshCw size={13} />}
            {installing ? "Updating…" : "Update"}
          </button>
        )}
        {status.core_prev && (
          <button className="ws-ghost" disabled={installing || status.running}
                  style={{ fontSize: 11.5, justifyContent: "center" }}
                  title="Put the ComfyUI this engine had before its last update back"
                  onClick={() => void onRollback()}>
            <Undo2 size={12} /> Go back
          </button>
        )}
      </div>
    </div>
  );
}
