// H3 reference modules on a bible sheet — the guided flow (COSTU-25).
//
// A module is this entry's sheets (face, body, profile…) encoded ONCE through
// the H3 video VAE into a single portable file, applied at render time as extra
// reference tokens: identity from several angles without spending several of a
// block's nine picture slots. It replaces the manual graph editing the pack's
// own guide asks for (drop a file in models/refmods, wire a loader and an apply
// node) with four steps on the sheet: pick the pictures, name it, see what it
// costs, create — then a preview of what H3 will actually attend to.
//
// What this screen refuses before any GPU time is spent is exactly what the job
// refuses (src/lib/refmods.ts is a pinned twin of worker/refmods.py): a sheet
// GRID (a turnaround encoded as one reference shows H3 a grid), a picture in the
// bin or in another project, one under 256px, and a token total over budget.
//
// A module does nothing until it is switched ON: a module appearing in every
// render of an episode because it was CREATED is a change nobody asked for.
import React, { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Boxes, Check, Loader2, Trash2, X } from "lucide-react";
import ModalShell from "./ModalShell";
import { supabase, mediaUrl } from "../../lib/supabase";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { saveEntry } from "../../lib/db/director";
import { cancelJob, enqueueJob } from "../../lib/db/jobs";
import { trashAssets } from "../../lib/db/assets";
import { planeIsLocal } from "../../lib/planeRouter";
import {
  DEFAULT_RESOLUTION, MAX_TOKENS, MODES, SHEET_ROLES, defaultSources, slug, validateSources,
  withModule, type RefModMode, type RefModule,
} from "../../lib/refmods";
import type { Asset, BibleAsset, BibleEntry } from "../../lib/db/types";

const RESOLUTIONS = [768, 1024, 1536];

/** Seams for the review harness (`/ui/refmods`): a review screen must not be
 *  able to spend GPU time by being opened, and its fixtures have no media on
 *  the CDN. The app passes none of them. */
export interface RefModSeams {
  urlOf?: (key: string) => string;
  enqueue?: typeof enqueueJob;
  saveDoc?: (doc: Record<string, unknown>) => Promise<void>;
  jobs?: { id: string; status: string; progress?: number | null; progress_note?: string | null;
           error_msg?: string | null; payload?: unknown }[];
}

