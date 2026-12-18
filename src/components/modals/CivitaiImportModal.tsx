// The community hub (Civitai): search, import, and — the part that matters —
// the REPORT on what was imported.
//
// WHY THE REPORT IS THE FEATURE. Importing a graph is a two-line operation;
// the reason this screen exists is that a downloaded ComfyUI workflow is
// almost never runnable here as-is. It was authored against someone else's
// node packs, someone else's filenames, and often their local Ollama. Every
// one of those failures is silent at import time and expensive at render time
// — a job that dies on the pod minutes later, naming a node the user never
// saw. So conversion warnings, the tagged slots, the missing classes and the
// missing files are all shown BEFORE anything is stored, and the row is saved
// as 'draft' regardless: only a render makes a workflow 'ready'.
//
// SEARCH AND IMPORT HAVE DIFFERENT REQUIREMENTS, and the screen says so up
// front rather than at the point of failure. Search is anonymous and works
// everywhere. Downloads need an API token in every case — Civitai answers a
// tokenless download with 200 and its own HTML page (measured: three
// "Public"-availability workflows all returned 9,685 bytes of text/html), so a
// client that trusts the status code stores a web page as a workflow. The
// paste/drop view is therefore not a fallback, it is the path that always
// works.
//
// ONE DIALOG, FOUR VIEWS. The grid, one model in full, the paste box and the
// import report all live in the same frame (the redesign's "Community hub"),
// so a result never opens behind the thing that produced it.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle, Check, ChevronDown, ChevronLeft, Clipboard, Cloud, Download, ExternalLink, FileJson, Film,
  KeyRound, Laptop, Loader2, RotateCcw, Search, Trash2, Upload, Workflow as WorkflowIcon, Wand2, X,
} from "lucide-react";
import ModalShell from "./ModalShell";
import CivitaiDetailModal, { num } from "./CivitaiDetailModal";
import CompatPanel, { gb } from "./CompatPanel";
import Dropdown from "../ui/Dropdown";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import {
  canDownload, explicit, fetchWorkflowGraphs, firstPreview, getToken, isVideo,
  mediaUrl, searchCivitai, setToken, workflowFile,
  type CivitaiModel, type CivitaiType, type CivitaiVersion, type WorkflowCandidate,
} from "../../lib/civitai";
import { isDesktop, openExternal } from "../../lib/desktop";
import { DEFAULT_COMFY, editInComfy, filesFromObjectInfo, getObjectInfo, pingComfy } from "../../lib/comfyLocal";
import { importWorkflow, loadWorkflows, type CustomWorkflow } from "../../lib/db/customWorkflows";
import {
  detectSlots, toApiGraph, validateGraph,
  type ApiGraph, type ObjectInfo, type SlotMap, type ValidationIssue,
} from "../../lib/workflowAdapter";
import { analyseGraph, compatEnv, type CompatReport } from "../../lib/compat";
import {
  HUB_PERIODS, HUB_SORTS, baseChips, filterSummary, loadHubFilters, saveHubFilters,
  searchFilterOpts, type BaseChip, type HubFilters, type HubPeriod, type HubSort,
} from "../../lib/hubBrowse";
import {
  allLocalLoras, familyForBaseModel, forgetLocalLora, hintFor, installedRows, updateLocalLora,
  type InstalledState,
} from "../../lib/localLoras";
import { useLocalEngine } from "../../hooks/useLocalEngine";
import { RepairRows, useWorkflowRepair, type WorkflowRepair } from "../shell/WorkflowRepairPanel";
import "../../styles/qs-hub.css";

type Tab = "workflows" | "loras" | "models" | "installed";
type View = "grid" | "paste";

const TABS: { id: Tab; label: string; types?: CivitaiType[]; desktop?: true; search: string }[] = [
  // Civitai files workflows under `Workflows`, NOT `Other` — searching Other
  // returns none of them.
  { id: "workflows", label: "Workflows", types: ["Workflows"], search: "Search workflows" },
  { id: "loras", label: "Style add-ons", types: ["LORA"], search: "Search style add-ons" },
  { id: "models", label: "Models", types: ["Checkpoint", "Upscaler"], search: "Search models and upscalers" },
  // What this machine already has from the hub. Desktop only: the registry and
  // the files it describes are on this disk.
  { id: "installed", label: "On this computer", desktop: true, search: "" },
];

