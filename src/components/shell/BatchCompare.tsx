// A batch's finished outputs side by side, each with what made it (COSTU-23).
//
// Reads the OUTPUT ASSETS, grouped by their own `meta.batch` — the durable
// record — so it shows the same group after a reload, after the batch panel
// was dismissed, and whichever machine asks. The prompt is stated once for the
// group and again on any output whose own prompt differs from it.
//
// Pick outputs to narrow the view to just those; the pick is remembered per
// batch on this machine.
//
// Presentational: the caller loads the assets and resolves URLs. A fixture
// passes fixture assets, and nothing here can queue or write a row.
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Columns2 } from "lucide-react";

import ModalShell from "../modals/ModalShell";
import {
  type OutputAsset, groupByBatch, outputContext, parseSelection, selectionKey, toggleSelection,
} from "../../lib/batchGen";
import "../../styles/batch.css";

export interface BatchCompareProps {
  batchId: string;
  /** Any assets; only those tagged with `batchId` are shown. */
  assets: OutputAsset[];
  urlFor: (a: OutputAsset) => string | null;
  loading?: boolean;
  loadError?: Error | null;
  onClose: () => void;
}

function readSel(batchId: string, ids: string[]): string[] {
  try { return parseSelection(localStorage.getItem(selectionKey(batchId)), ids); } catch { return []; }
}

export default function BatchCompare({ batchId, assets, urlFor, loading, loadError, onClose }: BatchCompareProps) {
  const group = useMemo(
    () => groupByBatch(assets).find((g) => g.batchId === batchId) ?? null, [assets, batchId]);
  const outputs = group?.outputs ?? [];
  const ids = outputs.map((o) => o.id);
  const idKey = ids.join(",");
  const [sel, setSel] = useState<string[]>(() => readSel(batchId, ids));
  const [only, setOnly] = useState(false);
  // Assets arrive after mount: re-read the stored pick against them.
  useEffect(() => { setSel(readSel(batchId, ids)); }, [batchId, idKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    try { localStorage.setItem(selectionKey(batchId), JSON.stringify(sel)); } catch { /* per-machine nicety */ }
  }, [batchId, sel]);

  const first = outputs[0] ? outputContext(outputs[0]) : null;
  const shown = only && sel.length ? outputs.filter((o) => sel.includes(o.id)) : outputs;
  const missing = group ? group.count - outputs.length : 0;

  return createPortal(
    <ModalShell
      icon={<Columns2 size={16} />}
      title="Compare outputs"
      context={first
        ? `${first.model || "model unknown"}${first.provider ? ` · ${first.provider}` : ""} · ${outputs.length} of ${group!.count} finished`
          + (missing > 0 ? ` · ${missing} not finished or not kept` : "")
        : undefined}
      width={1100}
      loading={loading}
      loadingLabel="Loading outputs…"
      loadError={loadError}
      onClose={onClose}
      headActions={outputs.length > 1 && (
        <button className="bt-btn" disabled={!sel.length} aria-pressed={only}
                onClick={() => setOnly((v) => !v)}
                title={sel.length ? "Show only the outputs you picked" : "Pick outputs below to narrow the view"}>
          {only ? `Show all ${outputs.length}` : `Only picked (${sel.length})`}
        </button>
      )}
    >
      <div className="btc">
        {first?.prompt && <p className="btc-prompt">{first.prompt}</p>}
        {!outputs.length && !loading && (
          <div className="v2-empty">No finished outputs of this batch are in the library.</div>
        )}
        <ol className="btc-grid" data-count={shown.length}>
          {shown.map((a) => {
            const c = outputContext(a);
            const url = urlFor(a);
            const picked = sel.includes(a.id);
            return (
              <li key={a.id} className={"btc-cell" + (picked ? " picked" : "")}>
                <div className="btc-media">
                  {!url ? <span className="btc-none">no preview</span>
                    : a.kind === "video" || a.kind === "render"
                      ? <video src={url} aria-label={`Play output ${(c.index ?? 0) + 1}`} muted loop playsInline preload="metadata" controls />
                    : a.kind === "audio" ? <audio src={url} aria-label={`Play output ${(c.index ?? 0) + 1}`} controls />
                    : <img src={url} alt={`Output ${(c.index ?? 0) + 1}`} loading="lazy" />}
                  {picked && <span className="btc-tick"><Check size={12} /></span>}
                </div>
                <div className="btc-meta mono">
                  <span>#{(c.index ?? 0) + 1} · seed {c.seed ?? "?"}</span>
                  {c.model && c.model !== first?.model && <span>{c.model}</span>}
                  {c.endpoint && <span title={`${c.provider}: ${c.endpoint}`}>{c.endpoint}</span>}
                  {c.prompt && c.prompt !== first?.prompt && <span className="btc-diff" title={c.prompt}>prompt: {c.prompt}</span>}
                </div>
                <button className="bt-btn" aria-pressed={picked}
                        onClick={() => setSel((s) => toggleSelection(s, a.id))}>
                  {picked ? "Unpick" : "Pick"} output {(c.index ?? 0) + 1}
                </button>
              </li>
            );
          })}
        </ol>
      </div>
    </ModalShell>,
    document.body,
  );
}
