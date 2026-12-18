// "Fix it" for an imported workflow.
//
// THE SCREEN'S JOB IS TO MAKE THE SPLIT VISIBLE. Almost every repair here is
// arithmetic on ComfyUI's own reply — a `value_not_in_list` carries the list of
// legal values, so "you do not have this checkpoint" is a string match, not a
// model. Only a node class nothing installed provides needs one. If the two
// looked the same in the list, a user would either distrust the exact ones or
// over-trust the guesses, so each proposal wears its confidence and an AI one
// says so.
//
// NOTHING IS APPLIED ON SIGHT. Every proposal is a checkbox, exact ones ticked
// by default and guesses not, and Apply writes the patched graph back. That is
// the difference between a fixer and something that quietly edits your work:
// the engine's own answer is worth defaulting to, a model's opinion is not.
//
// THE STATE IS A HOOK so the import report can lay the same proposals out in
// its own two columns (the fixes on the left, Apply as the right column's
// primary) without a second copy of the rules about defaults and counts.
import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, ExternalLink, Loader2, Sparkles, Stethoscope, Wrench } from "lucide-react";

import type { CustomWorkflow } from "../../lib/db/customWorkflows";
import {
  aiFix, diagnose, saveRepairs, targetEngine, type Diagnosis,
} from "../../lib/workflowFixer";
import type { Repair } from "../../lib/workflowRepair";
import "../../styles/qs-hub.css";

const CONF: Record<Repair["confidence"], { tone: string; label: string; hint: string }> = {
  exact: { tone: "ok", label: "exact", hint: "the engine's own answer — no judgement involved" },
  likely: { tone: "acc", label: "likely", hint: "a strong match, but still a judgement" },
  guess: { tone: "", label: "guess", hint: "offered for you to decide" },
};

export interface WorkflowRepair {
  d: Diagnosis | null;
  all: Repair[];
  pick: Record<string, boolean>;
  setPick: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  chosen: Repair[];
  fixable: number;
  busy: "scan" | "ai" | "apply" | null;
  err: string | null;
  note: string | null;
  scan: () => Promise<void>;
  askAi: () => Promise<void>;
  apply: () => Promise<void>;
}