export default function BibleRefMods({ entry, links, assets, onChanged, seams = {} }: {
  entry: BibleEntry;
  links: BibleAsset[];
  assets: Map<string, Asset>;
  onChanged: () => void;
  seams?: RefModSeams;
}) {
  const url = seams.urlOf ?? mediaUrl;
  const doc = (entry.doc ?? {}) as Record<string, unknown>;
  const modules = ((doc.refmods as RefModule[] | undefined) ?? []).filter((m) => m?.name);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<RefModule | null>(null);
  const local = planeIsLocal();

  // This entry's module jobs, newest first — the progress, and the failure that
  // explains a module that never appeared. Matched on the payload in JS rather
  // than a `payload->>entry_id` filter, which the local plane's reader cannot
  // parse and would answer with NO rows rather than an error.
  const { data: liveJobs } = useLiveQuery(async () => {
    if (seams.jobs) return [];
    const { data } = await supabase.from("jobs")
      .select("id,status,progress,progress_note,error_msg,payload,created_at")
      .eq("kind", "refmod_create").order("created_at", { ascending: false }).limit(12);
    return (data ?? []).filter((j) => (j.payload as { entry_id?: string })?.entry_id === entry.id);
  }, ["jobs"], [entry.id]);
  const jobs = seams.jobs ?? liveJobs;
  const running = (jobs ?? []).find((j) => j.status === "queued" || j.status === "running");
  const lastFail = (jobs ?? []).find((j) => j.status === "error");

  // Re-read, then write: the extract job writes this same key when it lands.
  const writeDoc = async (edit: (cur: Record<string, unknown>) => Record<string, unknown>) => {
    if (seams.saveDoc) return seams.saveDoc(edit(doc));
    const { data } = await supabase.from("bible_entries").select("doc").eq("id", entry.id).single();
    await saveEntry(entry.id, { doc: edit((data?.doc ?? doc) as Record<string, unknown>) } as Partial<BibleEntry>);
  };

  const toggle = async (m: RefModule, patch: Partial<RefModule>) => {
    setBusy(m.name); setErr(null);
    try {
      await writeDoc((cur) => withModule(cur, m.name, patch));
      onChanged();
    } catch (e) { setErr(String((e as Error).message ?? e)); } finally { setBusy(null); }
  };

  const remove = async (m: RefModule) => {
    setBusy(m.name); setErr(null);
    try {
      await writeDoc((cur) => withModule(cur, m.name, null));
      // To the bin, not purged: the file is the only copy of the encode, and
      // the recycle bin is where media is deliberately discarded.
      const ids = [m.asset_id, m.preview_asset_id].filter(Boolean) as string[];
      if (ids.length && !seams.saveDoc) await trashAssets(ids);
      setConfirmDel(null);
      onChanged();
    } catch (e) { setErr(String((e as Error).message ?? e)); } finally { setBusy(null); }
  };

  return (
    <div className="rm-box">
      <div className="rm-head">
        <Boxes size={13} />
        <b>Reference modules</b>
        <span className="rm-sub">this entry's sheets encoded once for H3 — r2v / i2v renders only</span>
        {!open && !running && (
          <button className="ws-microbtn" style={{ marginLeft: "auto" }} disabled={local}
                  title={local ? "Reference modules are built on the studio's render box, which cannot see a project stored on this computer." : undefined}
                  onClick={() => { setOpen(true); setErr(null); }}>
            New module
          </button>
        )}
      </div>

      {modules.length === 0 && !open && !running && (
        <div className="rm-empty">
          None yet. A module stacks this entry's views into one reference — identity
          from several angles for the token cost you choose.
          {local && <> Not available while this project lives on this computer.</>}
        </div>
      )}

      {modules.map((m) => {
        const file = m.asset_id ? assets.get(m.asset_id) : undefined;
        return (
          <div key={m.name} className={`rm-row${m.active ? " on" : ""}`}>
            {m.preview_key
              ? <img className="rm-prev" src={url(m.preview_key) ?? undefined} alt={`${m.label ?? m.name} as H3 sees it`} />
              : <div className="rm-prev rm-noprev">no preview</div>}
            <div className="rm-meta">
              <div className="rm-name">{m.label ?? m.name}</div>
              <div className="rm-facts mono">
                {m.mode === "compressed" ? "compressed" : "full"} · {m.frames ?? "?"} view{m.frames === 1 ? "" : "s"} ·{" "}
                {m.tokens ?? "?"} tok · {m.bytes ? `${Math.round(m.bytes / 1024)} KB` : "?"}
                {m.seconds ? ` · built in ${Math.round(m.seconds)}s` : ""}
              </div>
              {file && file.deleted_at && (
                <div className="rm-warn"><AlertTriangle size={11} /> its file is in the bin — a render that uses it will fail until it is restored or rebuilt</div>
              )}
            </div>
            <label className="rm-toggle" title="Apply to every H3 render that stages this entry">
              <input type="checkbox" checked={!!m.active} disabled={busy === m.name}
                     onChange={(e) => toggle(m, { active: e.target.checked })} />
              use in renders
            </label>
            <select className="rm-str" value={String(m.strength ?? 1)} disabled={busy === m.name}
                    title="How strongly the module's reference is held (1 = full)"
                    onChange={(e) => toggle(m, { strength: Number(e.target.value) })}>
              {[1, 0.85, 0.7, 0.5].map((v) => <option key={v} value={v}>{v === 1 ? "full" : v}</option>)}
            </select>
            <button className="ws-microbtn ghost" title="Delete module" disabled={busy === m.name}
                    onClick={() => setConfirmDel(m)}><Trash2 size={12} /></button>
          </div>
        );
      })}

      {running && (
        <div className="rm-job">
          <Loader2 size={12} className="ns-spin" />
          <span>{running.progress_note || (running.status === "queued" ? "queued — waits for the render box" : "building")}</span>
          <span className="mono">{Math.round((running.progress ?? 0) * 100)}%</span>
          <button className="ws-microbtn ghost" onClick={() => cancelJob(running.id)}>Cancel</button>
        </div>
      )}
      {!running && lastFail && !open && (
        <div className="rm-warn">
          <AlertTriangle size={11} /> Last attempt failed: {String(lastFail.error_msg ?? "").slice(0, 240)}
        </div>
      )}

      {open && (
        <CreateFlow entry={entry} links={links} assets={assets} modules={modules} seams={seams}
                    onCancel={() => setOpen(false)}
                    onQueued={() => { setOpen(false); onChanged(); }} />
      )}
      {err && <div className="rm-warn"><AlertTriangle size={11} /> {err}</div>}

      {confirmDel && createPortal(
        <ModalShell z={150} width={440} tone="danger" icon={<Trash2 size={15} />}
                    title="Delete reference module" context={confirmDel.label ?? confirmDel.name}
                    onClose={() => setConfirmDel(null)}>
          <div className="ws-modal-body" style={{ fontSize: 13.5, lineHeight: 1.55 }}>
            Renders stop applying it at once. Its file and preview go to the recycle
            bin — restorable there, and purged only when you empty it. The sheets it
            was built from are not touched.
          </div>
          <div className="ws-modal-foot">
            <span className="sum" />
            <button className="ws-ghost" autoFocus onClick={() => setConfirmDel(null)}>Cancel</button>
            <button className="ws-primary danger" disabled={busy === confirmDel.name}
                    onClick={() => remove(confirmDel)}>
              {busy === confirmDel.name ? <Loader2 size={13} className="ns-spin" /> : <Trash2 size={13} />} Delete
            </button>
          </div>
        </ModalShell>, document.body)}
    </div>
  );
}

