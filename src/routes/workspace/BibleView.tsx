// Cast and world: the story bible as one strip of faces and places, and the
// selected entry opened up beside its face sheet — how it looks (sent with
// every shot it is in), its voice, its reference sheets, its reference module
// and its outfits. Full editing is the entry's sheet (BibleEntryModal), one
// click away; this view is the page you read the bible off.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  FileText, FileUp, Image as ImageIcon, Loader2, MessageSquarePlus, MoreHorizontal, Pause, Play,
  Plus, RefreshCw, Shirt, SlidersHorizontal, Sparkles, Trash2, X,
} from "lucide-react";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { attachRef, detachRef, loadBible, loadBibleAssets, saveEntry } from "../../lib/db/director";
import {
  loadExtractJobs, loadLoreDocs, loadProposalCounts,
} from "../../lib/db/lore";
import { assetUrl } from "../../lib/db/assets";
import { enqueueJob } from "../../lib/db/jobs";
import { supabase } from "../../lib/supabase";
import { modelKeyOf, resolveDefaults, styleTextFor, type ProjectSettings } from "../../lib/projectSettings";
import { sheetFor, type RoleDef } from "../../lib/bibleSheet";
import { enqueueBibleSheetBatch, sheetJobInFlight } from "../../lib/drawBibleSheets";
import type { Asset, BibleAsset, BibleEntry, Job } from "../../lib/db/types";
import Dropdown from "../../components/ui/Dropdown";
import Lightbox, { stepIndex } from "../../components/ui/Lightbox";
import BrandIcon from "../../components/ui/BrandIcon";
import type { Brand } from "../../lib/brands";
import AssetPickerModal from "../../components/modals/AssetPickerModal";
import BibleVoiceClip from "../../components/modals/BibleVoiceClip";
import BibleRefMods from "../../components/modals/BibleRefMods";
import ModalShell from "../../components/modals/ModalShell";
import RedrawSheetsDialog from "../../components/modals/RedrawSheetsDialog";
import { PaneActions } from "./ChatChrome";
import "../../styles/qs-board.css";

/* ═══════════════════════════════════════════════════ lore documents ══ */
/** The retrieval half of the Bible, at the foot of the cast and world.
 *
 *  Entries and documents are shown together because they are two answers to
 *  one question — what does the director know about this world — and separating
 *  them into two screens is how you end up with a project whose world bible was
 *  imported and never referenced by anything.
 *
 *  What each row has to say, and the reason it is the headline rather than a
 *  detail: whether the passages are INDEXED. An unindexed document is stored
 *  and unreachable, `rag_search` swallows the miss by design (retrieval is an
 *  enhancement, never a dependency), and there is no other surface in the app
 *  where its absence would show. */
