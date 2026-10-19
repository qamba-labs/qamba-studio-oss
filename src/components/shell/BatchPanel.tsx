// One multi-output request, shown as a group: a summary line, one cell per
// output (seed + state, the finished picture where there is one), and the two
// actions a group needs — stop what has not started, retry what failed.
import { Ban, Check, Columns2, Loader2, Play, RotateCcw, X } from "lucide-react";

import {
  type Batch, DELAYED_BATCH_NOTE, MAX_IN_FLIGHT, hasPendingWork, retryable, summarize, summaryLine,
} from "../../lib/batchGen";
import "../../styles/batch.css";

export interface BatchPanelProps {
  batch: Batch;
  /** Resolve an output asset id to something displayable; null hides it. */
  thumbFor?: (assetId: string) => string | null;
  onCancel: () => void;
  onRetry: () => void;
  onDismiss: () => void;
  /** Open the side-by-side view of the finished outputs. Absent: no button. */
  onCompare?: () => void;
  /** This tab owns the batch. A restored batch is not owned until resumed. */
  owner?: boolean;
  /** A refusal or an outcome to read (another tab, what Stop left running). */
  notice?: string | null;
  /** Resume a restored batch here. Absent: no button. */
  onResume?: () => void;
}

const STATE_TEXT: Record<string, string> = {
  unsent: "waiting to send",
  sending: "sending",
  queued: "queued",
  running: "rendering",
  done: "done",
  error: "failed",
  canceled: "canceled",
};

export default function BatchPanel({
  batch, thumbFor, onCancel, onRetry, onDismiss, onCompare, owner = true, notice, onResume,
}: BatchPanelProps) {
  const s = summarize(batch);
  const again = retryable(batch).length;
  const stoppable = s.unsent + s.queued + s.sending > 0;
  const resumable = batch.paused && hasPendingWork(batch) && !!onResume;
  return (
    <section className="bt" aria-label={`Batch of ${batch.count}`}>
      <header className="bt-head">
        <div className="bt-title">
          <span className="bt-name">{batch.count} outputs · {batch.modelName}</span>
          <span className="bt-sum mono" aria-live="polite">{summaryLine(s)}</span>
        </div>
        <div className="bt-acts">
          {onCompare && s.done > 0 && (
            <button className="bt-btn" onClick={onCompare}
                    title="The finished outputs side by side, each with its seed and model">
              <Columns2 size={12} /> Compare {s.done}
            </button>
          )}
          {resumable && (
            <button className="bt-btn" onClick={onResume}
                    title="Send the outputs not sent yet from this tab. Only one tab can run a batch.">
              <Play size={12} /> Resume
            </button>
          )}
          {stoppable && (
            <button className="bt-btn" onClick={onCancel}
                    title="Drops outputs not sent yet and cancels queued ones. Renders already running finish; finished outputs stay.">
              <Ban size={12} /> Stop remaining
            </button>
          )}
          {again > 0 && !stoppable && (
            <button className="bt-btn" onClick={onRetry}
                    title="Re-sends only failed or canceled outputs, at their own seeds. Finished outputs are not re-run.">
              <RotateCcw size={12} /> Retry {again}
            </button>
          )}
          {s.finished && !hasPendingWork(batch) && (
            <button className="bt-x" onClick={onDismiss} aria-label="Hide this group" title="Hide this group — outputs stay in the library">
              <X size={12} />
            </button>
          )}
        </div>
      </header>

      {(notice || resumable) && (
        <p className="bt-notice" role="status">
          {notice ?? (owner
            ? "Paused after a reload. Resume to send the rest; nothing is sent until you do."
            : "Paused after a reload. Resume to send the rest here — nothing is sent until you do.")}
        </p>
      )}

      <ol className="bt-grid">
        {batch.items.map((it) => {
          const url = it.outputAssetId && thumbFor ? thumbFor(it.outputAssetId) : null;
          return (
            <li key={it.index} className={"bt-cell " + it.state} title={it.error ?? undefined}>
              <div className="bt-pic">
                {url ? <img src={url} alt={`Output ${it.index + 1}`} loading="lazy" />
                  : it.state === "done" ? <Check size={16} />
                  : it.state === "error" || it.state === "canceled" ? <Ban size={16} />
                  : it.state === "unsent" ? null
                  : it.state === "sending" ? <Loader2 size={16} className="ns-spin" />
                  : <Loader2 size={16} className="ns-spin" />}
              </div>
              <div className="bt-meta mono">
                {/* The seed is provenance — the one number that reproduces
                    this output — so it gets its own line rather than being
                    ellipsised after the index. */}
                <span>#{it.index + 1}</span>
                <span className="bt-seed" title={`seed ${it.seed}`}>seed {it.seed}</span>
                <span className="bt-state">
                  {it.state === "error" && it.error ? it.error.slice(0, 48)
                    : batch.cloud && it.state === "unsent" ? "awaiting approval" : STATE_TEXT[it.state]}
                  {it.previousJobIds.length ? ` · retry ${it.previousJobIds.length}` : ""}
                </span>
              </div>
            </li>
          );
        })}
      </ol>

      <p className="bt-note">
        {batch.cloud
          ? "The whole request is quoted and reserved before queueing, with a maximum of 8 outputs and 2 rendering at a time. Queued cancellations return unused credits. "
          : `Sends at most ${MAX_IN_FLIGHT} at a time, and picks up where it left off after a reload. `}
        Finished outputs are never re-run. {DELAYED_BATCH_NOTE}
      </p>
    </section>
  );
}
