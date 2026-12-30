// H3 reference modules on a bible sheet — the guided flow (COSTU-25), drawn as
// the board's "Reference module" card and "New reference module" dialog.
//
// A module is this entry's sheets (face, body, profile…) encoded ONCE through
// the H3 video VAE into a single portable file, applied at render time as extra
// reference tokens: identity from several angles without spending several of a
// block's nine picture slots. It replaces the manual graph editing the pack's
// own guide asks for (drop a file in models/refmods, wire a loader and an apply
// node) with one dialog: pick the pictures, name it, see what it costs, build —
// then a preview of what H3 will actually attend to.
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
import {
  AlertTriangle, Check, Eye, EyeOff, Layers, Loader2, Plus, RefreshCw, Trash2, X,
} from "lucide-react";
import ModalShell from "./ModalShell";
import { QsDialog } from "./BibleVoiceClip";
import { supabase, mediaUrl } from "../../lib/supabase";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { saveEntry } from "../../lib/db/director";
import { cancelJob, enqueueJob } from "../../lib/db/jobs";
import { trashAssets } from "../../lib/db/assets";
import { planeIsLocal } from "../../lib/planeRouter";
import { sheetFor } from "../../lib/bibleSheet";
import { useLocalEngine } from "../../hooks/useLocalEngine";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import {
  DEFAULT_RESOLUTION, MAX_TOKENS, SHEET_ROLES, defaultSources, missingHere, slug, validateSources,
  withModule, type RefModMode, type RefModule,
} from "../../lib/refmods";
import type { Asset, BibleAsset, BibleEntry } from "../../lib/db/types";
import "../../styles/qs-tools.css";
import "../../styles/qs-tools-cast.css";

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

/** He, she or they — read off the entry the way the rest of the sheet reads it,
 *  falling back to the neutral when nothing says. */
const pronoun = (entry: BibleEntry): "her" | "his" | "their" | "its" => {
  if (entry.kind !== "character") return "its";
  const d = (entry.doc ?? {}) as Record<string, unknown>;
  const p = String(d.pronouns ?? d.pronoun ?? "").toLowerCase();
  return p.startsWith("she") ? "her" : p.startsWith("he") ? "his" : "their";
};