function LoreShelf({ projectId }: { projectId: string }) {
  const ws = useWorkspaceStore();
  // `rag_documents` is not in the realtime publication and MUST NOT be
  // subscribed — binding an unpublished table silently kills the whole shared
  // channel (hooks/realtimeTables.ts). `jobs` is published and is what
  // changes while indexing runs, so it is the right thing to watch here.
  const { data } = useLiveQuery(
    async () => {
      const [docs, jobs, proposals] = await Promise.all([
        loadLoreDocs(projectId), loadExtractJobs(projectId), loadProposalCounts(projectId),
      ]);
      return { docs, jobs, proposals };
    },
    // bible_entries too: a proposal count that only refreshes on a job change
    // would still say "3 proposed" after you confirmed all three.
    ["jobs", "bible_entries"], [projectId]
  );
  const docs = data?.docs ?? [];

  return (
    <section className="qb-sec">
      <div className="qb-sechead">
        <h3>Documents</h3>
        <span>The director quotes these a passage at a time</span>
        <span className="qb-flex" />
        <button className="qb-textbtn" onClick={() => ws.openModal({ kind: "loreImport", projectId })}>
          <FileUp size={14} aria-hidden="true" /> Import
        </button>
      </div>

      {!docs.length ? (
        <p className="qb-quiet">
          No documents. Import a world bible, a treatment or a script and the director can
          quote it while it writes, without any of it having to fit in a prompt.
        </p>
      ) : (
        <div className="qb-docs">
          {docs.map((d) => {
            const pending = d.chunks - d.embedded;
            const live = (data?.jobs ?? []).some(
              (j) => j.document_id === d.id && (j.status === "queued" || j.status === "running"));
            return (
              <button key={d.id} className="qb-doc"
                      title="Open the document"
                      onClick={() => ws.openModal({ kind: "loreDoc", docId: d.id, projectId })}>
                <FileText size={16} aria-hidden="true" />
                <span className="qb-docmain">
                  <span className="qb-docname">{d.title}</span>
                  <span className="num qb-dim">
                    {d.kind}, {d.chunks} passage{d.chunks === 1 ? "" : "s"}
                    {d.source ? `, ${d.source}` : ""}
                  </span>
                </span>
                {/* A proposal nobody has ruled on is the thing most worth
                    surfacing here — it is a decision waiting on the user, not a
                    status. It outranks the index state for that reason. */}
                {(data?.proposals.get(d.id) ?? 0) > 0 && (
                  <span className="num qb-docstate acc">{data!.proposals.get(d.id)} proposed</span>
                )}
                {live ? (
                  <span className="num qb-docstate">Indexing {d.embedded} of {d.chunks}</span>
                ) : pending > 0 ? (
                  <span className="num qb-docstate acc">
                    {d.embedded ? `${pending} not indexed` : "Not indexed yet"}
                  </span>
                ) : (
                  <span className="qb-docstate ok">Indexed</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

/* ═══════════════════════════════════════════════════════ helpers ══ */
type Kind = "character" | "environment" | "prop" | "lore";
const KIND_WORD: Record<Kind, string> = {
  character: "character", environment: "place", prop: "prop", lore: "lore entry",
};
const variantOf = (e: BibleEntry) => {
  const v = (e.doc ?? {} as Record<string, unknown>).variant_of;
  return typeof v === "string" && v ? v : null;
};
/** Which link is the entry's FACE: its anchor role first, then anything. */
function anchorLink(e: BibleEntry, links: BibleAsset[]): BibleAsset | null {
  const mine = links.filter((l) => l.entry_id === e.id && (l.slot ?? 0) < 90);
  if (!mine.length) return null;
  const anchor = sheetFor(e.kind).anchor;
  const pref = e.kind === "character" ? [anchor, "turnaround", "full_body"] : [anchor];
  for (const r of pref) {
    const hit = mine.filter((l) => l.role === r).sort((a, b) => a.slot - b.slot)[0];
    if (hit) return hit;
  }
  return [...mine].sort((a, b) => a.slot - b.slot)[0];
}
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** The words a role is shown with. A grid of views reads as what it is. */
const roleWord = (role: string, roles: RoleDef[]) =>
  role === "turnaround" || role === "coverage" ? "All angles"
    : cap(roles.find((r) => r.id === role)?.label ?? role.replace(/_/g, " "));
/** Which voice engine a character speaks on, read the way BibleVoiceClip
 *  writes it — the explicit pick first, then whatever cast voice the doc
 *  carries. */
function voiceEngine(doc: Record<string, unknown>): { id: string; name: string; brand: Brand | null } | null {
  const p = typeof doc.voice_provider === "string" ? doc.voice_provider
    : doc.el_voice_id ? "elevenlabs" : doc.breeze_voice ? "breeze" : doc.qwen_voice ? "qwen"
    : doc.openai_voice ? "openai" : null;
  if (!p) return null;
  const table: Record<string, { name: string; brand: Brand | null }> = {
    breeze: { name: "Breeze", brand: "breeze" }, qwen: { name: "Qwen3-TTS", brand: "qwen" },
    elevenlabs: { name: "ElevenLabs", brand: "elevenlabs" }, openai: { name: "OpenAI", brand: "openai" },
    fish: { name: "Fish Audio", brand: "fish" }, drama: { name: "Drama 3", brand: "fish" },
  };
  const t = table[p] ?? { name: cap(p), brand: null };
  return { id: p, ...t };
}

/** The voice clip's shape, drawn from its stored peaks — or a quiet flat line
 *  where nothing has measured it yet. Never a made-up waveform. */
function Wave({ peaks }: { peaks: number[] | null | undefined }) {
  const W = 120;
  const src = peaks && peaks.length ? peaks : null;
  const bars = src
    ? Array.from({ length: W }, (_, i) => {
        const v = Math.abs(src[Math.floor((i / W) * src.length)] ?? 0);
        return Math.max(0.04, Math.min(1, v));
      })
    : null;
  return (
    <svg className="qb-wave" viewBox={`0 0 ${W} 28`} preserveAspectRatio="none" aria-hidden="true">
      {bars
        ? bars.map((v, i) => <rect key={i} x={i + 0.15} width={0.7} y={14 - v * 13} height={v * 26} rx={0.35} />)
        : <rect x={0} width={W} y={13.5} height={1} />}
    </svg>
  );
}

/* ═════════════════════════════════════════════════════════ bible view ══ */
export function BibleView({ projectId }: { projectId: string }) {
  const ws = useWorkspaceStore();
  const [selId, setSelId] = useState<string | null>(null);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [editLook, setEditLook] = useState(false);
  const [picking, setPicking] = useState(false);
  const [outfit, setOutfit] = useState(false);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [sheetsInFlight, setSheetsInFlight] = useState(false);
  const [bulkQueuing, setBulkQueuing] = useState(false);
  const [redrawAsk, setRedrawAsk] = useState(false);

  const { data, loading: bibleLoading, reload } = useLiveQuery(
    async () => {
      const [entries, proj, sheetJobsRes] = await Promise.all([
        loadBible(projectId),
        supabase.from("projects").select("settings,style").eq("id", projectId).maybeSingle(),
        supabase.from("jobs").select("id,kind,status,payload")
          .in("kind", ["image_gen", "orbit_sheet"])
          .eq("project_id", projectId)
          .in("status", ["queued", "running"])
          .limit(200),
      ]);
      const links = await loadBibleAssets(entries.map((e) => e.id));
      const ids = [...new Set([
        ...links.map((l) => l.asset_id),
        ...entries.map((e) => e.voice_ref_asset_id).filter(Boolean) as string[],
      ])];
      const { data: assets } = ids.length
        ? await supabase.from("assets").select("*").in("id", ids) : { data: [] };
      const sheetJobs = (sheetJobsRes.data ?? []) as Pick<Job, "id" | "kind" | "status" | "payload">[];
      setSheetsInFlight(sheetJobs.length > 0);
      return {
        entries, links, sheetJobs,
        assets: new Map(((assets ?? []) as Asset[]).map((a) => [a.id, a])),
        settings: (proj.data as { settings?: ProjectSettings } | null)?.settings ?? null,
        style: (proj.data as { style?: string } | null)?.style ?? null,
      };
    },
    ["bible_entries", "bible_assets", "jobs"], [projectId], 400,
    sheetsInFlight ? 4000 : 0
  );
  const entries = data?.entries ?? [];
  const links = data?.links ?? [];
  const sheetJobs = data?.sheetJobs ?? [];
  const assetOf = (id?: string | null) => (id ? data?.assets.get(id) ?? null : null);

  // Entries eligible for reference sheets (characters, locations, props — not lore).
  const drawableEntries = useMemo(
    () => entries.filter((e) => e.kind === "character" || e.kind === "environment" || e.kind === "prop"),
    [entries],
  );
  const missingEntries = useMemo(
    () => drawableEntries.filter((e) => !links.some((l) => l.entry_id === e.id && (l.slot ?? 0) < 90)),
    [drawableEntries, links],
  );
  const pendingDraw = useMemo(
    () => missingEntries.filter((e) => !sheetJobInFlight(sheetJobs, e.id)),
    [missingEntries, sheetJobs],
  );
  const drawingCount = useMemo(
    () => drawableEntries.filter((e) => sheetJobInFlight(sheetJobs, e.id)).length,
    [drawableEntries, sheetJobs],
  );
  const redrawableEntries = useMemo(
    () => drawableEntries.filter((e) => !sheetJobInFlight(sheetJobs, e.id)),
    [drawableEntries, sheetJobs],
  );

  const drawAllMissing = async () => {
    if (!pendingDraw.length || bulkQueuing) return;
    setBulkQueuing(true);
    try {
      const defaults = resolveDefaults(data?.settings);
      const projStyle = styleTextFor(data?.settings, data?.style).text || undefined;
      const res = await enqueueBibleSheetBatch(pendingDraw, {
        projectId,
        allEntries: entries,
        imageModel: defaults.image_model,
        imageQuality: defaults.image_quality,
        projStyle,
      });
      setNote(
        res.warnings.length
          ? `Drawing ${pendingDraw.length} reference sheet${pendingDraw.length === 1 ? "" : "s"} (${res.warnings[0]}).`
          : `Drawing ${pendingDraw.length} reference sheet${pendingDraw.length === 1 ? "" : "s"} — cards fill in as they land.`,
      );
      reload();
    } catch (e) {
      setNote(`Couldn't queue sheets. ${String((e as Error).message ?? e).slice(0, 120)}`);
    } finally {
      setBulkQueuing(false);
    }
  };

  const redrawAllSheets = async () => {
    if (!redrawableEntries.length || bulkQueuing) return;
    setRedrawAsk(false);
    setBulkQueuing(true);
    try {
      const defaults = resolveDefaults(data?.settings);
      const projStyle = styleTextFor(data?.settings, data?.style).text || undefined;
      const toDetach = links.filter((l) => redrawableEntries.some((e) => e.id === l.entry_id));
      const res = await enqueueBibleSheetBatch(redrawableEntries, {
        projectId,
        allEntries: entries,
        imageModel: defaults.image_model,
        imageQuality: defaults.image_quality,
        projStyle,
      }, {
        beforeEnqueue: async () => {
          if (toDetach.length) {
            await Promise.all(toDetach.map((l) => detachRef(l.entry_id, l.asset_id)));
          }
        },
      });
      setNote(`Redrawing ${redrawableEntries.length} reference sheet${redrawableEntries.length === 1 ? "" : "s"} — cards fill in as they land.`);
      reload();
    } catch (e) {
      setNote(`Couldn't redraw sheets. ${String((e as Error).message ?? e).slice(0, 120)}`);
    } finally {
      setBulkQueuing(false);
    }
  };

  // The strip: people, then places, then things. Outfit variants live under
  // their own character ("Outfits"), not as faces of their own.
  const strip = useMemo(() => {
    const by = (k: Kind) => entries.filter((e) => e.kind === k && !(k === "character" && variantOf(e)));
    return { chars: by("character"), places: by("environment"), props: by("prop"), lore: by("lore") };
  }, [entries]);
  const firstId = strip.chars[0]?.id ?? strip.places[0]?.id ?? strip.props[0]?.id ?? strip.lore[0]?.id ?? null;
  const sel = entries.find((e) => e.id === selId) ?? entries.find((e) => e.id === firstId) ?? null;
  const parentId = sel ? variantOf(sel) : null;
  useEffect(() => { setVoiceOpen(false); setEditLook(false); setPlaying(false); audio.current?.pause(); }, [sel?.id]);

  const kind = (sel?.kind ?? "character") as Kind;
  const sheet = sheetFor(kind);
  const selLinks = sel ? links.filter((l) => l.entry_id === sel.id && (l.slot ?? 0) < 90)
    .sort((a, b) => (a.role === b.role ? a.slot - b.slot : sheet.roles.findIndex((r) => r.id === a.role) - sheet.roles.findIndex((r) => r.id === b.role))) : [];
  const face = sel ? anchorLink(sel, links) : null;
  const faceAsset = assetOf(face?.asset_id);
  const outfits = sel && kind === "character" && !parentId
    ? entries.filter((e) => variantOf(e) === sel.id) : [];
  const doc = (sel?.doc ?? {}) as Record<string, unknown>;
  const voiceAsset = assetOf(sel?.voice_ref_asset_id);
  const engine = voiceEngine(doc);
  const roleLine = sel ? [
    typeof doc.role === "string" && doc.role ? cap(doc.role as string) : null,
    kind === "character" ? (parentId ? `an outfit of ${entries.find((e) => e.id === parentId)?.name ?? "another character"}` : null)
      : cap(KIND_WORD[kind]),
    sel.status === "draft" ? "draft, not confirmed yet" : null,
  ].filter(Boolean).join(", ") : "";
  const lookLabel = kind === "character" ? "How they look, sent with every shot they are in"
    : kind === "environment" ? "How it looks, sent with every shot set here"
    : kind === "prop" ? "How it looks, sent with every shot it is in"
    : "What the planner reads";

  const openSheet = (id: string) => ws.openModal({ kind: "entry", entryId: id });
  const togglePlay = () => {
    const el = audio.current;
    if (!el) return;
    if (el.paused) { void el.play().then(() => setPlaying(true)).catch(() => setPlaying(false)); }
    else { el.pause(); setPlaying(false); }
  };
  /** A library picture becomes a reference sheet: the anchor role if the entry
   *  has none yet (everything else is drawn FROM it), else the first role it
   *  lacks, else the sheet's catch-all. */
  const attachPicked = async (assetId: string) => {
    if (!sel) return;
    const have = new Set<string>(selLinks.map((l) => l.role));
    const roles = sheet.roles.filter((r) => !r.takeOnly).map((r) => r.id);
    const role = !have.has(sheet.anchor) ? sheet.anchor
      : roles.find((r) => !have.has(r)) ?? roles[roles.length - 1] ?? sheet.anchor;
    const slot = selLinks.filter((l) => l.role === role).length;
    try {
      await attachRef(sel.id, assetId, role, slot);
      setNote(`Added as ${sel.name}'s ${roleWord(role, sheet.roles).toLowerCase()} sheet.`);
      reload();
    } catch (e) {
      setNote(`Couldn't add the sheet. ${String((e as Error).message ?? e).slice(0, 120)}`);
    }
  };

  const newMenu = (
    <Dropdown width={260} align="right"
      trigger={({ open, toggle }) => (
        <button className={"qb-icobtn" + (open ? " on" : "")} onClick={toggle}
                aria-label="Cast and world actions" title="New entry, import, style">
          <MoreHorizontal size={16} />
        </button>
      )}>
      {(close) => (
        <>
          {(["character", "environment", "prop", "lore"] as const).map((k) => (
            <button key={k} className="ws-menu-row"
                    onClick={() => { close(); ws.openModal({ kind: "newEntry", entryKind: k }); }}>
              <Plus size={14} aria-hidden="true" /> New {KIND_WORD[k]}
            </button>
          ))}
          <div className="ws-menu-sep" />
          {redrawableEntries.length > 0 && (
            <button className="ws-menu-row" onClick={() => { close(); setRedrawAsk(true); }}
                    title="Unlink and redraw reference sheets for every character, place and prop">
              <RefreshCw size={14} aria-hidden="true" /> Redraw all sheets ({redrawableEntries.length})
            </button>
          )}
          <button className="ws-menu-row" onClick={() => { close(); ws.openModal({ kind: "loreImport", projectId }); }}
                  title="Import a world bible, treatment, script or notes">
            <FileUp size={14} aria-hidden="true" /> Import a document
          </button>
          <button className="ws-menu-row" onClick={() => { close(); ws.openModal({ kind: "projectSettings", projectId }); }}
                  title="Style guide and default models">
            <SlidersHorizontal size={14} aria-hidden="true" /> Style and models
          </button>
        </>
      )}
    </Dropdown>
  );

  if (!entries.length) {
    return (
      <div className="qb-cast">
        <PaneActions>
          <button className="ws-ghost qb-btn" onClick={() => ws.openModal({ kind: "newEntry", entryKind: "character" })}>
            <Plus size={15} aria-hidden="true" /> New character
          </button>
          {newMenu}
        </PaneActions>
        {bibleLoading ? (
          // Loading is not emptiness: "No characters yet." over a bible that
          // is still fetching reads as data loss.
          <div className="qb-state"><Loader2 size={15} className="ns-spin" /> Loading the cast and world…</div>
        ) : (
          <div className="qb-state empty">
            <p className="qb-state-t">No cast or world yet</p>
            <span>Plan the episode with the director and it writes the cast and places, or add them here.</span>
            <button className="ws-primary" onClick={() => ws.openModal({ kind: "newEntry", entryKind: "character" })}>
              <Plus size={15} aria-hidden="true" /> New character
            </button>
          </div>
        )}
        <LoreShelf projectId={projectId} />
      </div>
    );
  }

  const tile = (e: BibleEntry) => {
    const a = assetOf(anchorLink(e, links)?.asset_id);
    const inFlight = sheetJobInFlight(sheetJobs, e.id);
    const on = sel?.id === e.id || parentId === e.id;
    return (
      <button key={e.id} className={"qb-ent" + (on ? " on" : "") + (e.kind === "character" ? " person" : "")}
              aria-current={on ? "true" : undefined}
              title={`${e.name}${e.status === "draft" ? " (draft)" : ""}${inFlight ? " — drawing sheet…" : ""}. Double-click to open the full sheet.`}
              onClick={() => setSelId(e.id)} onDoubleClick={() => openSheet(e.id)}>
        <span className="qb-entpic">
          {a ? <img src={assetUrl(a) ?? undefined} alt="" loading="lazy" />
            : inFlight ? <Loader2 size={17} className="ns-spin" aria-hidden="true" />
            : e.kind === "lore" ? <FileText size={18} aria-hidden="true" />
            : <ImageIcon size={18} aria-hidden="true" />}
          {e.status === "draft" && <i className="qb-entdraft" aria-label="draft" />}
        </span>
        <span className="qb-entname">{e.name}</span>
      </button>
    );
  };
  const groups = [strip.chars, strip.places, strip.props, strip.lore].filter((g) => g.length);
  const sheetAssets = selLinks.map((l) => assetOf(l.asset_id)).filter(Boolean) as Asset[];

  return (
    <div className="qb-cast">
      <PaneActions>
        {pendingDraw.length > 0 ? (
          <button className="ws-primary qb-btn" disabled={bulkQueuing}
                  onClick={() => void drawAllMissing()}
                  title={`Draw reference sheets for ${pendingDraw.length} ${pendingDraw.length === 1 ? "entry" : "entries"} missing a sheet`}>
            {bulkQueuing
              ? <Loader2 size={14} className="ns-spin" aria-hidden="true" />
              : <Sparkles size={14} aria-hidden="true" />}
            {bulkQueuing ? "Queueing…" : `Draw all (${pendingDraw.length})`}
          </button>
        ) : drawingCount > 0 ? (
          <button className="ws-ghost qb-btn" disabled
                  title={`Drawing reference sheets for ${drawingCount} ${drawingCount === 1 ? "entry" : "entries"}`}>
            <Loader2 size={14} className="ns-spin" aria-hidden="true" />
            Drawing {drawingCount}…
          </button>
        ) : null}
        {sel && kind === "character" && !parentId && (
          <button className="ws-ghost qb-btn" onClick={() => setOutfit(true)}
                  title={`A new outfit for ${sel.name}: same face and body, new wardrobe, castable per scene`}>
            <Plus size={15} aria-hidden="true" /> New outfit
          </button>
        )}
        {sel && kind !== "lore" && (
          <button className="ws-ghost qb-btn" onClick={() => openSheet(sel.id)}
                  title={`Open ${sel.name}'s sheet to redraw the reference sheets, pick the model and see the cost`}>
            <RefreshCw size={14} aria-hidden="true" /> Redraw sheets
          </button>
        )}
        {newMenu}
      </PaneActions>

      <div className="qb-strip" role="group" aria-label="Cast and world">
        {groups.map((g, gi) => (
          <React.Fragment key={gi}>
            {gi > 0 && <span className="qb-stripsep" aria-hidden="true" />}
            {g.map(tile)}
          </React.Fragment>
        ))}
        <button className="qb-ent add" onClick={() => ws.openModal({ kind: "newEntry", entryKind: kind })}
                aria-label={`Add a ${KIND_WORD[kind]}`} title="Add an entry">
          <span className="qb-entpic"><Plus size={18} aria-hidden="true" /></span>
          <span className="qb-entname">Add</span>
        </button>
      </div>

      {note && (
        <div className="qb-note ok" role="status">
          <span>{note}</span>
          <button onClick={() => setNote(null)} aria-label="Dismiss"><X size={13} /></button>
        </div>
      )}

      {sel && (
        // key: the click-to-edit field below is uncontrolled, so without a
        // remount it keeps the previous entry's text and the next blur writes
        // it onto this one.
        <div className="qb-hero" key={sel.id}>
          <button className="qb-face" onClick={() => (faceAsset ? setLightbox(0) : openSheet(sel.id))}
                  title={faceAsset ? "View the sheets larger" : "No sheet yet. Open the sheet to draw one"}>
            {faceAsset ? <img src={assetUrl(faceAsset) ?? undefined} alt={`${sel.name}, ${roleWord(face!.role, sheet.roles).toLowerCase()} sheet`} />
              : <span className="qb-faceempty"><ImageIcon size={22} aria-hidden="true" />No sheet yet</span>}
          </button>
          <div className="qb-heromain">
            <div className="qb-herotitle">
              <h2 className="qb-heroname">{sel.name}</h2>
              <span className="qb-herorole">{roleLine}</span>
              <span className="qb-flex" />
              <Dropdown width={240} align="right"
                trigger={({ open, toggle }) => (
                  <button className={"qb-icobtn qb-heromore" + (open ? " on" : "")} onClick={toggle}
                          aria-label={`${sel.name}: more`} title="More">
                    <MoreHorizontal size={16} />
                  </button>
                )}>
                {(close) => (
                  <>
                    <button className="ws-menu-row" onClick={() => { close(); openSheet(sel.id); }}>
                      <FileText size={14} aria-hidden="true" /> Open the full sheet
                    </button>
                    <button className="ws-menu-row" onClick={() => {
                      close();
                      if (faceAsset) ws.shelfChat(faceAsset.id);
                      ws.askDirector(`${sel.name}: `);
                    }}>
                      <MessageSquarePlus size={14} aria-hidden="true" /> Ask the director about {sel.name}
                    </button>
                    <div className="ws-menu-sep" />
                    <button className="ws-menu-row danger" onClick={() => {
                      close();
                      ws.openModal({ kind: "deleteEntry", entryId: sel.id, name: sel.name, kindName: sel.kind });
                    }}>
                      <Trash2 size={14} aria-hidden="true" /> Delete {sel.name}
                    </button>
                  </>
                )}
              </Dropdown>
            </div>
            <div className="qb-look">
              <span className="qb-looklabel">{lookLabel}</span>
              {editLook ? (
                <textarea className="ws-input ns-scroll qb-lookedit" autoFocus rows={3}
                          defaultValue={sel.identity_line ?? sel.summary ?? ""}
                          onKeyDown={(e) => { if (e.key === "Escape") { e.currentTarget.value = sel.identity_line ?? ""; e.currentTarget.blur(); } }}
                          onBlur={async (e) => {
                            setEditLook(false);
                            const v = e.target.value;
                            if (kind === "lore" ? v !== (sel.summary ?? "") : v !== (sel.identity_line ?? "")) {
                              await saveEntry(sel.id, kind === "lore" ? { summary: v } : { identity_line: v });
                              reload();
                            }
                          }} />
              ) : (
                <button className={"qb-looktext" + ((kind === "lore" ? sel.summary : sel.identity_line) ? "" : " ph")}
                        onClick={() => setEditLook(true)} title="Click to edit">
                  {(kind === "lore" ? sel.summary : sel.identity_line)
                    || (kind === "lore" ? "No summary yet. The planner sees this line." : "No identity line yet, so the look will drift between shots.")}
                </button>
              )}
            </div>
            {kind === "character" && (
              <div className="qb-voice">
                <button className="qb-play" disabled={!voiceAsset} onClick={togglePlay}
                        aria-label={playing ? `Pause ${sel.name}'s voice` : `Play ${sel.name}'s voice`}>
                  {playing ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" style={{ marginLeft: 2 }} />}
                </button>
                {voiceAsset && (
                  <audio ref={audio} src={assetUrl(voiceAsset) ?? undefined} preload="none"
                         onEnded={() => setPlaying(false)} onPause={() => setPlaying(false)} />
                )}
                <span className="qb-voicemain" title={typeof doc.voice === "string" ? doc.voice : undefined}>
                  <span className="qb-voicename">
                    <span className="qb-desk">Voice</span>
                    <span className="qb-phone">{typeof doc.voice === "string" && doc.voice ? doc.voice : "Voice"}</span>
                  </span>
                  <span className="qb-voicesub">
                    {engine?.brand && <BrandIcon brand={engine.brand} size={15} />}
                    {!voiceAsset ? "No voice clip yet"
                      : engine ? (engine.id === "breeze" || engine.id === "qwen" ? `Designed on ${engine.name}` : `${engine.name} voice`)
                      : "Recorded"}
                  </span>
                </span>
                <Wave peaks={voiceAsset?.meta?.peaks} />
                <button className="ws-ghost qb-change" onClick={() => setVoiceOpen((v) => !v)}
                        aria-expanded={voiceOpen}>
                  {voiceOpen ? "Done" : voiceAsset ? "Change" : "Add a voice"}
                </button>
              </div>
            )}
            {kind === "character" && voiceOpen && (
              <div className="qb-voiceedit">
                <BibleVoiceClip
                  entry={sel}
                  asset={voiceAsset}
                  onSaveDoc={async (key, val) => {
                    // Merge onto the row as it is NOW, not as this render saw
                    // it: two quick picks would otherwise drop the first.
                    const { data: row } = await supabase.from("bible_entries")
                      .select("doc").eq("id", sel.id).maybeSingle();
                    const cur = ((row as { doc?: Record<string, unknown> } | null)?.doc ?? doc);
                    await saveEntry(sel.id, { doc: { ...cur, [key]: val } } as Partial<BibleEntry>);
                    reload();
                  }}
                  onChanged={reload} />
              </div>
            )}
            {kind === "lore" && (
              <button className="ws-ghost qb-btn" style={{ alignSelf: "flex-start" }} onClick={() => openSheet(sel.id)}>
                <FileText size={14} aria-hidden="true" /> Open the entry
              </button>
            )}
          </div>
        </div>
      )}

      {sel && kind !== "lore" && (
        <div className="qb-row2">
          <section className="qb-sec qb-sheets">
            <div className="qb-sechead">
              <h3>Reference sheets</h3>
              <span>{kind === "character" ? "The director keeps them on model with these"
                : kind === "environment" ? "Every shot set here is drawn from these"
                : "Every shot it is in is drawn from these"}</span>
            </div>
            <div className="qb-sheetrow">
              {selLinks.map((l, i) => {
                const a = assetOf(l.asset_id);
                const wide = l.role === "turnaround" || l.role === "coverage";
                return (
                  <figure key={`${l.asset_id}:${l.role}`} className={"qb-sheet" + (wide ? " wide" : "")}>
                    <button onClick={() => setLightbox(Math.max(0, sheetAssets.findIndex((x) => x.id === a?.id)) )}
                            title="View larger" disabled={!a}>
                      {a ? <img src={assetUrl(a) ?? undefined} alt="" loading="lazy" /> : <ImageIcon size={18} aria-hidden="true" />}
                    </button>
                    <figcaption>{roleWord(l.role, sheet.roles)}{i > 0 && selLinks[i - 1].role === l.role ? ` ${selLinks.filter((x, j) => j <= i && x.role === l.role).length}` : ""}</figcaption>
                  </figure>
                );
              })}
              <Dropdown width={240}
                trigger={({ toggle }) => (
                  <button className="qb-addsheet" onClick={toggle}>
                    <Plus size={16} aria-hidden="true" /> Add a sheet
                  </button>
                )}>
                {(close) => (
                  <>
                    <button className="ws-menu-row" onClick={() => { close(); openSheet(sel.id); }}>
                      Draw one on the full sheet…
                    </button>
                    <button className="ws-menu-row" onClick={() => { close(); setPicking(true); }}>
                      Choose a picture from the library…
                    </button>
                  </>
                )}
              </Dropdown>
            </div>
          </section>
          {(kind === "character" || kind === "environment") && (
            <section className="qb-sec qb-refmod">
              <div className="qb-sechead">
                <h3>Reference module</h3>
                <span>For H3 shots</span>
              </div>
              <div className="qb-refmodcard">
                <BibleRefMods entry={sel} links={links} assets={data?.assets ?? new Map()} onChanged={reload} />
              </div>
            </section>
          )}
        </div>
      )}

      {outfits.length > 0 && sel && (
        <section className="qb-sec">
          <div className="qb-sechead">
            <h3>Outfits</h3>
            <span>Cast an outfit per scene</span>
          </div>
          <div className="qb-sheetrow">
            {outfits.map((o) => {
              const a = assetOf(anchorLink(o, links)?.asset_id);
              return (
                <figure key={o.id} className="qb-sheet">
                  <button onClick={() => setSelId(o.id)} title={`Show ${o.name}`}>
                    {a ? <img src={assetUrl(a) ?? undefined} alt="" loading="lazy" /> : <Shirt size={18} aria-hidden="true" />}
                  </button>
                  <figcaption>{o.name.replace(`${sel.name} — `, "").replace(`${sel.name} - `, "")}</figcaption>
                </figure>
              );
            })}
          </div>
        </section>
      )}

      <LoreShelf projectId={projectId} />

      {lightbox != null && sheetAssets.length > 0 && (
        <Lightbox assets={sheetAssets} index={Math.min(lightbox, sheetAssets.length - 1)}
                  onClose={() => setLightbox(null)}
                  onStep={(d) => setLightbox((cur) => stepIndex(cur ?? 0, d, sheetAssets.length) ?? 0)} />
      )}
      {picking && sel && createPortal(
        <AssetPickerModal projectId={projectId} title={`Add a sheet to ${sel.name}`}
                          kindFilter="image"
                          onPick={(picks) => { if (picks[0]) void attachPicked(picks[0].asset.id); }}
                          onClose={() => setPicking(false)} />,
        document.body)}
      {outfit && sel && (
        <NewOutfitDialog entry={sel} settings={data?.settings ?? null} projectStyle={data?.style ?? null}
                         onClose={() => setOutfit(false)}
                         onDone={(msg) => { setOutfit(false); setNote(msg); reload(); }} />
      )}
      {redrawAsk && (
        <RedrawSheetsDialog
          characters={redrawableEntries.filter((e) => e.kind === "character").length}
          environments={redrawableEntries.filter((e) => e.kind === "environment").length}
          props={redrawableEntries.filter((e) => e.kind === "prop").length}
          busy={bulkQueuing}
          onCancel={() => setRedrawAsk(false)}
          onConfirm={() => void redrawAllSheets()} />
      )}
    </div>
  );
}

/** A new outfit: a castable character entry that shares this one's face. Its
 *  body sheet renders as an identity-preserving EDIT of this entry's full body
 *  (the Krea 2 Identity Edit LoRA when installed — an undeclared key is
 *  dropped by the worker, never fatal), anchored late so it works even while
 *  the parent's sheets are still rendering. The same writes as the sheet's
 *  own "New outfit variant" (BibleEntryModal `makeOutfit`), with the
 *  project's default image model. */
function NewOutfitDialog({ entry, settings, projectStyle, onClose, onDone }: {
  entry: BibleEntry; settings: ProjectSettings | null; projectStyle: string | null;
  onClose: () => void; onDone: (msg: string) => void;
}) {
  const [name, setName] = useState("");
  const [look, setLook] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const doc = (entry.doc ?? {}) as Record<string, unknown>;
  const make = async () => {
    setBusy(true); setErr(null);
    try {
      const lk = look.trim();
      const vname = `${entry.name} — ${name.trim()}`.slice(0, 80);
      const base = (entry.identity_line || entry.name).replace(/\.$/, "");
      const { data: v, error } = await supabase.from("bible_entries").insert({
        project_id: entry.project_id, kind: "character", name: vname,
        summary: `${entry.name} in ${name.trim()}`,
        identity_line: `${base}; now wearing ${lk}`,
        doc: { variant_of: entry.id, outfit: lk,
               ...(typeof doc.voice === "string" && doc.voice ? { voice: doc.voice } : {}) },
        status: entry.status === "confirmed" ? "confirmed" : "draft",
      }).select("id").single();
      if (error) throw new Error(error.message);
      const chosen = resolveDefaults(settings).image_model;
      const style = styleTextFor(settings, projectStyle).text || undefined;
      await enqueueJob({
        kind: "image_gen", lane: "gpu", priority: 20,
        project_id: entry.project_id ?? undefined, model_id: chosen,
        payload: {
          prompt: `Change only the clothing: now wearing ${lk}. Keep the face, hair, build and pose identical.`,
          prompt_spec: { kind: "character", role: "full_body", name: vname,
                         identity: `${base}; now wearing ${lk}`, style },
          mode: "edit", denoise: 0.75,
          anchor_entry_id: entry.id, anchor_roles: ["full_body", "face"],
          loras: [{ key: "identity", strength: 1.0 }],
          model_key: modelKeyOf(chosen),
          width: 1024, height: 1024,
          auto_accept: true,
          label: `${vname} · full body`,
          target: { bible_entry_id: (v as { id: string }).id, role: "full_body", slot: 0 },
        },
      });
      onDone(`Created "${vname}". Its face stays anchored to ${entry.name}'s face sheet.`);
    } catch (e) {
      setErr(String((e as Error).message || e).slice(0, 160));
      setBusy(false);
    }
  };
  return createPortal(
    <ModalShell z={150} width={460} icon={<Shirt size={15} />} title={`New outfit for ${entry.name}`}
                onClose={busy ? () => {} : onClose}
                footer={(
                  <>
                    <span style={{ flex: 1 }} />
                    <button className="ws-ghost" onClick={onClose} disabled={busy}>Cancel</button>
                    <button className="ws-primary" disabled={busy || !name.trim() || !look.trim()} onClick={() => void make()}>
                      {busy ? <Loader2 size={14} className="ns-spin" /> : <Shirt size={14} />}
                      {busy ? "Making it…" : "Make the outfit"}
                    </button>
                  </>
                )}>
      <div className="qb-outfitbody">
        <label>
          <span>Name</span>
          <input className="ws-input" autoFocus value={name} placeholder="Travel-worn survivor"
                 onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          <span>What they are wearing</span>
          <textarea className="ws-input" rows={3} value={look}
                    placeholder="A torn grey parka over the black hoodie, mud to the knees"
                    onChange={(e) => setLook(e.target.value)} />
        </label>
        <p>Same face and body as {entry.name}. Its full-body sheet is drawn from {entry.name}'s, so the face holds.</p>
        {err && <p className="bad">Couldn't make the outfit. {err}</p>}
      </div>
    </ModalShell>,
    document.body);
}

export default BibleView;