function CreateFlow({ entry, links, assets, modules, seams, onCancel, onQueued }: {
  entry: BibleEntry; links: BibleAsset[]; assets: Map<string, Asset>; modules: RefModule[];
  seams: RefModSeams; onCancel: () => void; onQueued: () => void;
}) {
  const url = seams.urlOf ?? mediaUrl;
  const roles = useMemo(() => Object.fromEntries(links.map((l) => [l.asset_id, l.role])), [links]);
  const candidates = useMemo(() => {
    const seen = new Set<string>();
    return links.filter((l) => Number(l.slot ?? 0) < 90 && assets.get(l.asset_id)?.kind === "image")
      .filter((l) => (seen.has(l.asset_id) ? false : (seen.add(l.asset_id), true)));
  }, [links, assets]);
  const [picked, setPicked] = useState<string[]>(() =>
    defaultSources(entry.kind, links.map((l) => ({ role: l.role, asset_id: l.asset_id, slot: l.slot })))
      .map((r) => r.asset_id).filter((id) => assets.get(id)?.kind === "image").slice(0, 4));
  const base = entry.name.split(" — ")[0].trim();
  const [name, setName] = useState(modules.some((m) => m.label === base) ? `${base} v${modules.length + 1}` : base);
  const [mode, setMode] = useState<RefModMode>("full");
  const [res, setRes] = useState(DEFAULT_RESOLUTION);
  const [allowSheets, setAllowSheets] = useState(false);
  const [queueing, setQueueing] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const chosen = picked.map((id) => assets.get(id)).filter(Boolean) as Asset[];
  const v = validateSources(chosen, {
    projectId: entry.project_id ?? null, mode, refResolution: res, roles, allowSheets,
  });
  const clash = modules.find((m) => m.label === name.trim() || slug(m.label ?? "") === slug(name));

  const create = async () => {
    setQueueing(true); setErr(null);
    try {
      await (seams.enqueue ?? enqueueJob)({
        kind: "refmod_create", lane: "gpu", model_id: "h3-refmod",
        project_id: entry.project_id ?? undefined,
        payload: {
          label: `${base} · reference module`, entry_id: entry.id, asset_ids: picked,
          name: name.trim(), mode, ref_resolution: res, allow_sheets: allowSheets,
        },
      });
      onQueued();
    } catch (e) { setErr(String((e as Error).message ?? e)); } finally { setQueueing(false); }
  };

  return (
    <div className="rm-flow">
      <div className="rm-step"><span>1</span> Pictures — the views to stack, in order (the first carries the most weight)</div>
      <div className="rm-grid">
        {candidates.map((l) => {
          const a = assets.get(l.asset_id)!;
          const i = picked.indexOf(l.asset_id);
          const sheet = SHEET_ROLES.includes(l.role);
          return (
            <button key={l.asset_id} className={`rm-cand${i >= 0 ? " sel" : ""}${sheet ? " rm-isgrid" : ""}`}
                    title={sheet ? `${l.role}: a grid of views — off unless you allow sheets` : `${l.role} · ${a.width ?? "?"}x${a.height ?? "?"}`}
                    onClick={() => setPicked((p) => (i >= 0 ? p.filter((x) => x !== l.asset_id) : [...p, l.asset_id]))}>
              <img src={url(a.b2_key) ?? undefined} alt={l.role} />
              <span className="rm-role">{l.role}</span>
              {i >= 0 && <span className="rm-idx">{i + 1}</span>}
            </button>
          );
        })}
        {!candidates.length && <div className="rm-empty">This entry has no sheets yet — draw them first.</div>}
      </div>

      <div className="rm-step"><span>2</span> Name and mode</div>
      <div className="rm-opts">
        <input className="ws-input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        <div className="rm-seg">
          {(Object.keys(MODES) as RefModMode[]).map((m) => (
            <button key={m} className={mode === m ? "on" : ""} onClick={() => setMode(m)}>
              {m === "full" ? "Full · identity" : "Compressed · look"}
            </button>
          ))}
        </div>
        <select className="ws-input" value={res} onChange={(e) => setRes(Number(e.target.value))}
                disabled={mode === "compressed"} title="Short edge each picture is encoded at">
          {RESOLUTIONS.map((r) => <option key={r} value={r}>{r}px</option>)}
        </select>
        <label className="rm-toggle"><input type="checkbox" checked={allowSheets}
               onChange={(e) => setAllowSheets(e.target.checked)} /> allow sheets</label>
      </div>

      <div className="rm-step"><span>3</span> Cost</div>
      <div className="rm-budget">
        <div className="rm-bar"><i style={{ width: `${Math.min(100, (v.tokens / MAX_TOKENS) * 100)}%` }}
                                   className={v.tokens > MAX_TOKENS ? "over" : ""} /></div>
        <span className="mono">{v.tokens} / {MAX_TOKENS} reference tokens per render</span>
      </div>
      {v.problems.map((p) => <div key={p} className="rm-bad"><X size={11} /> {p}</div>)}
      {v.warnings.map((w) => <div key={w} className="rm-warn"><AlertTriangle size={11} /> {w}</div>)}
      {clash && <div className="rm-warn"><AlertTriangle size={11} /> "{clash.label}" exists — creating replaces it</div>}
      {err && <div className="rm-bad"><X size={11} /> {err}</div>}

      <div className="rm-foot">
        <span className="rm-sub">Built on the render box (~1 min), then shown here with a preview of what H3 attends to.</span>
        <button className="ws-ghost" onClick={onCancel}>Cancel</button>
        <button className="ws-primary" disabled={!v.ok || !name.trim() || queueing} onClick={create}>
          {queueing ? <Loader2 size={13} className="ns-spin" /> : <Check size={13} />} Create module
        </button>
      </div>
    </div>
  );
}
