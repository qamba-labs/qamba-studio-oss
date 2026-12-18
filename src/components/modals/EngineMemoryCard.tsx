// The engine's memory flags, in the engine window: Auto (the revisioned rule
// for this machine, src-tauri/src/launch_flags.rs) or the person's own.
//
// Three things this has to say plainly, because each is invisible otherwise:
// what the next start will pass, that a change applies at the NEXT start
// (never mid-render — killing the engine kills the render in it), and when
// the out-of-memory remedy has added to the reserve.
import { useEffect, useState } from "react";
import { Loader2, MemoryStick, RotateCcw } from "lucide-react";
import { engineLaunchSettings, setEngineLaunch, type LaunchFlags, type LaunchView } from "../../lib/desktop";
import { onLocalWorker } from "../../lib/localWorker";

const MUTE = "var(--low)";
const RESERVES = [0, 0.5, 1, 2, 4];

function describe(f: LaunchFlags, extra: number): string {
  const parts: string[] = [];
  const r = (f.reserve_vram_gb ?? 0) + extra;
  if (r > 0) parts.push(`keeps ${Math.round(r * 10) / 10}GB free`);
  if (f.vram_mode === "lowvram") parts.push("streams weights (low-VRAM mode)");
  if (f.sage_attention) parts.push("sage attention");
  return parts.length ? parts.join(" · ") : "ComfyUI's own defaults";
}

export default function EngineMemoryCard({ running, onRestart }: {
  /** Our own engine process is up (a linked ComfyUI is not ours to restart). */
  running: boolean;
  onRestart: () => Promise<void>;
}) {
  const [view, setView] = useState<LaunchView | null>(null);
  const [busy, setBusy] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => { void engineLaunchSettings().then((v) => v && setView(v)); }, [running]);
  useEffect(() => onLocalWorker((s) => setRendering(s.running)), []);

  if (!view) return null;
  const s = view.settings;
  const save = async (o: Parameters<typeof setEngineLaunch>[0]) => {
    setBusy(true);
    try { setView(await setEngineLaunch(o)); setErr(null); }
    catch (e) { setErr(`Not saved: ${e instanceof Error ? e.message : String(e)}`); }
    finally { setBusy(false); }
  };
  const manual = (patch: Partial<LaunchFlags>) => save({ manual: { ...s.applied, ...patch } });

  return (
    <div className="ws-card" data-launch={s.auto ? "auto" : "manual"}
         style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <MemoryStick size={13} style={{ color: MUTE }} />
        <span style={{ fontSize: 12.5, fontWeight: 600 }}>Engine memory</span>
        <span className="mono" style={{ fontSize: 10.5, color: MUTE }}>
          {s.auto ? `Auto · rule ${s.revision || "pending"}` : "Manual"}
        </span>
        <div style={{ flex: 1 }} />
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
          <input type="checkbox" checked={s.auto} disabled={busy}
                 onChange={(e) => void save({ auto: e.target.checked })} />
          Auto
        </label>
      </div>
      <span style={{ fontSize: 12, color: "#c9d0dc" }}>{describe(s.applied, s.reserve_extra_gb)}</span>
      <span className="mono" data-args style={{ fontSize: 10.5, color: MUTE }}>
        {view.args.length ? view.args.join(" ") : "no memory flags"}
      </span>
      {s.reserve_extra_gb > 0 && (
        <span style={{ fontSize: 11.5, color: "var(--st-generating-ink)", display: "flex", gap: 8, alignItems: "center" }}>
          +{s.reserve_extra_gb}GB reserved after an out-of-memory render
          <button className="ws-microbtn" disabled={busy} onClick={() => void save({ reserveExtraGb: 0 })}>
            reset
          </button>
        </span>
      )}
      {!s.auto && (
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 11.5 }}>
          <span style={{ color: MUTE }}>Keep free</span>
          <select className="ws-input" value={String(s.applied.reserve_vram_gb ?? 0)} disabled={busy}
                  style={{ width: "auto", padding: "4px 8px", fontSize: 11.5, borderRadius: 8 }}
                  onChange={(e) => void manual({ reserve_vram_gb: +e.target.value || null })}>
            {[...new Set([...RESERVES, s.applied.reserve_vram_gb ?? 0])].sort((a, b) => a - b)
              .map((r) => <option key={r} value={String(r)}>{r ? `${r} GB` : "nothing extra"}</option>)}
          </select>
          <label style={{ display: "inline-flex", gap: 5, alignItems: "center", cursor: "pointer" }}>
            <input type="checkbox" checked={s.applied.vram_mode === "lowvram"} disabled={busy}
                   onChange={(e) => void manual({ vram_mode: e.target.checked ? "lowvram" : null })} />
            Low-VRAM mode
          </label>
          <span style={{ color: MUTE }}>Auto would: {describe(view.recommended, 0)}</span>
        </div>
      )}
      {err && <span style={{ fontSize: 11.5, color: "var(--red-ink)" }}>{err}</span>}
      {view.restart_needed && running && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, color: "var(--st-generating-ink)" }}>
          The running engine started with other flags — they apply at the next start.
          <button className="ws-microbtn" disabled={busy || rendering}
                  title={rendering ? "A render is running on this engine — restart after it" : undefined}
                  onClick={() => {
                    setBusy(true);
                    // Re-read after: the engine was running before and after,
                    // so the `running` prop never changes to trigger it.
                    void onRestart().then(() => engineLaunchSettings())
                      .then((v) => { if (v) setView(v); })
                      .finally(() => setBusy(false));
                  }}>
            {busy ? <Loader2 size={11} className="ns-spin" /> : <RotateCcw size={11} />}
            {rendering ? "restart after the render" : "Restart engine"}
          </button>
        </div>
      )}
    </div>
  );
}