export function useWorkflowRepair(
  w: CustomWorkflow, onChange: (next: CustomWorkflow) => void,
): WorkflowRepair {
  const [d, setD] = useState<Diagnosis | null>(null);
  const [busy, setBusy] = useState<"scan" | "ai" | "apply" | null>(null);
  const [pick, setPick] = useState<Record<string, boolean>>({});
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [extra, setExtra] = useState<Repair[]>([]);

  const scan = useCallback(async () => {
    setBusy("scan"); setErr(null); setNote(null); setExtra([]);
    try {
      // This machine's engine when it is running, the POD's published
      // inventory otherwise — the pod is where `image_gen`/`clip_gen` execute,
      // so judging a graph only against the laptop was answering about the
      // wrong machine. Both halves come from one document; a reclass needs the
      // schema, not just the class list (see `fillFor`).
      const eng = await targetEngine();
      const got = await diagnose(w, { installed: eng?.installed, objectInfo: eng?.objectInfo,
                                      engine: eng?.engine });
      setD(got);
      // Exact repairs are the engine's own answer, so they start ticked; a
      // guess starts unticked because accepting one is a decision.
      setPick(Object.fromEntries(got.repairs.map((r) => [r.id, r.confidence === "exact"])));
      // Name the machine. A verdict is about one, and "runs here" without
      // saying where is how a green tick from the laptop stood in for the pod.
      setNote(eng
        ? `Checked against ${eng.engine.label}`
          + (eng.engine.at ? `, as it reported on ${eng.engine.at.slice(0, 10)}.` : ".")
        : "No engine answered on this machine, so this is diagnosed from the stored failure "
          + "alone. Start the engine (or your own ComfyUI) and press Re-check: until then "
          + "missing node classes cannot be checked and a node swap cannot be offered.");
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally { setBusy(null); }
  }, [w]);

  // Diagnosing costs nothing and needs no confirmation, so it runs on open —
  // the alternative is a panel whose first state is a button that does the
  // only thing it can do.
  useEffect(() => { void scan(); }, [scan]);

  const askAi = async () => {
    if (!d) return;
    setBusy("ai"); setErr(null); setNote(null);
    try {
      const r = await aiFix(w, d);
      setExtra(r.repairs);
      setPick((p) => ({ ...p, ...Object.fromEntries(r.repairs.map((x) => [x.id, false])) }));
      setNote([
        r.note,
        r.backend ? `asked ${r.backend}` : null,
        // A fallback is reported, never swallowed — the rule every other
        // director surface follows.
        ...(r.fellBack ?? []).map((f) => `fell back ${f.from} → ${f.to}: ${f.reason}`),
      ].filter(Boolean).join(" · ") || null);
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally { setBusy(null); }
  };

  const all = [...(d?.repairs ?? []), ...extra];
  const chosen = all.filter((r) => pick[r.id] && r.patch);
  const apply = async () => {
    setBusy("apply"); setErr(null);
    try {
      const res = await saveRepairs(w, chosen);
      onChange(res.workflow);
      setNote(`${res.applied.length} change(s) written`
        // Never "3 applied" having applied two: the render would then fail for
        // a reason the user believes was handled.
        + (res.skipped.length ? ` · ${res.skipped.length} could not be applied: `
          + res.skipped.map((s) => s.reason).join("; ") : "")
        + ". The workflow is a draft again — only a render proves it.");
      await scan();
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally { setBusy(null); }
  };

  const fixable = all.filter((r) => r.patch).length;
  return { d, all, pick, setPick, chosen, fixable, busy, err, note, scan, askAi, apply };
}

/** The proposals, one row each: a tick, what it does, how sure it is. */
export function RepairRows({ rep, onlyPatches = false }: {
  rep: WorkflowRepair;
  /** leave out advice-only rows — the import report already lists the packs
   *  and files they would repeat, with their own buttons */
  onlyPatches?: boolean;
}) {
  const { d, pick, setPick, busy } = rep;
  const all = onlyPatches ? rep.all.filter((r) => r.patch || r.ai) : rep.all;
  return (
    <div className="qh-fixlist">
      {busy === "scan" && !d && <p className="qh-note">Reading the graph…</p>}
      {d && !rep.all.length && (
        <p className="qh-note ok" style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <Check size={14} strokeWidth={1.75} /> Nothing to fix from here.
        </p>
      )}
      {all.map((r) => {
        const c = CONF[r.confidence];
        return (
          <label key={r.id} className={"qh-fix" + (r.patch ? "" : " advice")}>
            {/* No box on advice: a ticked, greyed checkbox beside something the
                studio cannot apply reads as "this will happen". */}
            {r.patch
              ? <input type="checkbox" checked={!!pick[r.id]}
                       onChange={(e) => setPick((p) => ({ ...p, [r.id]: e.target.checked }))} />
              : <span className="nobox" aria-hidden="true" />}
            <span className="b">
              <span className="t1">
                <span>{r.title}</span>
                <span className={`qh-chip line ${c.tone}`} title={c.hint}>{c.label}</span>
                {r.ai && (
                  <span className="qh-chip line" title="written by a model, checked against the engine">
                    <Sparkles size={11} strokeWidth={1.75} /> AI
                  </span>
                )}
                {!r.patch && <span className="qh-chip">advice only</span>}
              </span>
              <span className="t2">{r.detail}</span>
              {r.action?.install && (
                <a className="qh-btn xs" href={r.action.install.url} target="_blank" rel="noreferrer"
                   style={{ marginTop: 6, alignSelf: "flex-start" }}>
                  <ExternalLink size={12} strokeWidth={1.75} /> {r.action.install.name}
                </a>
              )}
            </span>
          </label>
        );
      })}
    </div>
  );
}

/** The actions under the rows: Apply, and the model's opinion when it can add
 *  something arithmetic could not. */
export function RepairActions({ rep, applyLabel }: { rep: WorkflowRepair; applyLabel?: string }) {
  const { d, all, chosen, busy, fixable } = rep;
  return (
    <div className="qh-fixacts">
      <button className="qh-btn pri" disabled={!chosen.length || !!busy} onClick={() => void rep.apply()}>
        {busy === "apply" ? <Loader2 size={14} className="ns-spin" /> : <Check size={14} strokeWidth={1.75} />}
        {applyLabel ?? `Apply ${chosen.length || ""}`}
      </button>
      {/* Offered only where a model could add something arithmetic could not,
          and only with an engine to validate its answer against. A button
          that spends money to restate what the engine already said is how a
          fixer stops being trusted. */}
      {d?.aiAvailable && (
        <button className="qh-btn" disabled={!!busy} onClick={() => void rep.askAi()}>
          {busy === "ai" ? <Loader2 size={14} className="ns-spin" /> : <Sparkles size={14} strokeWidth={1.75} />}
          Ask AI about {d.faults.filter((f) => f.kind === "missing_class").length} unknown node(s)
        </button>
      )}
      {d && fixable === 0 && all.length > 0 && (
        <span className="qh-note" style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          <AlertTriangle size={13} strokeWidth={1.75} style={{ color: "var(--acc)" }} />
          Nothing here can be changed from the studio. These need ComfyUI or an install.
        </span>
      )}
    </div>
  );
}

export default function WorkflowRepairPanel(
  { w, onChange }: { w: CustomWorkflow; onChange: (next: CustomWorkflow) => void },
) {
  const rep = useWorkflowRepair(w, onChange);
  return (
    <div className="ws-card qh qh-repair">
      <div className="qh-repairhead">
        <Wrench size={15} strokeWidth={1.75} />
        <h3 className="qh-h3">Repair</h3>
        <span style={{ flex: 1 }} />
        <button className="qh-btn sm" onClick={() => void rep.scan()} disabled={!!rep.busy}>
          {rep.busy === "scan" ? <Loader2 size={14} className="ns-spin" /> : <Stethoscope size={14} strokeWidth={1.75} />}
          Re-check
        </button>
      </div>
      <RepairRows rep={rep} />
      <RepairActions rep={rep} />
      {rep.note && <p className="qh-note">{rep.note}</p>}
      {rep.err && <div className="qh-err"><AlertTriangle size={14} />{rep.err}</div>}
    </div>
  );
}