export default function BibleRefMods({ entry, links, assets, onChanged, seams = {}, heading = false }: {
  entry: BibleEntry;
  links: BibleAsset[];
  assets: Map<string, Asset>;
  onChanged: () => void;
  seams?: RefModSeams;
  /** draw the "Reference module · For H3 shots" heading (a caller with its own leaves it off) */
  heading?: boolean;
}) {
  const url = seams.urlOf ?? mediaUrl;
  const doc = (entry.doc ?? {}) as Record<string, unknown>;
  const modules = ((doc.refmods as RefModule[] | undefined) ?? []).filter((m) => m?.name);
  const [open, setOpen] = useState<null | { from?: RefModule }>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<RefModule | null>(null);
  const [showPrev, setShowPrev] = useState<string | null>(null);
  const [hold, setHold] = useState<Record<string, number>>({});
  // A project on this computer builds here, so what can be missing is on this
  // computer too. A cloud project builds on Studio Cloud and is never blocked.
  const local = planeIsLocal();
  const engine = useLocalEngine();
  const missing = local ? missingHere(engine.status) : null;
  const openModal = useWorkspaceStore((s) => s.openModal);
  const base = entry.name.split(" — ")[0].trim();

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

  const head = heading && (
    <div className="qs-rmhead">
      <h3>Reference module{modules.length > 1 ? "s" : ""}</h3>
      <span>For H3 shots</span>
    </div>
  );

  return (
    <div className="qs-rm">
      {head}

      {modules.length === 0 && !running && (
        <div className="qs-rmcard">
          <div className="qs-rmtop">
            <span className="ic"><Layers size={16} /></span>
            <span className="nm">No module yet</span>
          </div>
          <p className="qs-cap">
            A module packs {base}'s sheets into one file. H3 shots with {pronoun(entry) === "its" ? "it" : base} use
            it and keep their picture slots free for the place and props.
          </p>
          <div className="qs-rmacts">
            <button type="button" className="qs-btn sm" disabled={!!missing} title={missing ?? undefined}
                    onClick={() => { setOpen({}); setErr(null); }}>
              <Plus size={14} />New module
            </button>
          </div>
        </div>
      )}

      {modules.map((m) => {
        const file = m.asset_id ? assets.get(m.asset_id) : undefined;
        const strength = hold[m.name] ?? m.strength ?? 1;
        const views = m.frames ?? m.sources?.length ?? 0;
        const facts = [
          m.mode === "compressed" ? "Look only" : "Full identity",
          views ? `${views} view${views === 1 ? "" : "s"}` : null,
          m.tokens ? `${m.tokens.toLocaleString()} tokens` : null,
          m.bytes ? `${Math.round(m.bytes / 1024).toLocaleString()} KB` : null,
          m.seconds ? `built in ${Math.round(m.seconds)} s` : null,
        ].filter(Boolean).join(" · ");
        return (
          <div key={m.name} className={"qs-rmcard" + (m.active ? "" : " idle")}>
            <div className="qs-rmtop">
              <span className="ic"><Layers size={16} /></span>
              <span className="nm">
                <span className="t">{m.label ?? m.name}</span>
                <span className="sub">{views ? `${views} sheet${views === 1 ? "" : "s"} packed into one file, for H3 shots` : "Packed into one file, for H3 shots"}</span>
              </span>
              <button type="button" role="switch" className="qs-switch" aria-checked={!!m.active}
                      aria-label={m.active ? "Stop using this module in renders" : "Use this module in renders"}
                      title={m.active ? "Used in every H3 render that stages this entry" : "Switched off: renders ignore it"}
                      disabled={busy === m.name} onClick={() => void toggle(m, { active: !m.active })} />
            </div>
            <p className="qs-cap">
              {m.active
                ? `${views > 1 ? `${base}'s sheets` : "The sheet"} packed into one file. Shots with ${base} use it and keep their picture slots free.`
                : `Switched off. Turn it on and shots with ${base} use it, keeping their picture slots free.`}
              <span className="facts" title={facts}> {facts}.</span>
            </p>
            {showPrev === m.name && m.preview_key && (
              <img className="qs-rmprev" src={url(m.preview_key) ?? undefined} alt={`${m.label ?? m.name} as H3 sees it`} />
            )}
            <label className="qs-rmhold">
              <span>Hold</span>
              <input type="range" className="qs-range" min={0.5} max={1} step={0.05}
                     value={strength} disabled={busy === m.name}
                     aria-label="How strongly the module is held"
                     style={{ ["--p" as string]: `${((strength - 0.5) / 0.5) * 100}%` }}
                     onChange={(e) => setHold((h) => ({ ...h, [m.name]: Number(e.target.value) }))}
                     onPointerUp={() => { if (hold[m.name] != null) void toggle(m, { strength: hold[m.name] }); }}
                     onKeyUp={() => { if (hold[m.name] != null) void toggle(m, { strength: hold[m.name] }); }} />
              <b>{strength.toFixed(strength === 1 || strength === 0.5 ? 1 : 2)}</b>
            </label>
            {file && file.deleted_at && (
              <div className="qs-rmwarn bad"><AlertTriangle size={13} />Its file is in the bin. A render that uses it fails until it is restored or rebuilt.</div>
            )}
            <div className="qs-rmacts">
              <button type="button" className="qs-btn sm" disabled={!!missing || !!running}
                      title={missing ? missing : running ? "A module is already building" : "Pick the sheets again and build it over this one"}
                      onClick={() => { setOpen({ from: m }); setErr(null); }}>
                <RefreshCw size={14} />Rebuild
              </button>
              <button type="button" className="qs-btn sm" disabled={!!missing || !!running}
                      title={missing ?? undefined}
                      onClick={() => { setOpen({}); setErr(null); }}>
                <Plus size={14} />New module
              </button>
              {m.preview_key && (
                <button type="button" className="qs-ico sm" aria-pressed={showPrev === m.name}
                        title={showPrev === m.name ? "Hide what H3 attends to" : "Show what H3 attends to"}
                        aria-label={showPrev === m.name ? "Hide preview" : "Show preview"}
                        onClick={() => setShowPrev((p) => (p === m.name ? null : m.name))}>
                  {showPrev === m.name ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              )}
              <span className="sp" />
              <button type="button" className="qs-ico sm" title="Delete module" aria-label="Delete module"
                      disabled={busy === m.name} onClick={() => setConfirmDel(m)}>
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        );
      })}

      {missing && (
        <div className="qs-rmwarn">
          <AlertTriangle size={13} />
          <span>{missing}</span>
          <button type="button" className="qs-btn sm" onClick={() => openModal({ kind: "engine" })}>Engine window</button>
        </div>
      )}

      {running && (
        <div className="qs-rmcard">
          <div className="qs-rmjob">
            <Loader2 size={14} className="ns-spin" />
            <span>{running.progress_note || (running.status === "queued" ? "Waiting for the engine on this computer" : "Building")}</span>
            <span className="num">{Math.round((running.progress ?? 0) * 100)}%</span>
            <button type="button" className="qs-btn sm" onClick={() => void cancelJob(running.id)}>Cancel</button>
          </div>
          <span className="qs-rmbar"><i style={{ transform: `scaleX(${Math.max(0.03, running.progress ?? 0)})` }} /></span>
        </div>
      )}
      {!running && lastFail && !open && (
        <div className="qs-rmwarn bad">
          <AlertTriangle size={13} />The last build failed: {String(lastFail.error_msg ?? "").slice(0, 240)}
        </div>
      )}

      {open && (
        <CreateFlow entry={entry} links={links} assets={assets} modules={modules} seams={seams}
                    from={open.from}
                    onCancel={() => setOpen(null)}
                    onQueued={() => { setOpen(null); onChanged(); }} />
      )}
      {err && <div className="qs-rmwarn bad"><AlertTriangle size={13} />{err}</div>}

      {confirmDel && createPortal(
        <ModalShell z={150} width={440} tone="danger" icon={<Trash2 size={15} />}
                    title="Delete reference module" context={confirmDel.label ?? confirmDel.name}
                    onClose={() => setConfirmDel(null)}>
          <div className="ws-modal-body" style={{ fontSize: 14, lineHeight: 1.55 }}>
            Renders stop applying it at once. Its file and preview go to the recycle
            bin, restorable there and purged only when you empty it. The sheets it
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

/** "New reference module" (board "RefMod"). With `from`, the same dialog
 *  rebuilds an existing module: its sheets, name and settings come back
 *  picked, and building writes over it. */
function CreateFlow({ entry, links, assets, modules, seams, from, onCancel, onQueued }: {
  entry: BibleEntry; links: BibleAsset[]; assets: Map<string, Asset>; modules: RefModule[];
  seams: RefModSeams; from?: RefModule; onCancel: () => void; onQueued: () => void;
}) {
  const url = seams.urlOf ?? mediaUrl;
  const sheet = sheetFor(entry.kind);
  const roleWord = (role: string) => (sheet.roles.find((r) => r.id === role)?.label
    ?? role.replace(/_/g, " ")).replace(/^./, (c) => c.toUpperCase());
  const roles = useMemo(() => Object.fromEntries(links.map((l) => [l.asset_id, l.role])), [links]);
  const candidates = useMemo(() => {
    const seen = new Set<string>();
    return links.filter((l) => Number(l.slot ?? 0) < 90 && assets.get(l.asset_id)?.kind === "image")
      .filter((l) => (seen.has(l.asset_id) ? false : (seen.add(l.asset_id), true)));
  }, [links, assets]);
  const [picked, setPicked] = useState<string[]>(() =>
    (from?.sources?.length ? from.sources
      : defaultSources(entry.kind, links.map((l) => ({ role: l.role, asset_id: l.asset_id, slot: l.slot })))
          .map((r) => r.asset_id))
      .filter((id) => assets.get(id)?.kind === "image").slice(0, 4));
  const base = entry.name.split(" — ")[0].trim();
  const [name, setName] = useState(from ? (from.label ?? from.name)
    : modules.some((m) => m.label === `${base}, full identity`) ? `${base}, full identity v${modules.length + 1}`
    : `${base}, full identity`);
  const [nameTouched, setNameTouched] = useState(!!from);
  const [mode, setMode] = useState<RefModMode>(from?.mode ?? "full");
  const [res, setRes] = useState(from?.ref_resolution ?? DEFAULT_RESOLUTION);
  const [allowSheets, setAllowSheets] = useState(() =>
    (from?.sources ?? []).some((id) => SHEET_ROLES.includes(roles[id] ?? "")));
  const [queueing, setQueueing] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const chosen = picked.map((id) => assets.get(id)).filter(Boolean) as Asset[];
  const v = validateSources(chosen, {
    projectId: entry.project_id ?? null, mode, refResolution: res, roles, allowSheets,
  });
  const clash = !from && modules.find((m) => m.label === name.trim() || slug(m.label ?? "") === slug(name));
  const pr = pronoun(entry);

  // A name that still says what the default said follows the choice it names.
  const pickMode = (m: RefModMode) => {
    setMode(m);
    if (!nameTouched) setName(`${base}, ${m === "full" ? "full identity" : "look only"}`);
  };

  const create = async () => {
    setQueueing(true); setErr(null);
    try {
      await (seams.enqueue ?? enqueueJob)({
        kind: "refmod_create", lane: planeIsLocal() ? "local" : "gpu", model_id: "h3-refmod",
        project_id: entry.project_id ?? undefined,
        payload: {
          label: `${base} · reference module`, entry_id: entry.id, asset_ids: picked,
          name: name.trim(), mode, ref_resolution: res, allow_sheets: allowSheets,
          // A rebuild keeps the switch it had; a new module starts off.
          ...(from?.active ? { activate: true } : {}),
        },
      });
      onQueued();
    } catch (e) { setErr(String((e as Error).message ?? e)); } finally { setQueueing(false); }
  };

  const tile = (l: BibleAsset, wide: boolean) => {
    const a = assets.get(l.asset_id)!;
    const i = picked.indexOf(l.asset_id);
    const grid = SHEET_ROLES.includes(l.role);
    const sub = grid
      ? (allowSheets ? "A grid of views. Allowed below." : "A grid of views. Allow it below to use it.")
      : a.width && a.height ? `${a.width} by ${a.height}` : roleWord(l.role);
    return (
      <button key={l.asset_id} type="button" role="checkbox" aria-checked={i >= 0}
              className={"qs-rmpick" + (wide ? " wide" : "")}
              title={i >= 0 ? `Picked ${i + 1}${["st", "nd", "rd"][i] ?? "th"}. The first picked carries the most weight.` : "Pack this sheet into the module"}
              onClick={() => setPicked((p) => (i >= 0 ? p.filter((x) => x !== l.asset_id) : [...p, l.asset_id]))}>
        <img src={url(a.b2_key) ?? undefined} alt="" />
        <span className="box">{i >= 0 && <Check size={13} strokeWidth={2.4} />}</span>
        <span className="n">{roleWord(l.role)}</span>
        <span className={"d" + (grid && !allowSheets && i >= 0 ? " warn" : "")}>{sub}</span>
      </button>
    );
  };
  const square = candidates.filter((l) => !SHEET_ROLES.includes(l.role));
  const wide = candidates.filter((l) => SHEET_ROLES.includes(l.role));
  const over = v.tokens > MAX_TOKENS;

  return (
    <QsDialog label={from ? "Rebuild reference module" : "New reference module"} width={900}
              className="qs-rmdlg" onClose={onCancel}>
      <div className="qs-rmleft">
        <div>
          <h2 className="qs-dtitle">{from ? "Rebuild reference module" : "New reference module"}</h2>
          <span className="qs-dsub">For {base}. Pick the sheets to pack into it.</span>
        </div>
        {square.length > 0 && <div className="qs-rmgrid">{square.map((l) => tile(l, false))}</div>}
        {wide.length > 0 && <div className="qs-rmwide">{wide.map((l) => tile(l, true))}</div>}
        {!candidates.length && (
          <div className="qs-note"><AlertTriangle size={15} /><span>This entry has no sheets yet. Draw them first.</span></div>
        )}
      </div>

      <div className="qs-rmright">
        <div className="qs-rmclose">
          <button type="button" className="qs-ico" aria-label="Close" onClick={onCancel}><X size={14} /></button>
        </div>
        <label className="qs-field">Name
          <input className="qs-box" value={name} maxLength={80}
                 onChange={(e) => { setName(e.target.value); setNameTouched(true); }} />
        </label>
        <div className="qs-field">What it holds
          <div className="qs-seg" role="group" aria-label="What it holds"
               style={{ gridTemplateColumns: "repeat(2, minmax(0, 1fr))" }}>
            <button type="button" aria-pressed={mode === "full"} onClick={() => pickMode("full")}>Full identity</button>
            <button type="button" aria-pressed={mode === "compressed"} onClick={() => pickMode("compressed")}>Look only</button>
          </div>
          <span className="qs-cap">
            Full identity keeps {pr === "its" ? "its shape and surfaces" : `${pr} face, build and clothes`}. Look only keeps the drawing style and is smaller.
          </span>
        </div>
        <div className="qs-field">Detail
          <div className="qs-seg" role="group" aria-label="Detail"
               style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
            {RESOLUTIONS.map((r) => (
              <button key={r} type="button" aria-pressed={res === r} disabled={mode === "compressed"}
                      title={mode === "compressed" ? "Look only is encoded at its own size" : `Each sheet is encoded at ${r} on its short side`}
                      onClick={() => setRes(r)}>{r}</button>
            ))}
          </div>
        </div>
        <label className="qs-rmswitch">
          <span>Allow sheets that are a grid of views</span>
          <button type="button" role="switch" className="qs-switch" aria-checked={allowSheets}
                  aria-label="Allow sheets that are a grid of views"
                  onClick={() => setAllowSheets((a) => !a)} />
        </label>
        <div className="qs-rmbudget" title="Reference tokens every render that uses the module spends">
          <span className="qs-rmtrack"><i className={over ? "over" : ""} style={{ transform: `scaleX(${Math.min(1, v.tokens / MAX_TOKENS)})` }} /></span>
          <span className={"qs-cap num" + (over ? " bad" : "")}>
            {v.tokens.toLocaleString()} of {MAX_TOKENS.toLocaleString()} reference tokens per shot
          </span>
        </div>
        {v.problems.map((p) => <div key={p} className="qs-note bad"><X size={15} /><span>{p}</span></div>)}
        {v.warnings.map((w) => <div key={w} className="qs-note warn"><AlertTriangle size={15} /><span>{w}</span></div>)}
        {clash && <div className="qs-note warn"><AlertTriangle size={15} /><span>"{clash.label}" exists. Building replaces it.</span></div>}
        <div className="qs-note">
          <Layers size={15} />
          <span>
            Packed once on this computer. After that, MiniMax H3 shots with {base} use the module and keep
            their picture slots free for the place and props. {from ? "Its switch stays as it is, and Hold goes back to 1.0." : "It starts switched off."}
          </span>
        </div>
        {err && <div className="qs-note bad"><X size={15} /><span>{err}</span></div>}
        <span className="sp" />
        <div className="qs-dfoot">
          <span className="qs-cap num">{picked.length} sheet{picked.length === 1 ? "" : "s"} selected</span>
          <button type="button" className="qs-btn" onClick={onCancel}>Cancel</button>
          <button type="button" className="qs-btn primary" disabled={!v.ok || !name.trim() || queueing} onClick={() => void create()}>
            {queueing ? <Loader2 size={14} className="ns-spin" /> : <Layers size={14} />}
            {from ? "Rebuild module" : "Build module"}
          </button>
        </div>
      </div>
    </QsDialog>
  );
}