const SORT_WORDS: Record<HubSort, string> = {
  "Most Downloaded": "Most used", "Highest Rated": "Highest rated", Newest: "Newest",
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/* ── a result card ──────────────────────────────────────────────────────── */

/**
 * The preview on these model types is usually a VIDEO — every showcase item on
 * the top MiniMax H3 workflows is an .mp4 — so a card that renders only stills
 * shows a grey placeholder for most of a search, which is what this grid did.
 *
 * It is still an <img>: `mediaUrl(…, "card")` asks the CDN for a video's
 * poster frame. Playing them here would mean up to 24 previews of a median
 * several MB each (one measured 161MB), for a decision that is made in the
 * detail view anyway.
 */
function ResultCard({ m, onOpen, chips, kind, inLibrary }: {
  m: CivitaiModel; onOpen: () => void; chips: BaseChip[]; kind: Tab; inLibrary: boolean;
}) {
  const media = firstPreview(m);
  const blur = media ? explicit(media.nsfwLevel, m.nsfw) : false;
  // Which of this app's models the NEWEST version was made for. Only a
  // confident mapping is shown; an unmapped tag is left to the detail view.
  const base = m.modelVersions?.[0]?.baseModel ?? null;
  const fam = familyForBaseModel(base);
  const fit = fam ? chips.find((c) => c.familyId === fam) ?? null : null;
  const what = kind === "workflows" ? "Workflow" : kind === "loras" ? "Style add-on" : m.type === "Upscaler" ? "Upscaler" : "Model";

  // One chip, the most useful thing known: already yours, then whether the
  // model it is made for is on this computer.
  const chip = inLibrary
    ? <span className="qh-chip acc"><Check size={12} strokeWidth={2} />In your library</span>
    : fit?.installed
      ? <span className="qh-chip ok"
              title={kind === "workflows"
                ? "Made for a model on this computer. A workflow can still need a node pack — open it to check."
                : "Made for a model on this computer"}>
          <Laptop size={12} strokeWidth={1.75} />
          {kind === "workflows" ? "Model on this computer" : "Runs on this computer"}
        </span>
      : fit
        ? <span className="qh-chip" title="Made for a model this app installs, not on this computer yet">
            <Download size={12} strokeWidth={1.75} />For {fit.name}
          </span>
        : null;

  return (
    <button onClick={onOpen} className="qh-card">
      <span className="qh-card-media">
        {/* A model card's preview is user-uploaded media from a public site: it
            is shown, never trusted, and nothing on this card is clickable
            except the card itself. */}
        {media ? (
          <>
            <img src={mediaUrl(media, "card")} alt="" loading="lazy" referrerPolicy="no-referrer"
                 className={blur ? "qh-blur" : undefined} />
            {isVideo(media) && <span className="vid"><Film size={10} /> Video</span>}
          </>
        ) : <span className="ph"><WorkflowIcon size={20} strokeWidth={1.5} /></span>}
      </span>
      <span className="qh-card-body">
        <span className="qh-card-name">{m.name}</span>
        <span className="qh-card-sub">
          {what}{base ? `, ${base}` : ""} · {m.creator?.username ?? "unknown"}
        </span>
        <span className="qh-card-row">
          {chip}
          {m.nsfw && <span className="qh-chip bad">Explicit</span>}
          <span className="stat mono num" title="Downloads, then thumbs up">
            ↓ {num(m.stats?.downloadCount)} · ♥ {num(m.stats?.thumbsUpCount)}
          </span>
        </span>
      </span>
    </button>
  );
}

/* ── what this machine already has from the hub ─────────────────────────── */

const STATE_META: Record<InstalledState, { label: string; tone: string }> = {
  problem: { label: "Problem", tone: "bad" },
  refused: { label: "Won't load here", tone: "bad" },
  missing: { label: "Not on disk", tone: "acc" },
  partial: { label: "Partial", tone: "acc" },
  checking: { label: "Checking", tone: "" },
  ready: { label: "Ready", tone: "ok" },
};

/**
 * Every add-on downloaded through the hub, where it stands, and what its
 * author said about using it. The registry is written by the download (before
 * the bytes land) and by the probe that reads each file's header once it does
 * — so a row can be "not on disk" (still downloading, or the download failed)
 * or "checking" (not read yet), and both are said rather than hidden.
 */
function InstalledList({ rows, onChange }: { rows: ReturnType<typeof installedRows>; onChange: () => void }) {
  if (!rows.length) {
    return (
      <div className="qh-empty">
        Nothing downloaded from the hub yet. A style add-on you download lands here, with the
        words it was trained on and what its author says about strength.
      </div>
    );
  }
  return (
    <div className="qh-list">
      {rows.map((r) => {
        const l = r.lora;
        const meta = STATE_META[r.state];
        const modelId = l.source?.startsWith("civitai/") ? l.source.slice(8) : null;
        return (
          <div key={l.filename} className="qh-lrow">
            <div className="b">
              <span className="t1">
                <span>{l.name}</span>
                <span className="qh-chip">{r.familyName}</span>
                <span className={`qh-chip ${meta.tone}`}>{meta.label}</span>
              </span>
              <span className="fn">{l.filename}{r.detail ? ` · ${r.detail}` : ""}</span>
              {r.note && <span className={`qh-note ${meta.tone}`}>{r.note}</span>}
              <span className="t2">{hintFor(l)}</span>
              {l.guide?.author && (
                <span className="t2">The author: “{l.guide.author}”</span>
              )}
            </div>
            <div className="acts">
              {r.state === "problem" && (
                <button className="qh-btn xs"
                        title="Clear the problem; the file is checked again on the next engine poll"
                        onClick={() => { updateLocalLora(l.filename, { problem: undefined }); onChange(); }}>
                  <RotateCcw size={12} strokeWidth={1.75} /> Try again
                </button>
              )}
              {modelId && (
                <button className="qh-btn xs"
                        onClick={() => void openExternal(`https://civitai.com/models/${modelId}`)}>
                  <ExternalLink size={12} strokeWidth={1.75} /> Page
                </button>
              )}
              <button className="qh-btn xs"
                      title="Take it out of the pickers. The file itself stays in models/loras."
                      onClick={() => { forgetLocalLora(l.filename); onChange(); }}>
                <Trash2 size={12} strokeWidth={1.75} /> Forget
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ── the import report ──────────────────────────────────────────────────── */

export interface Report {
  name: string;
  slots: SlotMap;
  issues: ValidationIssue[];
  warnings: { level: string; message: string; node?: string; class_type?: string }[];
  unmapped: string[];
  nodeCount: number;
  /** the converted graph, so a slot can say what it is set to */
  api: ApiGraph;
  /** null until it is stored */
  saved: CustomWorkflow | null;
  /** was an engine reachable to check against */
  checkedAgainst: string | null;
  /** what the graph needs against what this machine has */
  compat: CompatReport;
  /** where it came from, in words ("Imported from Civitai") */
  origin: string;
  /** the model's preview, when it came from the hub */
  thumb?: string | null;
}

/** Plain words for a node, where one is common enough to have a name. The
 *  class name rides along as the row's tooltip for whoever wants it. */
const NODE_WORDS: [RegExp, string][] = [
  [/TextEncode/i, "Text box"], [/^LoadImage|LoadImage$/i, "Picture loader"],
  [/LoadVideo/i, "Video loader"], [/LoadAudio/i, "Sound loader"],
  [/Sampler|KSampler/i, "Sampler"], [/Noise/i, "Noise"],
  [/Latent/i, "Canvas"], [/ImageToVideo|ToVideo/i, "Video setup"],
  [/SaveImage/i, "Saves a picture"], [/VideoCombine|SaveVideo|SaveAnimated|CreateVideo/i, "Saves a video"],
  [/SaveAudio/i, "Saves a sound"], [/PreviewImage/i, "Shows a preview"],
];
const nodeWords = (classType: string) => NODE_WORDS.find(([re]) => re.test(classType))?.[1] ?? classType;

function makesWords(slots: SlotMap): string {
  const outs = (slots.output ?? []).map((o) => o.class_type);
  if (outs.some((c) => /Video|Animated|VHS_/i.test(c))) return "makes video";
  if (outs.some((c) => /Audio/i.test(c))) return "makes sound";
  if (outs.some((c) => /Image/i.test(c))) return "makes pictures";
  return "saves nothing yet";
}

/** The machine this verdict is about, and the env it was computed against. */

export function ImportReportView({ r, onBack, onCloseAll }: {
  r: Report;
  /** back to the hub — "Keep as draft" */
  onBack: () => void;
  /** close the whole dialog (the X) */
  onCloseAll: () => void;
}) {
  const [saved, setSaved] = useState<CustomWorkflow | null>(r.saved);
  if (saved) {
    return <ReportWithRepair r={r} saved={saved} setSaved={setSaved} onBack={onBack} onCloseAll={onCloseAll} />;
  }
  return <ReportBody r={r} saved={null} rep={null} onBack={onBack} onCloseAll={onCloseAll} />;
}

function ReportWithRepair({ r, saved, setSaved, onBack, onCloseAll }: {
  r: Report; saved: CustomWorkflow; setSaved: (w: CustomWorkflow) => void;
  onBack: () => void; onCloseAll: () => void;
}) {
  const rep = useWorkflowRepair(saved, setSaved);
  return <ReportBody r={r} saved={saved} rep={rep} onBack={onBack} onCloseAll={onCloseAll} />;
}

function ReportBody({ r, saved, rep, onBack, onCloseAll }: {
  r: Report; saved: CustomWorkflow | null; rep: WorkflowRepair | null;
  onBack: () => void; onCloseAll: () => void;
}) {
  const ws = useWorkspaceStore();
  const engine = useLocalEngine();
  const [comfyBusy, setComfyBusy] = useState(false);
  const [comfyNote, setComfyNote] = useState<{ bad: boolean; text: string } | null>(null);
  const [hw, setHw] = useState<string | null>(null);

  useEffect(() => {
    if (!isDesktop()) return;
    void import("../../lib/desktop").then(({ detectHardware }) => detectHardware()).then((h) => {
      const g = h?.gpus?.[0];
      if (g) setHw(`${g.name}, ${(g.vram_mb / 1024).toFixed(0)} GB${g.unified ? " shared" : ""}`);
    }).catch(() => {});
  }, []);

  const errors = r.issues.filter((i) => i.level === "error");
  const warns = [...r.issues.filter((i) => i.level === "warn"),
                 ...r.warnings.filter((w) => w.level === "error" || w.level === "warn")];
  const val = (node?: string, input?: string) => {
    const v = node && input ? r.api[node]?.inputs?.[input] : undefined;
    return typeof v === "number" || typeof v === "string" ? v : undefined;
  };
  const step = (s?: { node: string; class_type: string }) =>
    s ? `${nodeWords(s.class_type)} in step ${s.node}` : null;

  // The slots, in the design's order. A slot nothing tagged says what the
  // graph does instead, and is marked rather than hidden.
  const sizeTxt = r.slots.size
    ? (() => {
        const w = val(r.slots.size.node, r.slots.size.width), h = val(r.slots.size.node, r.slots.size.height);
        const len = val(r.slots.size.node, r.slots.size.length);
        return `${w && h ? `${w} by ${h}` : "Width and height"}${len ? `, ${len} frames` : ""}, set in step ${r.slots.size.node}`;
      })()
    : null;
  const slotRows: { k: string; v: string | null; miss: string; bad?: boolean; title?: string }[] = [
    { k: "Prompt", v: step(r.slots.prompt), miss: "Not found. The graph renders its own prompt",
      title: r.slots.prompt && `${r.slots.prompt.class_type} #${r.slots.prompt.node}.${r.slots.prompt.input}` },
    ...(r.slots.negative ? [{ k: "Negative", v: step(r.slots.negative), miss: "" }] : []),
    ...(r.slots.start_frame ? [{ k: "Start picture", v: step(r.slots.start_frame), miss: "" }] : []),
    ...(r.slots.end_frame ? [{ k: "End picture", v: step(r.slots.end_frame), miss: "" }] : []),
    ...(r.slots.refs ? [{ k: "References", v: `${nodeWords(r.slots.refs.class_type)} in step ${r.slots.refs.node}`, miss: "" }] : []),
    { k: "Size", v: sizeTxt, miss: "Not found. The graph's own size renders",
      title: r.slots.size && `${r.slots.size.class_type} #${r.slots.size.node}` },
    { k: "Seed", v: step(r.slots.seed), miss: "Not found" },
    { k: "Result", v: r.slots.output?.length
        ? r.slots.output.map((o) => `${nodeWords(o.class_type)} in step ${o.node}`).join(", ")
        : null,
      miss: "Nothing is saved", bad: true,
      title: r.slots.output?.map((o) => `${o.class_type} #${o.node}`).join(", ") },
  ];

  // THE FIXES, from what was measured: missing node packs, files that are not
  // on this computer, and what the graph itself refuses. The repair engine's
  // proposals sit beneath them as ticks, with Apply as the side's primary.
  const c = r.compat;
  const absent = c.weights.filter((w) => !w.installed);
  const fixCount = c.nodes.missing.length + absent.length + errors.length;

  const nodesTotal = c.nodes.total;
  const nodesMissing = c.nodes.missing.length;
  const nodesChecked = !!r.checkedAgainst;
  const filesChecked = isDesktop() && c.weights.length > 0;
  const vram = c.vram;
  const tooBig = vram && vram.peakMb != null && vram.peakMb > vram.budgetMb * 1.25;
  const tight = vram && vram.peakMb != null && vram.peakMb > vram.budgetMb;

  const openInComfy = async () => {
    if (!saved) return;
    setComfyBusy(true); setComfyNote(null);
    try {
      const res = await editInComfy(saved.name, { ui: saved.ui_graph, api: saved.api_graph });
      setComfyNote({ bad: false, text: res.opened
        ? `Opened in ComfyUI as ${res.file}.`
        : `Saved as ${res.file}. Open ComfyUI's Workflows sidebar (press w) and click it.` });
    } catch (e) {
      setComfyNote({ bad: true, text: String((e as Error)?.message ?? e) });
    } finally { setComfyBusy(false); }
  };

  return (
    <div className="qh qh-dlg qh-rep">
      <header className="qh-rhead">
        {r.thumb
          ? <img className="qh-rthumb" src={r.thumb} alt="" referrerPolicy="no-referrer" />
          : <span className="qh-rthumb"><FileJson size={20} strokeWidth={1.5} /></span>}
        <div className="qh-grow">
          <div className="qh-rtitle">
            <h2>{r.name}</h2>
            <span className="qh-chip line">{saved ? (saved.status === "ready" ? "Ready" : "Draft") : "Not saved"}</span>
          </div>
          <span className="qh-rsub">
            {r.origin}. <span className="num">{r.nodeCount}</span> steps, {makesWords(r.slots)}.
          </span>
        </div>
        <button className="qh-close" aria-label="Close" title="Close (Esc)" onClick={onCloseAll}>
          <X size={16} strokeWidth={1.75} />
        </button>
      </header>

      <div className="qh-rbody">
        <div className="qh-rmain">
          <div>
            <h3 className="qh-h3">What the studio can fill in</h3>
            <span className="qh-note">These are the places your prompt and settings go when you render with it.
              Anything not listed keeps what the author set.</span>
            <div className="qh-slots">
              {slotRows.map((s) => (
                <div key={s.k} className="qh-slot" title={s.title ?? undefined}>
                  <span className={`g ${s.v ? "" : s.bad ? "bad" : "acc"}`}>
                    {s.v ? <Check size={15} strokeWidth={2} /> : <AlertTriangle size={15} strokeWidth={1.75} />}
                  </span>
                  <span className="k">{s.k}</span>
                  <span className={"v" + (s.v ? "" : " miss")}>{s.v ?? s.miss}</span>
                </div>
              ))}
            </div>
          </div>

          {fixCount > 0 && (
            <div className="qh-fixes">
              <h3 className="qh-h3">
                {fixCount} {fixCount === 1 ? "thing" : "things"} to fix before it runs here
              </h3>
              {c.nodes.missing.slice(0, 6).map((m) => (
                <div key={m.class_type} className="qh-callout">
                  <span className="ico"><AlertTriangle size={16} strokeWidth={1.75} /></span>
                  <span className="txt">
                    <span className="t1">A node pack is missing</span>
                    <span className="t2">
                      {m.pack ? `${m.pack}, which provides ${m.class_type}` : `Nothing known provides ${m.class_type}. The author's page usually names the pack.`}
                    </span>
                  </span>
                  {m.url && (
                    <button className="qh-btn sm" onClick={() => void openExternal(m.url!)}>
                      <ExternalLink size={14} strokeWidth={1.75} /> Get the pack
                    </button>
                  )}
                </div>
              ))}
              {c.nodes.missing.length > 6 && <span className="qh-more">and {c.nodes.missing.length - 6} more packs</span>}
              {absent.slice(0, 4).map((w) => (
                <div key={w.name} className="qh-callout">
                  <span className="ico"><AlertTriangle size={16} strokeWidth={1.75} /></span>
                  <span className="txt">
                    <span className="t1">A model file is not on this computer</span>
                    <span className="t2">
                      <span className="mono">{w.name}</span>{w.mb != null ? `, ${gb(w.mb)}` : ""}.
                      {" "}A file swap below can point it at one you have.
                    </span>
                  </span>
                  {isDesktop() && (
                    <button className="qh-btn sm" onClick={() => ws.openModal({ kind: "engine", tab: "models" })}>
                      <Download size={14} strokeWidth={1.75} /> Find it
                    </button>
                  )}
                </div>
              ))}
              {absent.length > 4 && <span className="qh-more">and {absent.length - 4} more files</span>}
              {errors.slice(0, 6).map((i, n) => (
                <div key={n} className="qh-callout">
                  <span className="ico" style={{ color: "var(--bad)" }}><AlertTriangle size={16} strokeWidth={1.75} /></span>
                  <span className="txt">
                    <span className="t1">{i.message}</span>
                    {i.hint && <span className="t2">{i.hint}</span>}
                  </span>
                </div>
              ))}
              {errors.length > 6 && <span className="qh-more">and {errors.length - 6} more</span>}
            </div>
          )}

          {rep && (rep.all.some((x) => x.patch || x.ai) || rep.busy === "scan") && (
            <div className="qh-fixes">
              <h3 className="qh-h3">Changes the studio can make</h3>
              <span className="qh-note">Exact ones are ticked; a guess waits for you.</span>
              <RepairRows rep={rep} onlyPatches />
              {rep.note && <p className="qh-note">{rep.note}</p>}
              {rep.err && <div className="qh-err"><AlertTriangle size={14} />{rep.err}</div>}
            </div>
          )}

          {(warns.length > 0 || r.unmapped.length > 0) && (
            <details className="qh-tech">
              <summary>
                <ChevronDown size={13} strokeWidth={1.75} />
                Technical details: {warns.length} {warns.length === 1 ? "warning" : "warnings"}
                {r.unmapped.length ? `, ${r.unmapped.length} unmapped node ${r.unmapped.length === 1 ? "type" : "types"}` : ""}
              </summary>
              <div className="in">
                {warns.slice(0, 10).map((w, n) => (
                  <div key={n} className="qh-check">
                    <span className="g acc"><AlertTriangle size={13} strokeWidth={1.75} /></span>
                    <span className="b"><span className="t2" style={{ color: "var(--ink2)" }}>{w.message}</span></span>
                  </div>
                ))}
                {warns.length > 10 && <span className="qh-more">and {warns.length - 10} more</span>}
                {r.unmapped.length > 0 && (
                  <>
                    <span className="qh-note">
                      No widget schema was available for these, so their settings fell back to
                      ComfyUI's defaults. Start a local engine and import again to map them exactly.
                    </span>
                    <div className="qh-dchips" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {r.unmapped.map((x) => <span key={x} className="qh-chip acc mono">{x}</span>)}
                    </div>
                  </>
                )}
              </div>
            </details>
          )}

          <details className="qh-tech">
            <summary><ChevronDown size={13} strokeWidth={1.75} /> Every file and step it needs</summary>
            <div className="in"><CompatPanel r={c} compact /></div>
          </details>
        </div>

        <aside className="qh-rside">
          <h3 className="qh-h3">Will this run here?</h3>
          <span className="qh-note">
            {(hw ?? "This computer") + (r.checkedAgainst ? ` · ${r.checkedAgainst}` : " · no engine was reachable")}
          </span>
          <div className="qh-kv">
            <div className="qh-kvrow">
              <span className="k">Steps</span>
              <span className="v">{nodesChecked ? `${nodesTotal - nodesMissing} of ${nodesTotal}` : `${nodesTotal}`}</span>
              <span className={`s ${!nodesChecked ? "" : nodesMissing ? "acc" : "ok"}`}>
                {!nodesChecked ? "Not checked" : nodesMissing ? `${nodesMissing} pack${nodesMissing === 1 ? "" : "s"} missing` : "All here"}
              </span>
            </div>
            <div className="qh-kvrow">
              <span className="k">Files</span>
              <span className="v">
                {filesChecked ? `${c.weights.length - absent.length} of ${c.weights.length}` : `${c.weights.length}`}
              </span>
              <span className={`s ${!filesChecked ? "" : absent.length ? "acc" : "ok"}`}>
                {!filesChecked ? "Not checked" : absent.length ? `${absent.length} to fetch or swap` : "All here"}
              </span>
            </div>
            <div className="qh-kvrow">
              <span className="k">Memory</span>
              <span className="v">{vram?.peakMb != null ? `About ${gb(vram.peakMb)}` : "Unknown"}</span>
              <span className={`s ${!vram || vram.peakMb == null ? "" : tooBig ? "bad" : tight ? "acc" : "ok"}`}>
                {!vram || vram.peakMb == null ? "Not checked" : tooBig ? "Too big" : tight ? "Tight, estimated" : "Fits, estimated"}
              </span>
            </div>
          </div>
          <div className="qh-verdict">
            {c.headline}
          </div>

          <span style={{ flex: 1 }} />
          <p className="qh-note">A workflow stays a draft until its first render succeeds. Then it appears in the composer.</p>
          {comfyNote && <p className={`qh-note ${comfyNote.bad ? "bad" : ""}`}>{comfyNote.text}</p>}
          {rep && rep.chosen.length > 0 ? (
            <button className="qh-btn pri lg wide" disabled={!!rep.busy} onClick={() => void rep.apply()}>
              {rep.busy === "apply" ? <Loader2 size={14} className="ns-spin" /> : <Wand2 size={14} strokeWidth={1.75} />}
              Apply {rep.chosen.length} {rep.chosen.length === 1 ? "fix" : "fixes"}
            </button>
          ) : (
            <button className="qh-btn pri lg wide" onClick={onBack}>
              <Check size={14} strokeWidth={2} /> Done
            </button>
          )}
          {rep?.d?.aiAvailable && (
            <button className="qh-btn wide" disabled={!!rep.busy} onClick={() => void rep.askAi()}>
              {rep.busy === "ai" ? <Loader2 size={14} className="ns-spin" /> : <Wand2 size={14} strokeWidth={1.75} />}
              Ask AI about {rep.d.faults.filter((f) => f.kind === "missing_class").length} unknown node(s)
            </button>
          )}
          <div className="qh-rsplit">
            <button className="qh-btn fill" disabled={!saved || !engine.desktop || !engine.running || comfyBusy}
                    title={!saved ? "Not saved, so there is nothing to open"
                      : !engine.desktop ? "Opening ComfyUI needs the desktop app"
                      : !engine.running ? "Start your engine first. The widget order comes from the running ComfyUI"
                      : "Put it in ComfyUI's own workflow list and open ComfyUI"}
                    onClick={() => void openInComfy()}>
              {comfyBusy ? <Loader2 size={14} className="ns-spin" /> : <ExternalLink size={14} strokeWidth={1.75} />}
              Open in ComfyUI
            </button>
            <button className="qh-btn fill" onClick={onBack}>Keep as draft</button>
          </div>
        </aside>
      </div>
    </div>
  );
}

/* ── the dialog ─────────────────────────────────────────────────────────── */

export default function CivitaiImportModal({ projectId }: { projectId?: string | null }) {
  const ws = useWorkspaceStore();
  const [tab, setTab] = useState<Tab>("workflows");
  const [view, setView] = useState<View>("grid");
  const [q, setQ] = useState("");
  const [items, setItems] = useState<CivitaiModel[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [sel, setSel] = useState<CivitaiModel | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [choices, setChoices] = useState<
    { model: CivitaiModel; version: CivitaiVersion; list: WorkflowCandidate[] } | null>(null);
  const [importing, setImporting] = useState(false);
  const [compat, setCompat] = useState<CompatReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [tokenDraft, setTokenDraft] = useState(getToken() ?? "");
  const [tokenSaved, setTokenSaved] = useState(!!getToken());
  const [tokenOpen, setTokenOpen] = useState(false);
  const [paste, setPaste] = useState("");
  const [pasteName, setPasteName] = useState("");
  const [over, setOver] = useState(false);
  const [engine, setEngine] = useState<{ ok: boolean; label: string } | null>(null);
  const [onlyHere, setOnlyHere] = useState(false);
  const [libIds, setLibIds] = useState<Set<number>>(new Set());
  // Civitai pages results by CURSOR, not offset — `nextCursor` is the token
  // for the next 24, `null` once there are no more. `loadingMore` is display
  // only; the actual reentrancy guard is a ref (below), because a rapidly
  // re-firing IntersectionObserver would otherwise race ahead of a state
  // update that has not committed yet.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const objectInfo = useRef<ObjectInfo | null>(null);
  const abort = useRef<AbortController | null>(null);
  // What `items`/`nextCursor` actually belong to — read by `loadMore`, which
  // fires from an observer with no argument of its own to tell it. `q` alone
  // is not this: the user can edit the search box without pressing Enter, and
  // loading page 2 of what is now a STALE, unsent query is wrong.
  const activeSearch = useRef<{ tabId: Tab; query: string; filters: HubFilters } | null>(null);
  const loadingMoreRef = useRef(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // Sort, period and which models a result is made for. The ref is what
  // `run` reads, so a filter change can search with the value it just set
  // rather than the one the last render committed.
  const [filters, setFiltersState] = useState<HubFilters>(loadHubFilters);
  const filtersRef = useRef(filters);
  // What is on THIS disk: which families to put first in the filter, and the
  // On this computer tab's list. Null on the web and before the first answer.
  const eng = useLocalEngine();
  const have = React.useMemo(
    () => (eng.status ? new Set(eng.status.files ?? []) : null), [eng.status]);
  const chips = React.useMemo(() => baseChips(have), [have]);
  const [regTick, setRegTick] = useState(0);
  const installed = React.useMemo(
    // re-read on every engine poll: the reconcile pass writes the registry
    // (a probe landing, a pack unpacked) and says nothing to this screen
    // eslint-disable-next-line react-hooks/exhaustive-deps
    () => installedRows(allLocalLoras(), have ?? new Set()), [have, regTick]);
  const loraSources = React.useMemo(
    // eslint-disable-next-line react-hooks/exhaustive-deps
    () => new Set(Object.values(allLocalLoras()).map((l) => l.source ?? "")), [regTick, have]);

  // Is a local engine reachable? Its answer changes what an import can check,
  // so it is probed once when the hub opens rather than at import time —
  // finding out after the fact that nothing was verified is the failure this
  // avoids.
  useEffect(() => {
    if (!isDesktop()) { setEngine({ ok: false, label: "No local engine" }); return; }
    pingComfy().then(async (s) => {
      setEngine({ ok: s.reachable, label: s.reachable ? `ComfyUI ${s.version ?? ""} on this computer`.replace("  ", " ") : "No local engine" });
      if (s.reachable) {
        try { objectInfo.current = await getObjectInfo(); } catch { /* import still works */ }
      }
    });
  }, []);

  // Which hub workflows are already imported — "In your library" on a card.
  // A read the user's own RLS scopes; with no session it is simply empty.
  useEffect(() => {
    let live = true;
    void loadWorkflows(projectId ?? null)
      .then((rows) => {
        if (live) setLibIds(new Set(rows.map((w) => w.civitai_model_id).filter((x): x is number => x != null)));
      })
      .catch(() => {});
    return () => { live = false; };
  }, [projectId, report]);

  const run = useCallback(async (tabId: Tab, query: string) => {
    const def = TABS.find((t) => t.id === tabId);
    if (!def?.types) return;
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    const f = filtersRef.current;
    activeSearch.current = { tabId, query, filters: f };
    setBusy(true); setErr(null); setNextCursor(null);
    try {
      const page = await searchCivitai({
        query, types: def.types, ...searchFilterOpts(f), limit: 24,
        token: getToken(), signal: ctl.signal,
      });
      setItems(page.items);
      setNextCursor(page.nextCursor);
      if (!page.items.length) {
        // A filter is the likeliest reason a search came back empty, so say it.
        const narrowed = filterSummary(f, baseChips(null));
        setErr(`Nothing on Civitai${query.trim() ? ` matched "${query.trim()}"` : ""}`
          + `${narrowed ? ` (${narrowed})` : ""}.`);
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setErr(String((e as Error).message || e));
    } finally {
      if (abort.current === ctl) setBusy(false);
    }
  }, []);

  /**
   * Page 2 onward. Shares `abort.current` with `run()` on purpose: starting a
   * NEW search aborts whatever page is still in flight, so a slow "load more"
   * response can never land after a fresh search has already replaced
   * `items` and silently glue unrelated results onto the bottom of it.
   */
  const loadMore = useCallback(async () => {
    const active = activeSearch.current;
    if (!active || !nextCursor || loadingMoreRef.current) return;
    const def = TABS.find((t) => t.id === active.tabId);
    if (!def?.types) return;
    const ctl = abort.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      // Page 2 of the search page 1 came from — its filters too, not whatever
      // the filters say now (that change runs a fresh search of its own).
      const page = await searchCivitai({
        query: active.query, types: def.types, ...searchFilterOpts(active.filters), limit: 24,
        cursor: nextCursor, token: getToken(), signal: ctl?.signal,
      });
      if (abort.current !== ctl) return;
      setItems((prev) => [...prev, ...page.items]);
      setNextCursor(page.nextCursor);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setErr(String((e as Error).message || e));
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [nextCursor]);

  // The scroll container is the body (ref'd below); the sentinel sits right
  // after the grid. Re-subscribing on every `nextCursor` change (rather than
  // one long-lived observer) matches the library grid's own reasoning: a
  // sentinel that stays continuously visible across a re-render reports no
  // NEW intersection on its own, which would silently stop paging on a search
  // short enough to never fill the scrollport.
  useEffect(() => {
    const root = bodyRef.current, sentinel = sentinelRef.current;
    if (!root || !sentinel || !nextCursor) return;
    const io = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) void loadMore();
    }, { root, rootMargin: "500px 0px" });
    io.observe(sentinel);
    return () => io.disconnect();
  }, [nextCursor, loadMore, sel, view, tab]);

  // Open on something rather than an empty grid: the studio's own model is the
  // most likely search and it demonstrates that the hub works.
  useEffect(() => { void run("workflows", "minimax h3"); }, [run]);

  /** Change a filter and search again with it — the box's text, as typed. */
  const setFilters = (patch: Partial<HubFilters>) => {
    const next = { ...filtersRef.current, ...patch };
    filtersRef.current = next;
    setFiltersState(next);
    saveHubFilters(next);
    if (TABS.find((t) => t.id === tab)?.types) void run(tab, q);
  };
  const toggleFamily = (id: string) => {
    const cur = filtersRef.current.families;
    setFilters({ families: cur.includes(id) ? cur.filter((f) => f !== id) : [...cur, id] });
  };

  const store = async (graph: unknown, name: string, meta: Partial<{
    source: CustomWorkflow["source"]; sourceUrl: string; modelId: number; versionId: number; baseModel: string;
    thumb: string | null;
  }> = {}) => {
    setImporting(true); setErr(null);
    try {
      const oi = objectInfo.current ?? undefined;
      const conv = toApiGraph(graph, oi);
      if (!Object.keys(conv.api).length) throw new Error(conv.warnings[0]?.message ?? "not a ComfyUI graph");
      const slots = detectSlots(conv.api);
      const issues = validateGraph(conv.api, slots, oi
        ? { classes: new Set(Object.keys(oi)), files: filesFromObjectInfo(oi) }
        : {});

      const compat = analyseGraph(conv.api, await compatEnv(oi ?? null), slots);

      const res = await importWorkflow({
        name, graph, projectId: projectId ?? null, objectInfo: oi,
        source: meta.source ?? "civitai", sourceUrl: meta.sourceUrl ?? null,
        civitaiModelId: meta.modelId ?? null, civitaiVersionId: meta.versionId ?? null,
        baseModel: meta.baseModel ?? null,
      });
      setReport({
        name, slots, issues, warnings: conv.warnings, unmapped: conv.unmapped, api: conv.api,
        nodeCount: Object.keys(conv.api).length, saved: res.row, compat,
        checkedAgainst: oi ? `${DEFAULT_COMFY} (${Object.keys(oi).length} node classes)` : null,
        origin: meta.source === "paste" ? "Pasted in" : "Imported from Civitai",
        thumb: meta.thumb ?? null,
      });
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally {
      setImporting(false);
    }
  };

  /**
   * A download can hold MORE THAN ONE graph: four of five workflow downloads
   * measured came back as zip archives, and one of those had several .json
   * files in it. When there is a choice the user makes it — picking the
   * biggest, or the first, would silently import the wrong pipeline out of a
   * pack that deliberately ships i2v and t2v side by side.
   */
  const thumbOf = (m: CivitaiModel) => { const p = firstPreview(m); return p ? mediaUrl(p, "card") : null; };
  const importFromCivitai = async (m: CivitaiModel, v: CivitaiVersion) => {
    const f = workflowFile(v);
    if (!f) { setErr("That version has no workflow file or archive attached."); return; }
    setImporting(true); setErr(null);
    try {
      const found = await fetchWorkflowGraphs(f.downloadUrl, getToken());
      if (found.length > 1) {
        setChoices({ model: m, version: v, list: found });
        setImporting(false);
        return;
      }
      await store(found[0].graph, `${m.name} · ${v.name}`, {
        source: "civitai", sourceUrl: `https://civitai.com/models/${m.id}`,
        modelId: m.id, versionId: v.id, baseModel: v.baseModel ?? undefined, thumb: thumbOf(m),
      });
    } catch (e) {
      setErr(String((e as Error).message || e));
      setImporting(false);
    }
  };

  const takeFile = async (file: File) => {
    setErr(null);
    if (!/\.json$/i.test(file.name)) { setErr(`${file.name} is not a .json workflow.`); return; }
    try {
      const text = await file.text();
      setPaste(text);
      setPasteName((n) => n || file.name.replace(/\.json$/i, ""));
      setSel(null); setChoices(null); setReport(null);
      setTab("workflows"); setView("paste");
    } catch (e) {
      setErr(`Could not read ${file.name}: ${String((e as Error).message || e)}`);
    }
  };

  const importPasted = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(paste);
    } catch (e) {
      setErr(`That is not valid JSON: ${String((e as Error).message || e).slice(0, 120)}`);
      return;
    }
    await store(parsed, pasteName.trim() || "Pasted workflow", { source: "paste" });
  };

  /**
   * "Will this run here?" WITHOUT importing.
   *
   * A workflow .json is ~100KB, so the honest way to answer is to fetch the
   * real graph and read it — the alternative would be inferring from the
   * version's `baseModel` tag and the author's prose, which is guessing about
   * the one question the graph answers exactly. Nothing is stored: this is a
   * question, not an import.
   */
  const checkFit = async (m: CivitaiModel, v: CivitaiVersion) => {
    const f = workflowFile(v);
    if (!f) { setErr("That version has no workflow file or archive to inspect."); return; }
    setChecking(true); setErr(null); setCompat(null);
    try {
      const found = await fetchWorkflowGraphs(f.downloadUrl, getToken());
      const oi = objectInfo.current ?? undefined;
      const conv = toApiGraph(found[0].graph, oi);
      if (!Object.keys(conv.api).length) throw new Error("that file is not a ComfyUI graph");
      const api = conv.api;
      const r = analyseGraph(api, await compatEnv(oi ?? null), detectSlots(api));
      // An archive of several graphs is checked on its first; say so rather
      // than implying the verdict covers the pack.
      setCompat(found.length > 1
        ? { ...r, headline: `${r.headline} (checked "${found[0].name}". This download has `
            + `${found.length} graphs and the others may differ.)` }
        : r);
    } catch (e) {
      setErr(String((e as Error).message || e));
    } finally {
      setChecking(false);
    }
  };

  // An import that lands (a report) or forks (a multi-graph archive) replaces
  // the view, so the detail view gets out of the way — otherwise the result of
  // the button you just pressed is somewhere you are not looking.
  useEffect(() => { if (report || choices) setSel(null); }, [report, choices]);

  const gated = !canDownload();
  const tabDef = TABS.find((t) => t.id === tab)!;
  const searchable = !!tabDef.types;

  // "Only what runs here": results made for a model that is on this computer.
  // A filter on the page, not on the search — Civitai has no such notion.
  const fitOf = (m: CivitaiModel) => {
    const fam = familyForBaseModel(m.modelVersions?.[0]?.baseModel);
    return fam ? chips.find((c) => c.familyId === fam) ?? null : null;
  };
  const shownItems = useMemo(
    () => (onlyHere && have ? items.filter((m) => fitOf(m)?.installed) : items),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onlyHere, have, items, chips]);
  const inLibrary = (m: CivitaiModel) =>
    tab === "workflows" ? libIds.has(m.id) : loraSources.has(`civitai/${m.id}`);

  const pickTab = (t: Tab) => {
    setTab(t); setSel(null); setView("grid"); setChoices(null); setErr(null);
    setItems([]); setNextCursor(null);
    if (TABS.find((x) => x.id === t)?.types) void run(t, q || "minimax h3");
    if (t === "installed") setRegTick((n) => n + 1);
  };

  const famLabel = filters.families.length === 0 ? "Made for any model"
    : filters.families.length === 1
      ? `Made for ${chips.find((c) => c.familyId === filters.families[0])?.name ?? filters.families[0]}`
      : `Made for ${filters.families.length} models`;

  if (report) {
    return createPortal(
      <ModalShell icon={null} title={report.name} width={1180} onClose={ws.closeModal}>
        <ImportReportView r={report} onBack={() => setReport(null)} onCloseAll={ws.closeModal} />
      </ModalShell>,
      document.body,
    );
  }

  return createPortal(
    <ModalShell icon={null} title="Community hub" width={1180} onClose={ws.closeModal}>
      <div className="qh qh-dlg qh-hub"
           onDragOver={(e) => { e.preventDefault(); setOver(true); }}
           onDragLeave={() => setOver(false)}
           onDrop={(e) => {
             e.preventDefault(); setOver(false);
             const f = e.dataTransfer.files?.[0];
             if (f) void takeFile(f);
           }}>
        <header className="qh-head">
          <div className="qh-head-titles">
            <h2 className="qh-head-title">Community hub</h2>
            <span className="qh-head-sub">Workflows and add-ons shared on Civitai</span>
          </div>
          <div className="qh-seg" role="tablist" aria-label="Kind" style={{ marginLeft: 12 }}>
            {TABS.filter((t) => !t.desktop || isDesktop()).map((t) => (
              <button key={t.id} role="tab" aria-selected={tab === t.id}
                      onClick={() => pickTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
          <span className="qh-grow" />
          <button className="qh-close" aria-label="Close" title="Close (Esc)" onClick={ws.closeModal}>
            <X size={16} strokeWidth={1.75} />
          </button>
        </header>

        {choices ? (
          <div className="ws-modal-body qh-scroll" ref={bodyRef}>
            <div className="qh-pane" style={{ padding: "14px 0 4px" }}>
              <button className="qh-back" onClick={() => setChoices(null)}>
                <ChevronLeft size={15} strokeWidth={1.75} /> {tabDef.label}
              </button>
              <div>
                <h3 className="qh-h3">{choices.list.length} workflows in this download</h3>
                <p className="qh-note">
                  The archive holds more than one graph. Packs often ship picture-to-video and
                  text-to-video side by side. Pick the one to import.
                </p>
              </div>
              {choices.list.map((c) => (
                <button key={c.name} className="qh-pick" disabled={importing}
                        onClick={() => void store(c.graph, `${choices.model.name} · ${c.name.replace(/\.json$/i, "")}`, {
                          source: "civitai", sourceUrl: `https://civitai.com/models/${choices.model.id}`,
                          modelId: choices.model.id, versionId: choices.version.id,
                          baseModel: choices.version.baseModel ?? undefined, thumb: thumbOf(choices.model),
                        }).then(() => setChoices(null))}>
                  <span className="t1">{c.name}</span>
                  <span className="t2">
                    <span className="num">{(c.graph as { nodes?: unknown[] })?.nodes?.length
                      ?? Object.keys(c.graph as object).length}</span> steps
                  </span>
                </button>
              ))}
              {err && <div className="qh-err"><AlertTriangle size={14} />{err}</div>}
            </div>
          </div>
        ) : sel && (tab === "workflows" || tab === "loras" || tab === "models") ? (
          <CivitaiDetailModal
            model={sel} kind={tab} importing={importing} error={err}
            compat={compat} checking={checking}
            backLabel={tabDef.label}
            onCheck={(m, v) => void checkFit(m, v)}
            onImport={(m, v) => void importFromCivitai(m, v)}
            engineOk={engine?.ok ?? false}
            onClose={() => { setSel(null); setCompat(null); setErr(null); }}
          />
        ) : view === "paste" ? (
          <div className="ws-modal-body qh-scroll" ref={bodyRef}>
            <div className="qh-pane" style={{ padding: "14px 0 4px" }}>
              <button className="qh-back" onClick={() => { setView("grid"); setErr(null); }}>
                <ChevronLeft size={15} strokeWidth={1.75} /> Workflows
              </button>
              <div>
                <h3 className="qh-h3">Paste or drop a workflow</h3>
                <p className="qh-note">
                  Either of ComfyUI's formats works: "Save" or "Save (API Format)". A regular save
                  is converted here, and the original is kept so the graph can be reopened in
                  ComfyUI. You can also drop a .json anywhere in this window.
                </p>
              </div>
              <input className="qh-input" placeholder="Name" value={pasteName}
                     onChange={(e) => setPasteName(e.target.value)} />
              <textarea
                className="qh-input mono" rows={12} spellCheck={false}
                placeholder='{"1": {"class_type": "…"}}  or  {"nodes": […], "links": […]}'
                value={paste} onChange={(e) => setPaste(e.target.value)}
              />
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button className="qh-btn" onClick={() => fileRef.current?.click()}>
                  <Upload size={14} strokeWidth={1.75} /> Choose a file
                </button>
                <input ref={fileRef} type="file" accept=".json,application/json" hidden
                       onChange={(e) => { const f = e.target.files?.[0]; if (f) void takeFile(f); }} />
                <span className="qh-grow" />
                <span className="qh-note num">{paste ? `${(paste.length / 1024).toFixed(1)} KB` : ""}</span>
                <button className="qh-btn pri" disabled={!paste.trim() || importing}
                        onClick={() => void importPasted()}>
                  {importing ? <Loader2 size={14} className="ns-spin" /> : <FileJson size={14} strokeWidth={1.75} />}
                  Import
                </button>
              </div>
              {err && <div className="qh-err"><AlertTriangle size={14} />{err}</div>}
            </div>
          </div>
        ) : tab === "installed" ? (
          <div className="ws-modal-body qh-scroll" ref={bodyRef}>
            <div className="qh-pane" style={{ padding: "14px 0 4px" }}>
              <h3 className="qh-h3">Style add-ons on this computer</h3>
              <InstalledList rows={installed} onChange={() => setRegTick((n) => n + 1)} />
            </div>
          </div>
        ) : (
          <>
            {/* Search, which models a result is made for, and the order.
                A family pick sends every tag Civitai files that model under;
                installed ones come first. Nothing is preselected — a filter
                nobody set is a search that quietly hides what was typed. */}
            <div className="qh-filters cv-filters">
              <label className="qh-search">
                {busy ? <Loader2 size={15} className="ns-spin" /> : <Search size={15} strokeWidth={1.75} />}
                <input placeholder={tabDef.search} value={q} aria-label={tabDef.search}
                       onChange={(e) => setQ(e.target.value)}
                       onKeyDown={(e) => e.key === "Enter" && searchable && void run(tab, q)} />
              </label>
              <Dropdown width={280} trigger={({ open, toggle }) => (
                <button className="qh-famtrig" aria-expanded={open} aria-haspopup="menu" onClick={toggle}
                        title="Which of this app's models a result is made for">
                  <span>{famLabel}</span><ChevronDown size={15} strokeWidth={1.75} />
                </button>
              )}>
                {() => (
                  <>
                    <button className={"ws-menu-row" + (!filters.families.length ? " on" : "")}
                            onClick={() => setFilters({ families: [] })}>
                      <span className="qh-famrow" style={{ width: "100%" }}>
                        <span className="tick">{!filters.families.length && <Check size={14} strokeWidth={2} />}</span>
                        <span className="nm2">Any model</span>
                      </span>
                    </button>
                    {chips.map((c) => {
                      const on = filters.families.includes(c.familyId);
                      return (
                        <button key={c.familyId} className={"ws-menu-row" + (on ? " on" : "")}
                                title={`Civitai tags: ${c.tags.join(", ")}`}
                                onClick={() => toggleFamily(c.familyId)}>
                          <span className="qh-famrow" style={{ width: "100%" }}>
                            <span className="tick">{on && <Check size={14} strokeWidth={2} />}</span>
                            <span className="nm2">{c.name}</span>
                            {c.installed && <span className="here"><Laptop size={12} strokeWidth={1.75} />Here</span>}
                          </span>
                        </button>
                      );
                    })}
                  </>
                )}
              </Dropdown>
              <span className="qh-select">
                <select value={filters.sort} aria-label="Sort"
                        onChange={(e) => setFilters({ sort: e.target.value as HubSort })}>
                  {HUB_SORTS.map((s) => <option key={s} value={s}>{SORT_WORDS[s]}</option>)}
                </select>
                <ChevronDown size={15} strokeWidth={1.75} />
              </span>
              <span className="qh-select">
                <select value={filters.period} aria-label="Counted over"
                        disabled={filters.sort === "Newest"}
                        title={filters.sort === "Newest"
                          ? "Newest ranks by date, so there is no window to narrow"
                          : "Count downloads or ratings over this window"}
                        onChange={(e) => setFilters({ period: e.target.value as HubPeriod })}>
                  {HUB_PERIODS.map((p) => <option key={p.id} value={p.id}>{cap(p.label)}</option>)}
                </select>
                <ChevronDown size={15} strokeWidth={1.75} />
              </span>
              {tab === "workflows" && (
                <button className="qh-btn" onClick={() => { setView("paste"); setErr(null); }}
                        title="Paste a workflow's JSON, or drop a .json file">
                  <Clipboard size={14} strokeWidth={1.75} /> Paste a workflow
                </button>
              )}
              {have && (
                <span className="qh-runs"
                      title="Shows results made for a model on this computer. A workflow can still need a node pack; open it to check.">
                  Only what runs here
                  <span role="switch" aria-checked={onlyHere} tabIndex={0} className="qh-switch"
                        aria-label="Only what runs here"
                        onClick={() => setOnlyHere((v) => !v)}
                        onKeyDown={(e) => {
                          if (e.key === " " || e.key === "Enter") { e.preventDefault(); setOnlyHere((v) => !v); }
                        }} />
                </span>
              )}
            </div>

            {/* the token gate, stated before it bites */}
            {gated && (
              <div className="qh-notice qh-callout">
                <span className="ico"><KeyRound size={16} strokeWidth={1.75} /></span>
                <span className="txt">
                  <span className="t1">Downloads need a Civitai API token</span>
                  <span className="t2">
                    Search works without one. Downloads do not, and Civitai answers a download
                    without a token with its web page instead of an error, so importing one would
                    store a web page as a workflow.
                    {!isDesktop() && " The browser can't hold a token: paste the workflow instead, or use the desktop app."}
                  </span>
                </span>
                {isDesktop() && (
                  <div className="qh-tokenrow">
                    <input className="qh-input mono" type="password" aria-label="Civitai API token"
                           placeholder="Civitai API token" value={tokenDraft}
                           onChange={(e) => { setTokenDraft(e.target.value); setTokenSaved(false); }}
                           onKeyDown={(e) => { if (e.key === "Enter" && tokenDraft.trim()) { setToken(tokenDraft.trim()); setTokenSaved(true); } }} />
                    <button className="qh-btn sm" disabled={!tokenDraft.trim()}
                            onClick={() => { setToken(tokenDraft.trim()); setTokenSaved(true); }}>
                      {tokenSaved ? <Check size={14} strokeWidth={2} /> : null} Save
                    </button>
                    <button className="qh-btn sm"
                            onClick={() => void openExternal("https://civitai.com/user/account")}>
                      <ExternalLink size={14} strokeWidth={1.75} /> Get one
                    </button>
                  </div>
                )}
              </div>
            )}
            {!gated && tokenOpen && isDesktop() && (
              <div className="qh-notice qh-callout">
                <span className="ico"><KeyRound size={16} strokeWidth={1.75} /></span>
                <span className="txt"><span className="t1">Your Civitai token</span>
                  <span className="t2">Kept on this computer. Clear it to stop downloading with it.</span></span>
                <div className="qh-tokenrow">
                  <input className="qh-input mono" type="password" aria-label="Civitai API token" value={tokenDraft}
                         onChange={(e) => { setTokenDraft(e.target.value); setTokenSaved(false); }} />
                  <button className="qh-btn sm" disabled={!tokenDraft.trim()}
                          onClick={() => { setToken(tokenDraft.trim()); setTokenSaved(true); setTokenOpen(false); }}>Save</button>
                  <button className="qh-btn sm bad"
                          onClick={() => { setToken(null); setTokenDraft(""); setTokenSaved(false); setTokenOpen(false); }}>Remove</button>
                </div>
              </div>
            )}

            {err && <div className="qh-notice qh-err"><AlertTriangle size={14} />{err}</div>}

            {/* results — a card opens the full view in this dialog */}
            <div className="ws-modal-body qh-scroll" ref={bodyRef}>
              {/* `flex: none` matters: a shrinkable grid gets its auto rows
                  squashed to fit rather than letting the body scroll. */}
              <div className="qh-grid" style={{ flex: "0 0 auto", minHeight: 260,
                                                gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))" }}>
                {shownItems.map((m) => (
                  <ResultCard key={m.id} m={m} chips={chips} kind={tab} inLibrary={inLibrary(m)}
                              onOpen={() => { setErr(null); setCompat(null); setSel(m); }} />
                ))}
                {!shownItems.length && !busy && (
                  <div className="qh-empty" style={{ gridColumn: "1/-1" }}>
                    {onlyHere && items.length
                      ? "None of these is made for a model on this computer. Turn off Only what runs here to see them all."
                      : "Search Civitai to get started."}
                  </div>
                )}
              </div>

              {/* The load-more sentinel. It has to keep existing in the DOM
                  even with nothing to show — an empty div is what the
                  IntersectionObserver above is watching — so it renders for
                  the WHOLE tail of a result set, not only while there's a next
                  page, and just swaps its content. */}
              {items.length > 0 && (
                <div ref={sentinelRef} className="qh-tail">
                  {loadingMore ? (
                    <><Loader2 size={14} className="ns-spin" /> Loading more…</>
                  ) : !nextCursor ? (
                    <span>That's everything Civitai has for this search.</span>
                  ) : null}
                </div>
              )}
            </div>
          </>
        )}

        {!sel && (
          <footer className="qh-foot">
            <span className="l">Previews and descriptions belong to their authors. Nothing is downloaded until you choose it.</span>
            <span className="st" title={engine?.ok ? "Imports are checked against this engine" : "Imports cannot be checked against an engine"}>
              <Laptop size={13} strokeWidth={1.75} />{engine ? engine.label : "Looking for a local engine…"}
            </span>
            {isDesktop() && (canDownload()
              ? <button className="st" onClick={() => setTokenOpen((v) => !v)} title="Change or remove the token">
                  <KeyRound size={13} strokeWidth={1.75} />Civitai token added
                </button>
              : <span className="st"><KeyRound size={13} strokeWidth={1.75} />No Civitai token</span>)}
          </footer>
        )}

        {over && <div className="qh-drop">Drop a workflow .json</div>}
      </div>
    </ModalShell>,
    document.body,
  );
}
