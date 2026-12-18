// "Will this run here?" — one panel, shown both before an import (from the
// Civitai detail screen) and after one (in the import report).
//
// It is the SAME component in both places on purpose. The pre-import answer
// and the post-import answer are the same question asked of the same graph,
// and two renderings of it would drift — which is how a workflow gets a green
// tick on one screen and a red one on the next.
//
// The design rule throughout: every number says where it came from. A weight
// sized by `stat` and a weight sized by reading "14B_fp8" off its own filename
// are different kinds of fact, and a panel that presents them identically is
// inviting someone to trust the second one as far as the first.
import React, { useState } from "react";
import {
  AlertTriangle, Check, ChevronDown, Cpu, Download, ExternalLink,
} from "lucide-react";
import {
  VERDICT_LABEL, type CompatReport, type SizeSource, type Verdict, type WeightNeed,
} from "../../lib/compat";
import { openExternal } from "../../lib/desktop";
import "../../styles/qs-hub.css";

export const gb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/** The verdict's tone, in the design's three colours: it runs, it needs you,
 *  it will not. "Not checked" is neither good nor bad, so it stays quiet. */
export const VERDICT_TONE: Record<Verdict, "ok" | "acc" | "bad" | ""> = {
  ready: "ok", tight: "acc", downloads: "acc", nodes: "bad", wont_fit: "bad", unknown: "",
};

/** Sentence-case words for a verdict chip (the lib's labels are lower case). */
export const verdictWords = (v: Verdict) =>
  VERDICT_LABEL[v].charAt(0).toUpperCase() + VERDICT_LABEL[v].slice(1);

/** How a size was arrived at. The wording is the disclaimer. */
const SOURCE: Record<SizeSource, { label: string; title: string }> = {
  disk: { label: "on disk", title: "measured — the file is here" },
  catalog: { label: "known", title: "the size this studio's own catalog records for that file" },
  filename: { label: "estimated", title: "estimated from the parameter count and precision in the filename" },
  unknown: { label: "unknown", title: "nothing could size this file — the filename carries no parameter count" },
};

function WeightRow({ w }: { w: WeightNeed }) {
  return (
    <div className="qh-crow">
      {w.installed
        ? <Check size={13} strokeWidth={1.75} style={{ color: "var(--ok)" }} />
        : <Download size={13} strokeWidth={1.75} style={{ color: "var(--acc)" }} />}
      <span className="n" title={`${w.input} · ${w.class_type}`}
            style={{ color: w.installed ? "var(--ink2)" : "var(--ink)" }}>{w.name}</span>
      <span className="z" title={SOURCE[w.from].title}>
        {w.mb != null ? gb(w.mb) : "size unknown"}
        {w.from !== "disk" && `, ${SOURCE[w.from].label}`}
      </span>
    </div>
  );
}

export default function CompatPanel({ r, compact = false, boxed = false }: {
  r: CompatReport;
  /** the import report already says "will this run here", so it wants the body only */
  compact?: boolean;
  /** drawn on a raised box (the detail screen's side column) */
  boxed?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const tone = VERDICT_TONE[r.verdict];
  const absent = r.weights.filter((w) => !w.installed);
  const shown = open ? r.weights : absent.length ? absent : r.weights.slice(0, 4);

  return (
    <div className={"qh-compat" + (boxed ? " boxed" : "")}>
      {!compact && <h3 className="qh-h3">Will this run here?</h3>}
      <div className="qh-cverdict">
        <span className={`qh-chip ${tone}`}>{verdictWords(r.verdict)}</span>
        <span>{r.headline}</span>
      </div>

      {/* missing node packs — the hard wall, and the one worth a link */}
      {r.nodes.missing.length > 0 && (
        <div className="qh-cblock">
          <div className="qh-chead">
            <span>Missing steps, {r.nodes.missing.length} of {r.nodes.total}</span>
          </div>
          {r.nodes.missing.slice(0, 8).map((m) => (
            <div key={m.class_type} className="qh-crow">
              <AlertTriangle size={13} strokeWidth={1.75} style={{ color: "var(--bad)" }} />
              <span className="n">{m.class_type}</span>
              {m.url ? (
                <button className="pk" onClick={() => void openExternal(m.url!)}
                        title={`Open ${m.pack}'s page`}>
                  {m.pack}<ExternalLink size={11} strokeWidth={1.75} />
                </button>
              ) : (
                // Never guess at a repository. Sending someone to install the
                // wrong pack is worse than telling them to search for it.
                <span className="pk unk">Pack unknown</span>
              )}
            </div>
          ))}
          {r.nodes.missing.length > 8 && (
            <span className="qh-note">and {r.nodes.missing.length - 8} more</span>
          )}
        </div>
      )}

      {/* weights */}
      {r.weights.length > 0 && (
        <div className="qh-cblock">
          <div className="qh-chead">
            <span>Files, {r.weights.length - absent.length} of {r.weights.length} on this computer</span>
            {absent.length > 0 && (
              <span className="r">
                {r.downloadMb != null ? `${gb(r.downloadMb)} to fetch` : "Size not fully known"}
              </span>
            )}
          </div>
          {shown.map((w) => <WeightRow key={w.name} w={w} />)}
          {!open && shown.length < r.weights.length && (
            <button className="qh-cmore" onClick={() => setOpen(true)}>
              <ChevronDown size={13} strokeWidth={1.75} /> Show all {r.weights.length}
            </button>
          )}
        </div>
      )}

      {/* the estimate, and what it is not counting */}
      {r.vram && r.vram.peakMb != null && (
        <div className="qh-cfoot">
          <Cpu size={13} strokeWidth={1.75} />
          <p style={{ margin: 0 }}>
            Largest single file <b className="num">{gb(r.vram.peakMb)}</b> against{" "}
            <b className="num">{gb(r.vram.budgetMb)}</b> on {r.vram.gpu}
            {r.vram.unified && " (60% of unified memory, the system needs the rest)"}.
            {" "}ComfyUI loads the text encoder and the main model one at a time, so the peak
            is the largest file rather than their total.
            {/* Say what the number excludes. Activations scale with the render
                size and this module will not invent a coefficient for them. */}
            {r.frame?.width ? ` This graph renders ${r.frame.width} by ${r.frame.height}`
              + `${r.frame.length && r.frame.length > 1 ? `, ${r.frame.length} frames` : ""}`
              + "; working memory grows with that and is not in the figure." : ""}
            {r.vram.unsized > 0 && ` ${r.vram.unsized} file${r.vram.unsized === 1 ? "" : "s"} could not be sized at all.`}
          </p>
        </div>
      )}
    </div>
  );
}
