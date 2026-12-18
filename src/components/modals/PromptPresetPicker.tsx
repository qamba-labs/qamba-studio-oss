// Apply a saved preset to a scene prompt: replace it, or append.
// Presets whose tags include the scene's type are listed first.
import React, { useEffect, useState } from "react";
import { loadPromptPresets } from "../../lib/db/promptPresets";
import type { PromptPreset } from "../../lib/db/types";
import { markSceneBlocksStale, saveScene } from "../../lib/db/director";

export default function PromptPresetPicker({
  sceneId, current, sceneType, meta, onApplied,
}: {
  sceneId: string;
  current: string;
  sceneType?: string | null;
  meta?: Record<string, unknown>;
  onApplied?: (prompt: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<PromptPreset[]>([]);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    void loadPromptPresets().then(setRows);
  }, [open]);

  const ordered = [...rows].sort((a, b) => {
    const at = sceneType && a.tags.some((t) => t.toLowerCase() === sceneType.toLowerCase()) ? 0 : 1;
    const bt = sceneType && b.tags.some((t) => t.toLowerCase() === sceneType.toLowerCase()) ? 0 : 1;
    return at - bt || a.name.localeCompare(b.name);
  });

  const apply = async (p: PromptPreset, mode: "replace" | "append") => {
    const next = mode === "append" && current.trim() ? `${current.trim()}\n${p.prompt}` : p.prompt;
    try {
      await saveScene(sceneId, { scene_prompt: next, meta: { ...(meta ?? {}), prompt_preset_id: p.id } });
      await markSceneBlocksStale(sceneId);
      onApplied?.(next);
      setOpen(false);
      setErr(null);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    }
  };

  return (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <button type="button" className="ws-ghost" title="Apply a saved prompt preset" onClick={() => setOpen((v) => !v)}>
        Prompts
      </button>
      {open && (
        <div className="ws-menu" style={{ position: "absolute", zIndex: 20, right: 0, top: "100%", width: 280, maxHeight: 320, overflow: "auto" }}>
          {!ordered.length && <div className="ws-menu-label">No presets yet</div>}
          {ordered.map((p) => (
            <div key={p.id} className="ws-menu-row" style={{ alignItems: "flex-start" }}>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block" }}>{p.name}</span>
                <span className="mono" style={{ display: "block", fontSize: 10.5, color: "var(--low)" }}>
                  {p.kind}{p.tags.length ? ` · ${p.tags.slice(0, 3).join(", ")}` : ""}
                </span>
              </span>
              <button className="ws-ghost" onClick={() => void apply(p, "replace")}>Replace</button>
              <button className="ws-ghost" onClick={() => void apply(p, "append")}>Append</button>
            </div>
          ))}
          {err && <div className="mono" style={{ color: "var(--st-failed-ink)", fontSize: 11 }}>{err}</div>}
        </div>
      )}
    </span>
  );
}
