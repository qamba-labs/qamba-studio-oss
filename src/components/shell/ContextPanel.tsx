// The left-hand context panel: one body for every rail button, functional —
// no empty placeholders. Panels: Shots (block tree, drag to lanes), Cast &
// references (draggable face/asset palette that feeds the generate dock),
// Audio & voice studio (TTS voiceover jobs into A1/A2/A3-ready assets),
// Render queue (live jobs + retry), Project settings
// (style presets, model defaults and the post-processing chain every clip
// inherits), Quick media bin (recent assets, drag to lanes), the project log
// (each row of the open local project's project.json, as an item).
//
// Mounted on every project view (Workspace.tsx), not just the timeline —
// the panels that need an episode show an empty state when there isn't one.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import {
  Check, ChevronDown, FileText, FolderOpen, ImageOff, Loader2, MoreHorizontal,
  PanelLeft, Play, Plus, RefreshCw, RotateCcw, Square, Users, Wand2, X,
} from "lucide-react";
import Dropdown from "../ui/Dropdown";
import { LoraStack, styleLoras, validLoras } from "../ui/ImageModelPicker";
import TieredModelMenu, { type Quality } from "../ui/TieredModelMenu";
import StylePresetGrid from "../ui/StylePresetGrid";
import AspectGlyph from "../ui/AspectGlyph";
import { ratioOf } from "../../lib/resolution";
import { earlyFrameUrl, isMovingImage, mediaLabel, stillIdOf, thumbKind } from "../../lib/assetThumb";
import { useLocalEngine } from "../../hooks/useLocalEngine";
import { useMarkedCatalog } from "../../hooks/useSheetModels";
import PostChainToggles from "../ui/PostChainToggles";
import PostRefPicker from "../ui/PostRefPicker";
import PostOptionsPanel from "../ui/PostOptionsPanel";
import { activeOps, normalizePostOptions, POST_OP } from "../../lib/postChain";
import "../../styles/redesign.css";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { useJobCancel } from "../../hooks/useJobCancel";
import { useJobRetry, isRetryable } from "../../hooks/useJobRetry";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { supabase } from "../../lib/supabase";
import { appDataDir } from "../../lib/desktop";
import { localStoreFor } from "../../lib/localPlane";
import { projectLog, type LogSection } from "../../lib/projectLog";
import { assetUrl, loadAssets } from "../../lib/db/assets";
import { loadCatalog } from "../../lib/catalog";
import { chunkIds, clipOf, shotAssetIds, shotTakeOf, shotTakePlan } from "../../lib/shotsRail";
import {
  enqueueJob, loadRecentJobs, queueBlockRender,
} from "../../lib/db/jobs";
import { createManualBlock } from "../../lib/db/director";
import {
  resolveDefaults, saveProjectSettings, STYLE_PRESETS, styleTextFor,
  type ProjectSettings, type StylePreset,
} from "../../lib/projectSettings";
import { DIALOGUE_MODES, dialogueModeDef } from "../../lib/dialogueMode";
import { useVideoLoras } from "../../hooks/useVideoLoras";
import { jobLabel, ST } from "../../lib/jobMeta";
import { displayBlockStatus } from "../../lib/staleBlocks";
import JobPromptModal, { JobPromptButton } from "./JobPromptModal";
import type {
  Asset, BibleEntry, BlockTake, Episode, GenerationBlock, Job, ModelCatalogRow,
} from "../../lib/db/types";
import { AudioVoiceStudio } from "./AudioVoiceStudio";
import JobPreview from "./JobPreview";
import { blockRef } from "../../../director/refs.js";
import { blockKind, blockLabel } from "../../lib/blockKind";
import { fmtRemaining } from "../../lib/etaModel";

export { ST };

/** Status as a WORD beside its dot — colour alone is not a status (COSTU-53). */
const STATUS_WORD: Record<string, string> = {
  planned: "Planned", queued: "Queued", generating: "Rendering",
  generated: "Generated", failed: "Failed", stale: "Out of date",
};

const ASPECTS = ["16:9", "9:16", "1:1", "4:3"];

/** One clickable + draggable media row: thumb, name, meta, actions. */
/** A thumbnail <img> that says "not reachable" in the app's own terms when
 *  the file is not there, instead of the browser's broken-image glyph. */
function ThumbImg({ src }: { src: string | null | undefined }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [src]);
  if (!src || failed) {
    return (
      <i title="This file could not be loaded"
         style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--low)" }}>
        <ImageOff size={12} />
      </i>
    );
  }
  return <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} />;
}

function MediaRow({
  asset, label, sub, actions, still,
  onClick, onDragStart, playing, onPlay,
}: {
  asset: Asset;
  label: string;
  sub?: string;
  actions?: React.ReactNode;
  /** A moving image's own extracted frame, when one is on hand (assetThumb). */
  still?: Asset | null;
  onClick?: () => void;
  onDragStart?: (e: React.DragEvent) => void;
  playing?: boolean;
  onPlay?: (a: Asset) => void;
}) {
  const url = assetUrl(asset);
  // WHAT TO DRAW is decided by kind AND content, not by `kind === "video"`:
  // a timeline render is kind `render` and came out as a broken <img>.
  const tk = thumbKind(asset, still);
  return (
    <div className="ws-shot" style={{ cursor: onClick ? "pointer" : "grab" }}
         draggable={!!onDragStart}
         onDragStart={onDragStart}
         onClick={onClick}
         title={onDragStart ? "Drag onto a timeline lane (A1–A3 for audio), or drop into the generate dock" : undefined}>
      <span className="th">
        {tk === "audio"
          ? <i style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--low)" }}>
              {playing ? <Square size={10} /> : <Play size={10} />}
            </i>
          : tk === "still"
            ? <ThumbImg src={assetUrl(still!)} />
          : tk === "video"
            // `#t=` asks for a frame up front — a seek, which is what a
            // never-played element in a list of them was missing — and the
            // handler below is the fallback for an engine that ignores it.
            ? <video src={earlyFrameUrl(url)} muted preload="metadata" playsInline
                     onLoadedMetadata={(e) => {
                       const v = e.currentTarget;
                       if (v.duration && v.currentTime < 0.05) v.currentTime = Math.min(0.1, v.duration / 2);
                     }} />
          : tk === "picture"
            ? <ThumbImg src={url} />
            : <i style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--low)" }}>
                <FileText size={12} />
              </i>}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span className="nm">{label}</span>
        <span className="mt">{sub ?? asset.kind}</span>
      </span>
      {asset.kind === "audio" && (
        <button className="act" title="Preview"
                onClick={(e) => { e.stopPropagation(); onPlay?.(asset); }}>
          {playing ? <Square size={10} /> : <Play size={10} />}
        </button>
      )}
      {actions}
    </div>
  );
}

/** Tiny inline audio player: one preview at a time, across the panel. */
function useAudioPreview() {
  const [playingId, setPlayingId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const toggle = (a: Asset) => {
    if (playingId === a.id) { audioRef.current?.pause(); audioRef.current = null; setPlayingId(null); return; }
    audioRef.current?.pause();
    const el = new Audio(assetUrl(a) ?? undefined);
    el.onended = () => { setPlayingId(null); audioRef.current = null; };
    audioRef.current = el;
    void el.play().catch(() => setPlayingId(null));
    setPlayingId(a.id);
  };
  useEffect(() => () => { audioRef.current?.pause(); }, []);
  return { playingId, toggle };
}

const dragData = (e: React.DragEvent, asset: Asset) => {
  e.dataTransfer.setData("application/x-qamba-asset", asset.id);
  e.dataTransfer.effectAllowed = "copy";
};

interface ShotHover {
  blockId: string;
  rect: DOMRect;
  asset: Asset;
  label: string;
  sub?: string;
}

/* ─────────────────────────────────────────────── what the panel fetches ── */
//
// ONE QUERY PER KIND OF DATA, each ENABLED only while the panel that draws it
// is open. This used to be a single loader that fetched everything every panel
// might want — blocks, every take, an asset row per take and per clip, the
// bible, the recent jobs, the pod heartbeat, the project row, the catalog —
// subscribed to nine tables, and running even with the panel collapsed. The
// pod writes `jobs` progress every ~2.3 s and `pod_status` every ~5.3 s during
// a render pass, so each tick re-ran the whole thing: ~16 REST calls and
// ~1.3 MB, 241 times in five minutes, from a hidden tab on 2026-09-25 — the
// storm that took the API down (see hooks/liveSchedule.ts). Now a progress
// tick costs the Shots rail one `jobs` read, throttled, and a heartbeat costs
// it nothing: it does not draw the pod.

/** Columns the Shots rail reads off a block — not `*`. Measured on the storm's
 *  own storyboard (145 blocks): whole rows are 793 kB, of which
 *  `compiled_prompt` is 493 kB and `ref_plan` 126 kB, and this rail draws
 *  neither; `select=*` was the slowest query of every run, ~800 ms at the
 *  origin. `params` stays — `blockKind` reads it. */
const SHOT_BLOCK_COLS = "id,storyboard_id,idx,status,t_start_ms,t_end_ms,mode,active_take_id,params";
type ShotBlockRow = Pick<GenerationBlock,
  "id" | "storyboard_id" | "idx" | "status" | "t_start_ms" | "t_end_ms" | "mode" | "active_take_id" | "params">;

interface ShotsData {
  blocks: ShotBlockRow[];
  takeById: Map<string, BlockTake>;
  /** The takes of blocks with NO active take, one per block — see shotsRail. */
  takeByBlockId: Map<string, BlockTake>;
  assetById: Map<string, Asset>;
}

/** `select cols where column in (ids)`, in URL-sized runs. A run that fails
 *  contributes nothing rather than failing the panel: the rail draws what it
 *  can, as it always has. */
async function selectIn<T>(table: string, column: string, ids: string[], cols = "*"): Promise<T[]> {
  if (!ids.length) return [];
  const res = await Promise.all(
    chunkIds(ids).map((chunk) => supabase.from(table).select(cols).in(column, chunk)));
  return res.flatMap((r) => ((r.data ?? []) as unknown as T[]));
}

async function loadShots(episodeId: string): Promise<ShotsData> {
  const { data: sbs } = await supabase.from("storyboards").select("id")
    .eq("episode_id", episodeId).order("created_at", { ascending: false }).limit(1);
  const sbId = (sbs as { id: string }[] | null)?.[0]?.id;
  const blocks = sbId
    ? ((await supabase.from("generation_blocks").select(SHOT_BLOCK_COLS)
        .eq("storyboard_id", sbId).order("idx")).data ?? []) as unknown as ShotBlockRow[]
    : [];
  // The clips are read at RUN time. Captured in the loader's closure they were
  // the clips of whenever the loader was made, and the old one fetched assets
  // for a cut that was no longer on screen.
  const clips = useTimelineStore.getState().clips;
  const plan = shotTakePlan(blocks);
  const [active, fallback] = await Promise.all([
    selectIn<BlockTake>("block_takes", "id", plan.takeIds),
    selectIn<BlockTake>("block_takes", "block_id", plan.fallbackBlockIds),
  ]);
  const takeById = new Map([...active, ...fallback].map((t) => [t.id, t]));
  const takeByBlockId = new Map(fallback.map((t) => [t.block_id, t]));
  const assets = await selectIn<Asset>("assets", "id",
    shotAssetIds(blocks, clips, takeById, takeByBlockId));
  return { blocks, takeById, takeByBlockId, assetById: new Map(assets.map((a) => [a.id, a])) };
}

interface CastData {
  entries: BibleEntry[];
  links: { entry_id: string; asset_id: string; role: string }[];
  assetById: Map<string, Asset>;
}

async function loadCast(projectId: string): Promise<CastData> {
  const { data: rows } = await supabase.from("bible_entries").select("*")
    .eq("project_id", projectId).order("kind").order("name");
  const entries = (rows ?? []) as BibleEntry[];
  const { data: links } = entries.length
    ? await supabase.from("bible_assets").select("*").in("entry_id", entries.map((e) => e.id)).order("slot")
    : { data: [] };
  const linkRows = (links ?? []) as CastData["links"];
  const assets = await selectIn<Asset>("assets", "id", [...new Set(linkRows.map((l) => l.asset_id))]);
  return { entries, links: linkRows, assetById: new Map(assets.map((a) => [a.id, a])) };
}

/** Every kind the audio studio renders — its result rows resolve a job's output
 *  through the asset map, so a kind missing here shows as a permanently
 *  "queued" row long after the render finished. */
const AUDIO_OUTPUT_KINDS = new Set(["tts", "sfx_gen", "music_gen"]);

export default function ContextPanel({ episode, projectId }: { episode: Episode | null; projectId: string }) {
  const ws = useWorkspaceStore();
  const nav = useNavigate();
  const [adding, setAdding] = useState(false);
  const [addErr, setAddErr] = useState<string | null>(null);
  // Retry is a paid render one click from a row you navigate with, so the
  // first press ARMS it and only the second queues (COSTU-53: no accidental
  // generation). Disarms by itself.
  const [armedRetry, setArmedRetry] = useState<string | null>(null);
  // The confirm appears where the retry icon was, so the second click of a
  // DOUBLE-click lands on it — measured queueing a render from one gesture.
  // A press that arrives this soon after arming is the same gesture, and is
  // swallowed; a deliberate second press is never that fast.
  const armedAt = useRef(0);
  const ARM_GUARD_MS = 500;
  useEffect(() => {
    if (!armedRetry) return;
    const t = setTimeout(() => setArmedRetry(null), 4000);
    return () => clearTimeout(t);
  }, [armedRetry]);
  const [note, setNote] = useState<{ msg: string; bad: boolean } | null>(null);
  const select = useTimelineStore((s) => s.select);
  // Subscribed, not read once: the row that is lit must follow the selection
  // after a take lands or a clip is split (COSTU-53).
  const selectedClipId = useTimelineStore((s) => s.selectedClipId);
  const clips = useTimelineStore((s) => s.clips);
  const tlAssets = useTimelineStore((s) => s.assets);
  const { playingId, toggle } = useAudioPreview();

  const [shotHover, setShotHover] = useState<ShotHover | null>(null);
  const shotHoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const openShotHover = (h: Omit<ShotHover, "rect">, el: HTMLElement) => {
    if (shotHoverTimer.current) clearTimeout(shotHoverTimer.current);
    const rect = el.getBoundingClientRect();
    shotHoverTimer.current = setTimeout(() => setShotHover({ ...h, rect }), 120);
  };
  const closeShotHover = () => {
    if (shotHoverTimer.current) clearTimeout(shotHoverTimer.current);
    shotHoverTimer.current = setTimeout(() => setShotHover(null), 140);
  };
  const holdShotHover = () => {
    if (shotHoverTimer.current) clearTimeout(shotHoverTimer.current);
  };

  // WHICH PANEL IS OPEN decides what is fetched. A collapsed panel, and every
  // panel but the one showing, costs nothing — each query below is switched
  // off, keeping what it last had, until its panel is back on screen.
  const open = ws.panelOpen;
  const onShots = open && ws.panel === "shots" && !!episode;
  const onRefs = open && ws.panel === "refs";
  const onAudio = open && ws.panel === "audio";
  const onQueue = open && ws.panel === "queue";
  const onModels = open && ws.panel === "models";
  const onLibrary = open && ws.panel === "library";

  // BELOW 1240px THE PANEL IS A DRAWER over the stage (workspace.css). It used
  // to be display:none there while the icon rail went on lighting up — six
  // buttons that did nothing. A drawer is dismissed the way every other
  // overlay here is: Escape, or a press outside it. Only when it really is the
  // workspace's panel (a child of .ws-body): the /ui/ harness mounts it alone.
  const asideRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1240px)");
    const isDrawer = () =>
      mq.matches && !!asideRef.current?.parentElement?.classList.contains("ws-body");
    const close = () => useWorkspaceStore.getState().set("panelOpen", false);
    // Opening the app on a narrow window must not start with the stage covered.
    if (open && isDrawer() && !drawerSeen) close();
    drawerSeen = true;
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !isDrawer()) return;
      if (document.querySelector('[aria-modal="true"]')) return;   // a modal owns Escape
      close();
    };
    const onDown = (e: PointerEvent) => {
      if (!isDrawer()) return;
      const t = e.target as Element | null;
      // Portalled menus and dialogs opened FROM the panel are not "outside" it.
      if (!t?.closest || t.closest(".ws-panel, .ws-rail, .ws-menu, .ws-scrim, .ws-hover, [role='dialog']")) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [open]);

  // The rail. It re-runs when a block, a take or the storyboard changes —
  // which is when a thumbnail or a block status can — and NOT on `jobs` or
  // `pod_status`: those two ticked every few seconds for the whole of a render
  // pass and each tick rebuilt all of it. Job status reaches the rail through
  // the jobs query below.
  const { data: shots, loading: shotsLoading, error: shotsErr, reload: reloadShots } = useLiveQuery(
    () => (episode ? loadShots(episode.id) : Promise.resolve(null)),
    ["generation_blocks", "block_takes", "storyboards"],
    [episode?.id], 400, 0, { enabled: onShots, minIntervalMs: 2000 });
  // Recent jobs: the rail's running/queued marks, the queue list and the
  // audio studio's result rows. A progress tick does change it, so it is
  // throttled rather than dropped — the queue panel draws the progress.
  // `projectId` is a dep although the query does not name it: a local
  // project's jobs are on another plane (chosen by the URL), so switching
  // project is a different question.
  const { data: jobsData } = useLiveQuery(
    () => loadRecentJobs(60), ["jobs"], [projectId], 400, 0,
    { enabled: onShots || onAudio || onQueue, minIntervalMs: 1500 });
  const jobs = useMemo(() => (jobsData ?? []) as Job[], [jobsData]);
  // The cast and its sheets: the refs palette, the rail's "In this episode"
  // faces, the audio studio's speakers.
  const { data: castData } = useLiveQuery(
    () => loadCast(projectId), ["bible_entries", "bible_assets"], [projectId], 400, 0,
    { enabled: onShots || onRefs || onAudio, minIntervalMs: 2000 });
  // `.data`, not the builder, on the project row: awaiting a PostgREST query
  // yields the {data, error} envelope, and indexing that as if it were the
  // rows gave undefined every time — this panel once rendered the built-in
  // defaults for every project because of it.
  const { data: project, reload: reloadProject } = useLiveQuery(
    async () => (await supabase.from("projects").select("settings,style,title")
      .eq("id", projectId).maybeSingle()).data as
        { settings?: ProjectSettings; style?: string; title?: string } | null,
    ["projects"], [projectId], 400, 0, { enabled: onModels || onAudio });
  // Cached module-side: a round trip once per session.
  const { data: catalogData } = useLiveQuery(
    () => loadCatalog(), [], [], 400, 0, { enabled: onModels || onAudio });
  const { data: recentData } = useLiveQuery(
    () => loadAssets({ projectId, limit: 24 }), ["assets"], [projectId], 400, 0,
    { enabled: onLibrary || onAudio, minIntervalMs: 2000 });
  // The audio studio's finished renders, keyed on the ids themselves: an
  // output appearing IS the change, and nothing else about those rows moves.
  const audioOutKey = useMemo(() => [...new Set(jobs
    .filter((j) => AUDIO_OUTPUT_KINDS.has(j.kind))
    .map((j) => j.output_asset_id).filter(Boolean) as string[])].sort().join(","), [jobs]);
  const { data: audioOut } = useLiveQuery(
    () => selectIn<Asset>("assets", "id", audioOutKey ? audioOutKey.split(",") : []),
    [], [audioOutKey], 400, 0, { enabled: onAudio });
  // The studio resolves a job's output — and a re-scored clip's source —
  // through one map: its own outputs, plus the takes and sheets the other
  // panels already hold. Nothing extra is fetched for the second half; a
  // source that is not here is looked up when it is asked for.
  const audioAssetById = useMemo(() => new Map<string, Asset>([
    ...(shots?.assetById ?? []), ...(castData?.assetById ?? []),
    ...((audioOut ?? []).map((a) => [a.id, a] as [string, Asset])),
  ]), [shots, castData, audioOut]);
  // Memoized so the settings rail's optimistic overlay is not re-checked on
  // every render: `?? {}` would be a new object each time.
  const projectSettings = useMemo(
    () => (project ? (project.settings ?? {}) as ProjectSettings : undefined), [project]);

  if (!ws.panelOpen) return null;

  const blocks = shots?.blocks ?? [];
  // Counted the way the rows below word it: a stale block that still has its
  // take reads "Generated" there, so it is kept here too.
  const kept = blocks.filter((b) => displayBlockStatus(b.status, !!b.active_take_id) === "generated").length;
  const totalMs = blocks.length ? blocks[blocks.length - 1].t_end_ms : 0;
  const jobFor = (id: string) =>
    jobs.find((j) => (j.payload as { block_id?: string })?.block_id === id);
  const clipForBlock = (id: string) => clipOf(clips, id);
  const assetsOf = (entryId: string): Asset[] =>
    (castData?.links ?? []).filter((l) => l.entry_id === entryId)
      .map((l) => castData?.assetById.get(l.asset_id)).filter((a): a is Asset => !!a);
  const faceOf = (entry: BibleEntry): Asset | null => {
    const list = assetsOf(entry.id);
    if (!list.length) return null;
    const role = (id: string) => castData?.links.find((l) => l.asset_id === id)?.role;
    if (entry.kind === "character") {
      return list.find((a) => role(a.id) === "face") ?? list.find((a) => role(a.id) === "master") ?? list[0];
    }
    return list.find((a) => role(a.id) === "master") ?? list[0];
  };
  const cast = (castData?.entries ?? []).filter((e) => e.kind === "character");
  const locations = (castData?.entries ?? []).filter((e) => e.kind === "environment");
  const otherEntries = (castData?.entries ?? []).filter((e) => e.kind !== "character" && e.kind !== "environment");
  const catalog = (catalogData ?? []) as ModelCatalogRow[];
  const recent = (recentData ?? []) as Asset[];
  const libraryHref = episode
    ? `/project/${projectId}/ep/${episode.id}/library` : "/library";

  const panelTitle: Record<string, string> = {
    shots: `Shots${episode ? ` · ${episode.code}` : ""}`,
    refs: "Cast & references", audio: "Audio & voice studio",
    queue: "Render queue & GPU", models: "Project settings", library: "Quick media bin",
    file: "Log",
  };
  const say = (msg: string, bad = true) => setNote({ msg, bad });

  return (
    <aside ref={asideRef} className="ws-panel ns-scroll" aria-label={panelTitle[ws.panel] ?? "Panel"}>
      <div className="ws-panel-head">
        <h2 className="ws-mlabel" style={{ margin: 0 }}>{panelTitle[ws.panel] ?? "Panel"}</h2>
        {ws.panel === "refs" && !!ws.refShelf.length && (
          <span className="ws-pill" title="References queued for the generate composer (opens on the library view)">
            <Plus size={10} /> {ws.refShelf.length}
          </span>
        )}
        <span style={{ flex: 1 }} />
        <button title="Close panel" aria-label="Close panel" onClick={() => ws.toggle("panelOpen")}>
          <PanelLeft size={13} aria-hidden />
        </button>
      </div>

      {note && (
        <div className={"ws-panelnote " + (note.bad ? "bad" : "ok")} onClick={() => setNote(null)}>
          {note.msg}
        </div>
      )}

      {/* ═══════════════════════════════════════════════════ SHOTS ═══════════ */}
      {ws.panel === "shots" && (
        episode ? (
          <>
            <div style={{ padding: "11px 12px 6px", display: "flex", flexDirection: "column", gap: 7 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                {/* No count until there is something counted: "0 blocks" over a
                    list that is still loading, or failed to, is an invented
                    number. */}
                {shots ? (
                  <>
                    <span style={{ fontSize: 12.5, color: "var(--mid)" }}>
                      {blocks.length} blocks · {(totalMs / 1000).toFixed(1)}s
                    </span>
                    <span className="mono" style={{ fontSize: 12, fontWeight: 600, color: "var(--st-generated-ink)" }}>{kept} kept</span>
                  </>
                ) : (
                  <span style={{ fontSize: 12.5, color: "var(--mid)" }} role="status">
                    {shotsErr ? "Shots unavailable" : "Loading shots…"}
                  </span>
                )}
              </div>
              {/* A glance summary only — every row below says its status in
                  words, so the bar is hidden from assistive tech. */}
              <div className="ws-shotbar" aria-hidden="true">
                {blocks.map((b) => {
                  const st = jobFor(b.id)?.status === "running" ? "generating"
                    : jobFor(b.id)?.status === "queued" ? "queued"
                    : displayBlockStatus(b.status, !!b.active_take_id);
                  return <span key={b.id} title={`${blockRef(b.idx)} · ${STATUS_WORD[st] ?? st}`}
                               style={{ background: ST[st] ?? "var(--low)" }} />;
                })}
              </div>
            </div>

            <div className="ws-shotlist" role="list" aria-label="Blocks in this episode"
                 style={{ padding: "6px 8px 14px", display: "flex", flexDirection: "column", gap: 3 }}>
              {blocks.map((b) => {
                const clip = clipForBlock(b.id);
                const take = shots ? shotTakeOf(b, clip, shots.takeById, shots.takeByBlockId) : null;
                const asset = (take ? shots?.assetById.get(take.asset_id) ?? tlAssets.get(take.asset_id) : null)
                  ?? (clip?.asset_id ? tlAssets.get(clip.asset_id) ?? shots?.assetById.get(clip.asset_id) : null)
                  ?? null;
                const job = jobFor(b.id);
                const dur = ((b.t_end_ms - b.t_start_ms) / 1000).toFixed(1);
                const mode = b.mode ?? "r2v";
                const isVid = !asset || asset.kind === "video" || asset.kind === "render"
                  || (asset.content_type && asset.content_type.startsWith("video/"));
                // The job row is ahead of the block row: the worker only writes
                // `generating` when it claims. Read the job first so a block that
                // is genuinely waiting doesn't sit there saying "planned".
                //
                // `displayBlockStatus` is what keeps `stale` off this rail: the
                // take on the row IS the take that rendered, and colouring it
                // purple while you edit says something is wrong with a shot
                // that is fine. Stale lives on the storyboard and on the
                // director's banner — see lib/staleBlocks.
                const st = job?.status === "running" ? "generating"
                  : job?.status === "queued" && b.status !== "generating" ? "queued"
                  : displayBlockStatus(b.status, !!b.active_take_id);
                const on = !!clip && clip.id === selectedClipId;
                const stWord = STATUS_WORD[st] ?? st;
                const openMain = () => {
                  if (clip) {
                    select(clip.id);
                    if (!ws.inspOpen) ws.set("inspOpen", true);
                    return;
                  }
                  ws.openModal(b.active_take_id
                    ? { kind: "takes", blockId: b.id }
                    : { kind: "prompt", blockId: b.id });
                };
                // Only ever reached as a SECOND step: the armed confirm below,
                // or the touch menu's item (opening the menu is the first).
                const retry = () => queueBlockRender(b.id, {
                  project_id: projectId, episode_id: episode.id, model_id: "h3-local",
                  payload: { auto_activate: true },
                }).then(() => say(`${blockRef(b.idx)} queued for a new render.`, false))
                  .catch((e) => say(`Could not queue ${blockRef(b.idx)}: ${String((e as Error).message).slice(0, 90)}`));
                const label = blockLabel(blockKind(b), b.idx);
                return (
                  // A ROW, not one big button: the actions beside it are real,
                  // focusable buttons, and a button inside a button is neither
                  // (COSTU-53). The main button is what ↑/↓ move between.
                  <div key={b.id} className={"ws-shot sr" + (on ? " on" : "")} data-block-id={b.id}
                       draggable={!!b.active_take_id}
                       onDragStart={(e) => {
                         e.dataTransfer.setData("application/x-qamba-block", b.id);
                         e.dataTransfer.effectAllowed = "copy";
                       }}
                       onPointerEnter={(e) => {
                         if (asset) {
                           openShotHover({
                             blockId: b.id,
                             asset,
                             label: blockLabel(blockKind(b), b.idx),
                             sub: `${blockRef(b.idx)} · ${dur}s · ${stWord}`,
                           }, e.currentTarget);
                         }
                       }}
                       onPointerLeave={closeShotHover}>
                    <button type="button" className="sr-main" data-shot-row
                            aria-current={on ? "true" : undefined}
                            aria-label={`${blockLabel(blockKind(b), b.idx)}, ${dur} seconds, ${stWord}`}
                            title={`${blockRef(b.idx)} · ` + (b.active_take_id
                              ? (clip ? "Select its clip on the timeline · drag onto a lane to place another copy"
                                      : "Open takes · drag onto a timeline lane")
                              : "Open prompt & references")}
                            onKeyDown={(e) => {
                              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
                              e.preventDefault();
                              const rows = [...(e.currentTarget.closest(".ws-shotlist")?.querySelectorAll<HTMLButtonElement>("[data-shot-row]") ?? [])];
                              const i = rows.indexOf(e.currentTarget);
                              const to = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1
                                : Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
                              rows[to]?.focus();
                            }}
                            onClick={openMain}>
                      <span className="th" style={st === "planned" ? { borderStyle: "dashed" } : undefined}>
                        {asset && (
                          isVid ? (
                            <video
                              src={assetUrl(asset) ?? undefined}
                              muted
                              preload="metadata"
                              playsInline
                              onLoadedMetadata={(e) => {
                                const v = e.currentTarget;
                                if (v.duration) v.currentTime = v.duration * 0.35;
                              }}
                            />
                          ) : (
                            <img src={assetUrl(asset) ?? undefined} alt="" loading="lazy" />
                          )
                        )}
                      </span>
                      <span className="sr-txt" style={{ flex: 1, minWidth: 0 }}>
                        {/* "Extension 19", "Chain 17", "Block 20": the same noun
                            the lane and the director use. */}
                        <span className="nm" style={st === "planned" ? { color: "var(--mid)" } : undefined}>
                          {blockLabel(blockKind(b), b.idx)}
                        </span>
                        <span className="mt">
                          {/* No "b5 ·" here: it only repeats the number in the
                              name above (both are idx + 1), and those 33px
                              are what the row actions overlay — with it, a
                              failed row's icons covered "Failed". The ref is
                              in the row's tooltip, for the director's "b5". */}
                          <span className="tc">{dur}s</span>
                          {/* Status is a dot AND a word, never colour alone. */}
                          <span className={"sr-st st-" + st}>
                            {st === "generating"
                              ? <Loader2 size={10} className="ns-spin" aria-hidden="true" />
                              : <i aria-hidden="true" style={{ background: ST[st] ?? "var(--low)" }} />}
                            {stWord}
                          </span>
                        </span>
                      </span>
                    </button>
                    <span className="sr-acts">
                      {b.status === "failed" && (
                        // Retry, for a job that ERRORED. A stale block
                        // deliberately gets none — see lib/staleBlocks. Two
                        // presses: the first arms it and says what it costs.
                        armedRetry === b.id ? (
                          <button type="button" className="sr-act bad armed"
                                  title="Queues a new render of this block on the GPU"
                                  aria-label={`Confirm: render ${blockLabel(blockKind(b), b.idx)} again`}
                                  autoFocus
                                  onKeyDown={(e) => {
                                    if (e.key === "Escape") { e.stopPropagation(); setArmedRetry(null); }
                                    // A held Enter: the repeat would click the
                                    // confirm the first press just focused.
                                    else if (e.repeat) e.preventDefault();
                                  }}
                                  onBlur={() => setArmedRetry(null)}
                                  onClick={() => {
                                    if (performance.now() - armedAt.current < ARM_GUARD_MS) return;
                                    setArmedRetry(null);
                                    void retry();
                                  }}>
                            Render again?
                          </button>
                        ) : (
                          <button type="button" className="sr-act bad" title="Retry this render (asks before queueing)"
                                  aria-label={`Retry the render of ${blockLabel(blockKind(b), b.idx)}`}
                                  onClick={() => { armedAt.current = performance.now(); setArmedRetry(b.id); }}>
                            <RefreshCw size={12} aria-hidden />
                          </button>
                        )
                      )}
                      {/* While a retry is armed it is the only action on the
                          row, so the question has room and nothing sits beside
                          it to be pressed by mistake. */}
                      {armedRetry !== b.id && (
                        <>
                          <button type="button" className="sr-act" title="Choose a take from the library"
                                  aria-label={`Choose a take from the library for ${blockLabel(blockKind(b), b.idx)}`}
                                  onClick={() => ws.openModal({ kind: "pickTake", blockId: b.id, clipId: clip?.id })}>
                            <FolderOpen size={12} aria-hidden />
                          </button>
                          <button type="button" className="sr-act" title="Prompt & references"
                                  aria-label={`Prompt and references for ${blockLabel(blockKind(b), b.idx)}`}
                                  onClick={() => ws.openModal({ kind: "prompt", blockId: b.id })}>
                            <Wand2 size={12} aria-hidden />
                          </button>
                        </>
                      )}
                    </span>
                    {/* TOUCH: one 44px menu instead of three buttons. At 44px
                        each they would take 146px of a 269px row and crush the
                        name and status; at 26px they are too small to hit.
                        Opening the menu is the first press, so "Render again"
                        inside it is already the confirming second. */}
                    <span className="sr-more">
                      <Dropdown width={236} align="right"
                        trigger={({ open, toggle }) => (
                          <button type="button" className="sr-act" onClick={toggle}
                                  aria-haspopup="menu" aria-expanded={open}
                                  aria-label={`Actions for ${label}`}>
                            <MoreHorizontal size={15} aria-hidden />
                          </button>
                        )}>
                        {(close) => (
                          <div role="menu" aria-label={`Actions for ${label}`} className="sr-menu"
                               style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                            {b.status === "failed" && (
                              <button type="button" role="menuitem" className="ws-menu-row"
                                      onClick={() => { close(); void retry(); }}>
                                <RefreshCw size={13} aria-hidden style={{ color: "var(--red-ink)", flex: "none" }} />
                                <span style={{ flex: 1, minWidth: 0 }}>
                                  <span style={{ display: "block", fontSize: 13, fontWeight: 600 }}>Render again</span>
                                  <span style={{ display: "block", fontSize: 11, color: "var(--mid)" }}>
                                    Queues a new render on the GPU
                                  </span>
                                </span>
                              </button>
                            )}
                            <button type="button" role="menuitem" className="ws-menu-row"
                                    onClick={() => { close(); ws.openModal({ kind: "pickTake", blockId: b.id, clipId: clip?.id }); }}>
                              <FolderOpen size={13} aria-hidden style={{ flex: "none" }} />
                              <span style={{ flex: 1, fontSize: 13 }}>Choose a take from the library</span>
                            </button>
                            <button type="button" role="menuitem" className="ws-menu-row"
                                    onClick={() => { close(); ws.openModal({ kind: "prompt", blockId: b.id }); }}>
                              <Wand2 size={13} aria-hidden style={{ flex: "none" }} />
                              <span style={{ flex: 1, fontSize: 13 }}>Prompt &amp; references</span>
                            </button>
                          </div>
                        )}
                      </Dropdown>
                    </span>
                  </div>
                );
              })}
              {!blocks.length && (
                // Loading is not an empty state: "No blocks yet" over a rail
                // that simply has not answered reads as a lost storyboard.
                // Nor is a failed load — that one says so and offers a retry.
                shotsErr && !shots ? (
                  <div className="ws-empty" role="alert" style={{ margin: 4, display: "flex", flexDirection: "column", gap: 8 }}>
                    <span>Couldn't load this episode's shots — {String(shotsErr.message).slice(0, 120)}</span>
                    <button type="button" className="ws-ghost" style={{ height: 30, alignSelf: "flex-start" }}
                            onClick={reloadShots}>
                      <RefreshCw size={12} aria-hidden /> Try again
                    </button>
                  </div>
                ) : shotsLoading && !shots ? (
                  <div className="ws-empty" style={{ margin: 4, display: "flex", alignItems: "center", gap: 7 }}>
                    <Loader2 size={12} className="ns-spin" /> Loading shots…
                  </div>
                ) : (
                  <div className="ws-empty" style={{ margin: 4 }}>
                    No blocks yet — plan a storyboard, or add one by hand below.
                  </div>
                )
              )}
              <div style={{ display: "flex", gap: 6, margin: "8px 4px 4px" }}>
                <button className="ws-dashbtn" style={{ flex: 1 }}
                        disabled={adding}
                        title="Creates a chained 8s block and opens its prompt & references"
                        onClick={async () => {
                          setAdding(true);
                          try {
                            const { blockId } = await createManualBlock({ episodeId: episode.id });
                            ws.openModal({ kind: "prompt", blockId });
                          } catch (e) {
                            setAddErr(String((e as Error).message || e).slice(0, 140));
                          } finally { setAdding(false); }
                        }}>
                  {adding ? <Loader2 size={12} className="ns-spin" /> : <Plus size={12} />}
                  {adding ? "Adding…" : "New block"}
                </button>
                <button className="ws-dashbtn" style={{ flex: 1 }}
                        disabled={adding}
                        title="Creates a new block and opens library picker to choose a take"
                        onClick={async () => {
                          setAdding(true);
                          try {
                            const { blockId } = await createManualBlock({ episodeId: episode.id });
                            ws.openModal({ kind: "pickTake", blockId });
                          } catch (e) {
                            setAddErr(String((e as Error).message || e).slice(0, 140));
                          } finally { setAdding(false); }
                        }}>
                  <FolderOpen size={12} />
                  From Library
                </button>
              </div>
              {addErr && (
                <div className="mono" style={{ margin: "0 4px", fontSize: 10.5, color: "var(--red-ink)", lineHeight: 1.5 }}>
                  {addErr}
                </div>
              )}
            </div>

            <div className="ws-hdiv" />
            <div style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
              <span className="ws-mlabel">In this episode</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                {cast.map((c) => {
                  const face = faceOf(c);
                  return (
                    <span key={c.id} className="ws-pill" title={`${c.name} — open in the bible`}
                          onClick={() => ws.openModal({ kind: "entry", entryId: c.id })}
                          style={{ cursor: "pointer" }}>
                      <i>{face && <img src={assetUrl(face) ?? undefined} alt="" />}</i>
                      {c.name}
                    </span>
                  );
                })}
                {!cast.length && <span style={{ fontSize: 12, color: "var(--low)" }}>No cast yet.</span>}
              </div>
            </div>

          </>
        ) : (
          <div style={{ padding: 12 }}><div className="ws-empty">Open an episode to see its blocks.</div></div>
        )
      )}

      {/* ═══════════════════════════ CAST & REFERENCE PALETTE ═══════════════ */}
      {ws.panel === "refs" && (
        <div style={{ padding: "8px 12px 14px", display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="ws-refs-intro">
            Drag a face or sheet onto a timeline lane, or drop it into the generate
            composer as a reference. The "+" queues one for the composer.
          </div>

          {ws.refShelf.length > 0 && (
            <div className="ws-shelfbar">
              <span className="mono">
                {ws.refShelf.length} reference{ws.refShelf.length === 1 ? "" : "s"} queued for the composer
              </span>
              <span style={{ flex: 1 }} />
              <button className="ws-microbtn sq" title="Clear the queue"
                      onClick={() => ws.clearShelf()}><X size={11} /></button>
            </div>
          )}

          <CastGroup title="Characters" entries={cast}
                     faceOf={faceOf} assetsOf={assetsOf} onDrag={dragData}
                     onOpen={(id) => ws.openModal({ kind: "entry", entryId: id })} />
          <CastGroup title="Environments" entries={locations}
                     faceOf={faceOf} assetsOf={assetsOf} onDrag={dragData}
                     onOpen={(id) => ws.openModal({ kind: "entry", entryId: id })} />
          <CastGroup title="Props & more" entries={otherEntries}
                     faceOf={faceOf} assetsOf={assetsOf} onDrag={dragData}
                     onOpen={(id) => ws.openModal({ kind: "entry", entryId: id })} />

          <button className="ws-refs-cta" onClick={() => ws.openModal({ kind: "newEntry", entryKind: "character" })}>
            <Plus size={13} /> New cast or world entry
          </button>
          <button className="ws-refs-link" onClick={() => ws.openModal({ kind: "libraryImport", projectId })}>
            Add from library
          </button>
          <button className="ws-refs-link" onClick={() => nav(libraryHref)}>
            open the generate composer <span style={{ fontSize: 13 }}>→</span>
          </button>
        </div>
      )}

      {/* ═══════════════════════════ AUDIO & VOICE STUDIO ═══════════════════ */}
      {ws.panel === "audio" && (
        <AudioVoiceStudio
          projectId={projectId}
          say={say}
          jobs={jobs}
          assetById={audioAssetById}
          cast={cast}
          catalog={catalog}
          recentAssets={recent}
          playingId={playingId}
          toggle={toggle}
          onDrag={dragData}
          onOpen={(id) => ws.openModal({ kind: "asset", assetId: id })}
          llmBackend={projectSettings?.director_backend || "auto"}
        />
      )}

      {/* ═══════════════════════════ RENDER QUEUE & GPU ═══════════════════════ */}
      {ws.panel === "queue" && (
        <div style={{ padding: "8px 12px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
          <QueueList jobs={jobs} say={say} />
        </div>
      )}

      {/* ═══════════════════════════ PROJECT SETTINGS ═════════════════════════ */}
      {ws.panel === "models" && (
        <div style={{ padding: "8px 12px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
          <ModelsPanel projectId={projectId} settings={projectSettings}
                       projectTitle={project?.title ?? null}
                       projectStyle={project?.style ?? null}
                       catalog={catalog} say={say}
                       reload={reloadProject} />
        </div>
      )}

      {/* ═══════════════════════════ QUICK MEDIA BIN ═══════════════════════════ */}
      {ws.panel === "library" && (
        <MediaBin assets={recent} libraryHref={libraryHref}
                  playingId={playingId} toggle={toggle}
                  onDrag={dragData} onOpen={(id) => ws.openModal({ kind: "asset", assetId: id })} />
      )}

      {ws.panel === "file" && <ProjectFilePanel projectId={projectId} />}

      {shotHover && createPortal(
        (() => {
          const W = 300;
          const H = 224;
          const a = shotHover.asset;
          const isVid = a && (a.kind === "video" || a.kind === "render"
            || (a.content_type && a.content_type.startsWith("video/")));

          let left = shotHover.rect.right + 10;
          if (left + W > window.innerWidth - 10) {
            left = Math.max(10, shotHover.rect.left - W - 10);
          }
          let top = shotHover.rect.top + shotHover.rect.height / 2 - H / 2;
          top = Math.max(10, Math.min(window.innerHeight - H - 10, top));

          return (
            <div className="ws-hover ns-l2 ns-pop"
                 onPointerEnter={holdShotHover}
                 onPointerLeave={closeShotHover}
                 style={{
                   position: "fixed",
                   left,
                   top,
                   width: W,
                   zIndex: 100,
                 }}>
              <div style={{ position: "relative", aspectRatio: "16/9", background: "#000", overflow: "hidden" }}
                   onPointerMove={(e) => {
                     if (!isVid) return;
                     const v = e.currentTarget.querySelector("video");
                     const bar = e.currentTarget.querySelector<HTMLElement>("[data-bar]");
                     if (!v?.duration) return;
                     const r = e.currentTarget.getBoundingClientRect();
                     const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
                     v.currentTime = f * v.duration;
                     if (bar) bar.style.width = `${f * 100}%`;
                   }}>
                {isVid ? (
                  <video src={assetUrl(a) ?? undefined} muted preload="metadata" playsInline
                         onLoadedMetadata={(e) => {
                           const v = e.currentTarget;
                           if (v.duration) v.currentTime = v.duration * 0.35;
                         }}
                         style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                ) : (
                  <img src={assetUrl(a) ?? undefined} alt=""
                       style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                )}
                {isVid && (
                  <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 3, background: "var(--a16)" }}>
                    <span data-bar style={{ display: "block", height: "100%", width: "35%", background: "var(--hi)" }} />
                  </div>
                )}
                <span className="mono" style={{ position: "absolute", left: 9, top: 9, padding: "4px 8px", borderRadius: 10,
                                                background: "rgba(var(--rgb-7-9-14), 0.72)", backdropFilter: "blur(12px)",
                                                fontSize: 10.5, fontWeight: 600, color: "var(--hi)" }}>
                  {shotHover.label}{isVid ? " · scrub to preview" : ""}
                </span>
              </div>
              <div style={{ padding: 11, display: "flex", gap: 7 }}>
                <button style={{ flex: 1, height: 34, borderRadius: 14, border: "1px solid rgba(90,162,255,.45)",
                                 background: "rgba(90,162,255,.11)", color: "var(--blue-ink)",
                                 fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}
                        onClick={() => {
                          closeShotHover();
                          ws.openModal({ kind: "takes", blockId: shotHover.blockId });
                        }}>
                  Open takes
                </button>
                <button title="Prompt & references"
                        style={{ width: 34, height: 34, borderRadius: 14, border: "1px solid var(--press)",
                                 background: "var(--a04)", color: "var(--mid)",
                                 display: "grid", placeItems: "center", cursor: "pointer" }}
                        onClick={() => {
                          closeShotHover();
                          ws.openModal({ kind: "prompt", blockId: shotHover.blockId });
                        }}>
                  <Wand2 size={14} />
                </button>
                <button title="Choose take from library"
                        style={{ width: 34, height: 34, borderRadius: 14, border: "1px solid var(--press)",
                                 background: "var(--a04)", color: "var(--mid)",
                                 display: "grid", placeItems: "center", cursor: "pointer" }}
                        onClick={() => {
                          closeShotHover();
                          ws.openModal({ kind: "pickTake", blockId: shotHover.blockId });
                        }}>
                  <FolderOpen size={14} />
                </button>
              </div>
            </div>
          );
        })(),
        document.body
      )}
    </aside>
  );
}

/* ------------------------------------------------------------------ refs --- */

function CastGroup({ title, entries, faceOf, assetsOf, onDrag, onOpen }: {
  title: string;
  entries: BibleEntry[];
  faceOf: (e: BibleEntry) => Asset | null;
  assetsOf: (id: string) => Asset[];
  onDrag: (e: React.DragEvent, a: Asset) => void;
  onOpen: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  if (!entries.length) return null;

  const statusClass = (s?: string) =>
    s === "draft" ? "draft" : s === "wip" || s === "in progress" ? "wip" : "";

  return (
    <div className="ws-refs-group">
      <div className="ws-refs-group-head" onClick={() => setOpen(!open)}>
        <ChevronDown size={13} className={`ws-refs-chevron ${open ? "open" : "closed"}`} />
        <span className="ws-mlabel">{title}</span>
        <span className="ws-refs-count">{entries.length}</span>
      </div>
      {open && entries.map((e) => {
        const face = faceOf(e);
        const sheets = assetsOf(e.id);
        return (
          <div key={e.id} className="ws-refcard" onClick={() => onOpen(e.id)}>
            {/* Hero image */}
            <div className="ws-refcard-hero"
                 draggable={!!face}
                 onDragStart={face ? (ev) => { ev.stopPropagation(); onDrag(ev, face); } : undefined}
                 title={face ? "Drag the face as a reference" : "No sheet image yet"}>
              {face && <img src={assetUrl(face) ?? undefined} alt="" loading="lazy" />}
              <div className="ws-refcard-hero-overlay" />
            </div>
            {/* Info bar */}
            <div className="ws-refcard-info">
              <span style={{ flex: 1, minWidth: 0 }}>
                <span className="nm">{e.name}</span>
                <span className="mt">{sheets.length} sheet{sheets.length === 1 ? "" : "s"}</span>
              </span>
              {e.status && (
                <span className={`ws-refcard-status ${statusClass(e.status)}`}>
                  {e.status}
                </span>
              )}
              <button className="ws-refcard-open" title="Open in the bible"
                      onClick={(ev) => { ev.stopPropagation(); onOpen(e.id); }}>
                <Users size={12} />
              </button>
            </div>
            {/* Sheet thumbnails */}
            {sheets.length > 0 && (
              <div className="ws-refstrip">
                {sheets.map((a) => (
                  <span key={a.id} className="ws-refth" draggable
                        onDragStart={(ev) => { ev.stopPropagation(); onDrag(ev, a); }}
                        onClick={(ev) => ev.stopPropagation()}
                        title="Drag as a reference, or + to queue it for the composer">
                    <img src={assetUrl(a) ?? undefined} alt="" loading="lazy" />
                    <i className="add" title="Queue into the generate composer"
                       onClick={(ev) => { ev.stopPropagation(); useWorkspaceStore.getState().shelfRef(a.id); }}>
                      <Plus size={9} />
                    </i>
                  </span>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ----------------------------------------------------------------- queue --- */

function QueueList({ jobs, say }: { jobs: Job[]; say: (msg: string, bad?: boolean) => void }) {
  const { cancel, cancelling } = useJobCancel();
  // The ID rather than the row, so the panel keeps tracking a job that is
  // claimed while it is open — see QueuePopover, same reasoning.
  const [inspectId, setInspectId] = React.useState<string | null>(null);
  const inspect = inspectId ? jobs.find((j) => j.id === inspectId) ?? null : null;
  const { retry, retrying, retriedCount } = useJobRetry(say);
  const ordered = [
    ...jobs.filter((j) => j.status === "running"),
    ...jobs.filter((j) => j.status === "queued"),
    ...jobs.filter((j) => j.status !== "queued" && j.status !== "running").slice(0, 10),
  ];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      <span className="ws-mlabel">Jobs</span>
      {ordered.map((j) => {
        const live = j.status === "queued" || j.status === "running";
        const stopping = cancelling(j);
        const pctv = Math.round((j.status === "done" ? 1 : j.progress || 0) * 100);
        return (
          <div key={j.id} className={"ws-jobrow" + (j.status === "running" ? " run" : "")}>
            <div className="ws-jobhead">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="k" style={{ display: "flex", alignItems: "center", gap: 7 }}>
                {j.status === "running" && <Loader2 size={12} className="ns-spin" style={{ color: "var(--st-generating-ink)" }} />}
                {jobLabel(j)}
                <span className="m">{j.model_id ?? ""}</span>
              </div>
              <div className="m" style={{ marginTop: 2, color: j.status === "error" ? "var(--red-ink)" : undefined }}>
                {stopping ? "cancelling…"
                  : j.status === "error" ? (j.error_msg ?? "failed").slice(0, 70)
                  : j.status === "running" ? (j.progress_note ?? `${pctv}%`)
                  : j.status}
                {j.depends_on?.length && j.status === "queued" && !stopping
                  ? ` · waits on ${j.depends_on.length}` : ""}
              </div>
            </div>
            {j.eta_seconds != null && live && !stopping && (
              <span className="m">{fmtRemaining(j.eta_seconds)}</span>
            )}

            {isRetryable(j) && (
              <button className="ws-icobtn" style={{ width: 24, height: 24 }}
                      disabled={retrying(j.id) || retriedCount(j.id) > 0}
                      title={retriedCount(j.id)
                        ? `Requeued as ${retriedCount(j.id)} new job${retriedCount(j.id) > 1 ? "s" : ""}`
                        : "Retry — requeues this job and anything that failed with it"}
                      onClick={() => void retry(j)}>
                {retrying(j.id) ? <Loader2 size={11} className="ns-spin" />
                  : retriedCount(j.id) ? <Check size={11} style={{ color: "var(--st-generated-ink)" }} />
                  : <RotateCcw size={11} />}
              </button>
            )}
            <JobPromptButton job={j} size={24} onOpen={() => setInspectId(j.id)} />
            {live && (
              <button className="ws-icobtn" style={{ width: 24, height: 24 }} disabled={stopping}
                      title={stopping ? "Cancelling — the worker stops at its next checkpoint" : "Cancel"}
                      onClick={() => cancel(j.id)}>
                {stopping ? <Loader2 size={12} className="ns-spin" /> : <X size={12} />}
              </button>
            )}
            </div>
            {j.status === "running" && <JobPreview job={j} />}
          </div>
        );
      })}
      {!jobs.length && <div className="ws-empty">No jobs yet.</div>}
      {inspect && (
        <JobPromptModal job={inspect} onClose={() => setInspectId(null)} onDone={say} />
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- models --- */

/** Once per page load: see the drawer effect in ContextPanel. */
let drawerSeen = false;

function ModelPickerDropdown({
  label, models, value, disabled, lorasCount = 0, onPick, quality, onQuality,
}: {
  label: string;
  models: ModelCatalogRow[];
  value: string;
  disabled?: boolean;
  lorasCount?: number;
  onPick: (id: string) => void;
  quality?: Quality | null;
  onQuality?: (q: Quality) => void;
}) {
  const current = models.find((m) => m.id === value);
  const enabledModels = models.filter((m) => m.enabled);
  const disabledModels = models.filter((m) => !m.enabled);

  return (
    <Dropdown width={264} align="left"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className={`ws-model-select-btn ${open ? "open" : ""}`}
          onClick={toggle}
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={`${label}: ${current?.display_name ?? value}`}
          title={current?.display_name ?? value}
        >
          <span className="ws-model-select-title">
            {current?.display_name ?? value}
            {lorasCount > 0 && (
              <span style={{ color: "var(--purple-ink)", marginLeft: 6, fontSize: 10.5 }}>
                · {lorasCount} LoRA{lorasCount === 1 ? "" : "s"}
              </span>
            )}
          </span>
          <ChevronDown
            size={13}
            style={{
              flex: "none",
              color: "var(--low)",
              transform: open ? "rotate(180deg)" : "rotate(0deg)",
              transition: "transform 0.15s ease",
            }}
          />
        </button>
      )}>
      {(close) => (
        // The shared grouped menu — this was a flat enabled/disabled split
        // that named the provider but never said whether a row runs on the
        // pod, this machine, or someone else's API.
        <TieredModelMenu models={models} value={value} close={close} onPick={onPick}
                         quality={quality} onQuality={onQuality} />
      )}
    </Dropdown>
  );
}

function ModelsPanel({ projectId, settings: initialSettings, projectStyle: initialProjectStyle,
                      projectTitle, catalog, say, reload }: {
  projectId: string;
  settings: ProjectSettings | undefined;
  projectStyle: string | null;
  projectTitle: string | null;
  catalog: ModelCatalogRow[];
  say: (msg: string, bad?: boolean) => void;
  reload?: () => void;
}) {
  const ws = useWorkspaceStore();
  const engine = useLocalEngine();
  // ABOVE every early return, like the hooks around it. See `all` below.
  const marked = useMarkedCatalog(catalog);
  const [busy, setBusy] = useState(false);
  const [optimisticSettings, setOptimisticSettings] = useState<Partial<ProjectSettings> | null>(null);
  const [optimisticStyle, setOptimisticStyle] = useState<string | null>(null);

  // Clear the optimistic override once the server VALUE catches up — never on
  // mere prop identity. `initialSettings` is rebuilt fresh by every refetch of
  // this panel's nine-table query (a jobs tick, a pod heartbeat…), so keying
  // the reset on the object made any refetch — including one whose read
  // predated the save — throw the overlay away and snap the control back to
  // the old value for a beat. Same rule as useDragReorder: the optimistic
  // value stands until the server agrees with it.
  useEffect(() => {
    setOptimisticSettings((prev) => {
      if (!prev) return prev;
      const base = (initialSettings ?? {}) as Record<string, unknown>;
      const settled = Object.keys(prev).every(
        (k) => JSON.stringify(base[k] ?? null)
          === JSON.stringify((prev as Record<string, unknown>)[k] ?? null)
      );
      return settled ? null : prev;
    });
    setOptimisticStyle((prev) =>
      prev !== null && (initialProjectStyle ?? "") === prev ? null : prev);
  }, [initialSettings, initialProjectStyle]);

  const settings = useMemo(() => ({
    ...(initialSettings ?? {}),
    ...(optimisticSettings ?? {}),
  }), [initialSettings, optimisticSettings]);

  const currentProjectStyle = optimisticStyle !== null ? optimisticStyle : initialProjectStyle;

  const eff = useMemo(() => resolveDefaults(settings), [settings]);
  const styleText = styleTextFor(settings, currentProjectStyle);
  // The catalog PLUS whatever this machine has downloaded PLUS the rows a key
  // of YOURS re-enables, same as project settings, the new-project form and
  // the library's generate dock. Every one of these writes the same two
  // fields, so a plane one of them can set and another cannot name is a picker
  // showing a raw `local:…` id — or, which is what the missing byok half
  // actually did here, a model you hold the key for filed under STUDIO CLOUD,
  // where a member reads it as "coming soon" and cannot pick it at all.
  const all = [...marked, ...engine.rows];
  const imageModels = all.filter((m) => m.kind === "image");
  const videoModels = all.filter((m) => m.kind === "video");
  const selectedImageModel = imageModels.find((m) => m.id === eff.image_model);
  const availableLoras = styleLoras(selectedImageModel);
  // Wrapped so this machine's own downloaded adapters are offered on the row
  // an EPISODE renders from — see `useVideoLoras`.
  const selectedVideoModel = useVideoLoras(videoModels.find((m) => m.id === eff.video_model));
  const availableVideoLoras = styleLoras(selectedVideoModel);

  const isPresetActive = (p: StylePreset) => {
    if (styleText.text && styleText.text.trim() === p.guide.trim()) {
      return true;
    }
    if (styleText.source === "legacy" || !settings?.style_guide) {
      if (currentProjectStyle) {
        const s = currentProjectStyle.trim().toLowerCase();
        if (s === p.id.toLowerCase() || s === p.label.toLowerCase()) {
          return true;
        }
      }
    }
    return false;
  };

  const save = async (patch: Partial<ProjectSettings>, styleLabel?: string) => {
    setBusy(true);
    setOptimisticSettings((prev) => ({ ...(prev ?? {}), ...patch }));
    if (styleLabel !== undefined) {
      setOptimisticStyle(styleLabel);
    }
    try {
      await saveProjectSettings(projectId, patch);
      say("Saved as this project's default.", false);
      reload?.();
    } catch (e) {
      setOptimisticSettings(null);
      setOptimisticStyle(null);
      say(`Could not save: ${String((e as Error).message).slice(0, 110)}`);
    } finally {
      setBusy(false);
    }
  };

  // How many of the advanced passes are switched on, for the disclosure's
  // summary — a closed "Advanced" must still say it is doing something.
  const postOn = Object.values(eff.post ?? {}).filter(Boolean).length;
  return (
    <div className="ps">
      <p className="ps-intro">
        Defaults for new work in this project. Shots already rendered keep what they were made with.
      </p>

      {/* FORMAT: what the picture looks like. */}
      <section className="ps-group" aria-labelledby="ps-format">
        <h3 id="ps-format" className="ws-mlabel">Format</h3>
        <div className="ps-field">
          <span className="ps-label">Aspect ratio</span>
            <div className="ws-seg">
          {ASPECTS.map((a) => (
            <button key={a} className={"ws-aspectbtn" + (eff.aspect === a ? " on" : "")} disabled={busy}
                    aria-pressed={eff.aspect === a}
                    onClick={() => void save({ aspect: a })}>
              <AspectGlyph ratio={ratioOf(a)} size={13} />{a}
            </button>
          ))}
        </div>
          <span className="ps-scope">New generations open on this shape.</span>
        </div>
        <div className="ps-field">
          <span className="ps-label">Look</span>
        <StylePresetGrid isActive={isPresetActive} disabled={busy}
                         onPick={(p) => void save({ style_guide: p.guide }, p.label)} />
        {styleText.source === "guide" && !STYLE_PRESETS.some((p) => p.guide.trim() === styleText.text.trim()) && (
          <button className="ws-microbtn ghost" style={{ alignSelf: "flex-start" }}
                  title="The project has a hand-written guide — clear it to fall back to a preset"
                  onClick={() => void save({ style_guide: "" }, "")}>
            clear custom guide
          </button>
        )}
          <span className="ps-scope">Applies to new images and shots; nothing already rendered is redrawn.</span>
        </div>
      </section>

      {/* TIMING: how long and how smooth a shot is. Frame rate and shot length
          are properties of the VIDEO MODEL, not settings of their own, so they
          are stated here with where they come from rather than offered as
          controls nothing would honour. Dialogue decides whether a line keeps
          its recorded timing, which is why it lives with them. */}
      <section className="ps-group" aria-labelledby="ps-timing">
        <h3 id="ps-timing" className="ws-mlabel">Timing</h3>
        <dl className="ps-facts">
          <div>
            <dt>Frame rate</dt>
            <dd>{selectedVideoModel?.fps ? `${selectedVideoModel.fps} fps` : "set by the model"}</dd>
          </div>
          <div>
            <dt>Longest shot</dt>
            <dd>{selectedVideoModel?.max_seconds ? `${selectedVideoModel.max_seconds} s` : "set by the model"}</dd>
          </div>
        </dl>
        <span className="ps-scope">
          Both come from the video model{selectedVideoModel ? ` (${selectedVideoModel.display_name})` : ""}.
          Longer scenes are split into shots automatically.
        </span>
        <div className="ps-field">
          <span className="ps-label" id="ps-dialogue-label">Dialogue</span>
          <Dropdown width={300} align="left"
            trigger={({ open, toggle }) => (
              <button type="button" className={`ws-model-select-btn ${open ? "open" : ""}`}
                      onClick={toggle} disabled={busy}
                      aria-haspopup="listbox" aria-expanded={open}
                      aria-labelledby="ps-dialogue-label ps-dialogue-value">
                <span id="ps-dialogue-value" className="ws-model-select-title">
                  {dialogueModeDef(eff.dialogue_mode).label}
                </span>
                <ChevronDown size={13} aria-hidden
                             style={{ flex: "none", color: "var(--low)",
                                      transform: open ? "rotate(180deg)" : "none",
                                      transition: "transform 150ms var(--ease-out)" }} />
              </button>
            )}>
            {(close) => (
              <div role="listbox" aria-label="How dialogue is made"
                   style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                {DIALOGUE_MODES.map((d) => {
                  const sel = d.id === eff.dialogue_mode;
                  return (
                    <button key={d.id} type="button" role="option" aria-selected={sel}
                            className={"ws-menu-row" + (sel ? " on" : "")}
                            onClick={() => { close(); if (!sel) void save({ dialogue_mode: d.id }); }}>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: "block", fontSize: 12.5, fontWeight: 600 }}>{d.label}</span>
                        <span style={{ display: "block", fontSize: 11, lineHeight: 1.45, color: "var(--mid)",
                                       whiteSpace: "normal" }}>
                          {d.hint}
                        </span>
                      </span>
                      {sel && <Check size={13} aria-hidden style={{ flex: "none", color: "var(--blue-ink)" }} />}
                    </button>
                  );
                })}
              </div>
            )}
          </Dropdown>
          <span className="ps-scope">
            Applies to the next episode you queue; takes already rendered keep their sound.
          </span>
        </div>
      </section>

      {/* GENERATION DEFAULTS: which model makes new work. Where a model RUNS
          (this computer, your key, the studio cloud) is part of the model
          pick — said here so it is never read as where the project lives. */}
      <section className="ps-group" aria-labelledby="ps-gen">
        <h3 id="ps-gen" className="ws-mlabel">Generation defaults</h3>
        <span className="ps-label">Image model</span>
        <ModelPickerDropdown
          label="Image model"
          models={imageModels}
          value={eff.image_model}
          disabled={busy}
          lorasCount={validLoras(selectedImageModel, eff.image_loras).length}
          onPick={(id) => void save({ image_model: id })}
          quality={eff.image_quality}
          onQuality={(q) => void save({ image_quality: q })}
        />

        {availableLoras.length > 0 && (
          <div style={{
            display: "flex", flexDirection: "column", gap: 6,
            padding: "8px 10px", borderRadius: 12,
            background: "var(--a03)",
            border: "1px solid var(--a06)",
            marginTop: 2, marginBottom: 2,
          }}>
            <LoraStack
              model={selectedImageModel}
              value={validLoras(selectedImageModel, eff.image_loras)}
              onChange={(v) => void save({ image_loras: v })}
              compact
            />
          </div>
        )}

        <span className="ps-label">Video model</span>
        <ModelPickerDropdown
          label="Video model"
          models={videoModels}
          value={eff.video_model}
          disabled={busy}
          lorasCount={validLoras(selectedVideoModel, eff.video_loras).length}
          onPick={(id) => void save({ video_model: id })}
        />

        {availableVideoLoras.length > 0 && (
          <div style={{
            display: "flex", flexDirection: "column", gap: 6,
            padding: "8px 10px", borderRadius: 12,
            background: "var(--a03)",
            border: "1px solid var(--a06)",
            marginTop: 2, marginBottom: 2,
          }}>
            <LoraStack
              model={selectedVideoModel}
              value={validLoras(selectedVideoModel, eff.video_loras)}
              onChange={(v) => void save({ video_loras: v })}
              compact
            />
          </div>
        )}
        <span className="ps-scope">
          Each model is labelled with where it runs.
        </span>
      </section>

      {/* ADVANCED: finishing passes. Native disclosure, closed by default,
          with a count so a closed section still says it is active. */}
      <details className="ps-adv">
        <summary>
          <span className="ws-mlabel">Advanced</span>
          <span className="ps-sumtext">Finishing passes</span>
          <span className="ps-count">{postOn ? `${postOn} on` : "off"}</span>
        </summary>
        <div className="ps-adv-body">
        <PostChainToggles chain={eff.post} disabled={busy}
                            onChange={(next) => void save({ post: next })} />
          <PostOptionsPanel chain={eff.post} disabled={busy}
                            value={normalizePostOptions(settings)}
                            onChange={(patch) => void save(patch)} />
          {eff.post.color_match && (
            // Only when the pass is on. It is REQUIRED rather than optional —
            // without it the render fails rather than passing the clip through
            // ungraded — so it appears with the switch that needs it instead of
            // sitting in the settings as a slot with no consequence.
            <>
              <span className="ps-label">Grade reference</span>
              <PostRefPicker projectId={projectId} disabled={busy}
                             strength={Math.max(0, Math.min(1, Number(settings?.post_ref_strength ?? 1) || 0))}
                             onStrength={(v) => void save({ post_ref_strength: v })}
                             value={(settings?.post_ref_asset_id as string | null) ?? null}
                             onChange={(id) => void save({ post_ref_asset_id: id })}
                             mode={settings?.post_ref_mode === "asset" ? "asset" : "source"}
                             onMode={(m) => void save({ post_ref_mode: m })} />
            </>
          )}
        </div>
      </details>
    </div>
  );
}

/* ------------------------------------------------------------ project log --- */

function byteLabel(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function projectFilePath(root: string | null, projectId: string): string {
  const rel = ["local", projectId, "project.json"];
  if (!root) return rel.join("/");
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return [root.replace(/[\\/]+$/, ""), ...rel].join(sep);
}

function whenLabel(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

/** The open project's `project.json`, from the in-memory store — the same
 *  document the persister writes under `local/<id>/project.json`. Each row is
 *  an item. The raw document is what Copy puts on the clipboard, and it is
 *  not drawn: a real one has been measured at 11MB, and painting that into
 *  this 288px column locks the webview. Mounted only while this rail panel
 *  is open, and not subscribed to table ticks — stringifying the whole
 *  project on every job progress write is the cost `local_store_list`
 *  already refuses. Refresh reads it again. */
function ProjectFilePanel({ projectId }: { projectId: string }) {
  const [copyLabel, setCopyLabel] = useState<"Copy" | "Copied" | "Couldn't copy">("Copy");
  const [open, setOpen] = useState<Set<string>>(() => new Set(["jobs"]));
  const { data, loading, error, reload } = useLiveQuery(
    async () => {
      const store = localStoreFor(projectId);
      if (!store) return null;
      const raw = store.snapshotJson();
      const where = projectFilePath(await appDataDir(), projectId);
      let log = projectLog(null);
      try { log = projectLog(JSON.parse(raw)); } catch { /* unreadable — Copy still has the file */ }
      return { bytes: raw.length, where, log };
    },
    [],
    [projectId],
  );

  // Jobs start open. A project with no jobs opens the first section instead,
  // so the panel is a list of items rather than a stack of closed headings.
  useEffect(() => {
    const sections = data?.log.sections;
    if (!sections?.length) return;
    setOpen((cur) => {
      if (sections.some((s) => cur.has(s.id))) return cur;
      return new Set([sections[0].id]);
    });
  }, [data]);

  const copy = async () => {
    const raw = localStoreFor(projectId)?.snapshotJson();
    if (!raw) return;
    try {
      await navigator.clipboard.writeText(raw);
      setCopyLabel("Copied");
    } catch (e) {
      console.error("[project.json] copy failed", e);
      setCopyLabel("Couldn't copy");
    }
    window.setTimeout(() => setCopyLabel("Copy"), 1500);
  };

  const toggle = (id: string) => setOpen((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  if (loading && !data) {
    return (
      <div style={{ padding: "11px 12px", display: "flex", gap: 8, alignItems: "center", color: "var(--low)", fontSize: 12 }}>
        <Loader2 size={13} className="ns-spin" /> Reading the project log
      </div>
    );
  }
  if (error) {
    return <div style={{ padding: "11px 12px", color: "var(--red-ink)", fontSize: 12 }}>{error.message}</div>;
  }
  if (!data) {
    return (
      <div style={{ padding: "11px 12px", color: "var(--low)", fontSize: 12, lineHeight: 1.45 }}>
        Open a project stored on this computer to see its log.
      </div>
    );
  }
  const sections = data.log.sections;
  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 12px" }}>
        <span className="mono" style={{ flex: 1, minWidth: 0, fontSize: 10.5, color: "var(--low)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
              title={data.where}>
          {byteLabel(data.bytes)}
        </span>
        <button type="button" className="ws-microbtn ghost" title="Copy project.json" onClick={() => void copy()}>
          {copyLabel}
        </button>
        <button type="button" className="ws-microbtn ghost" title="Read the log again" onClick={() => reload()}>
          <RefreshCw size={11} />
        </button>
      </div>
      <div className="mono" style={{ padding: "0 12px 8px", fontSize: 10.5, lineHeight: 1.4, color: "var(--low)", wordBreak: "break-all" }}>
        {data.where}
      </div>
      {!data.log.readable && (
        <div style={{ padding: "0 12px 12px", fontSize: 12, lineHeight: 1.45, color: "var(--red-ink)" }}>
          This project file could not be read. Copy still takes the file as it is.
        </div>
      )}
      {data.log.readable && sections.length === 0 && (
        <div style={{ padding: "0 12px 12px", fontSize: 12, lineHeight: 1.45, color: "var(--low)" }}>
          Nothing has been recorded in this project yet.
        </div>
      )}
      <div className="pjlog">
        {sections.map((s) => (
          <LogSectionView key={s.id} section={s} open={open.has(s.id)} onToggle={() => toggle(s.id)} />
        ))}
      </div>
    </div>
  );
}

function LogSectionView({ section, open, onToggle }: {
  section: LogSection; open: boolean; onToggle: () => void;
}) {
  const hidden = section.total - section.items.length;
  return (
    <section className="pjlog-sec">
      <button type="button" className="pjlog-sum" aria-expanded={open} onClick={onToggle}>
        <ChevronDown size={13} aria-hidden />
        <span>{section.label}</span>
        <span className="n">{section.total}</span>
      </button>
      {open && (
        <ul className="pjlog-list">
          {section.items.map((it) => (
            <li key={it.key} className={"pjlog-item" + (it.tone === "neutral" ? "" : ` ${it.tone}`)}>
              <div className="t">{it.title}</div>
              {it.detail && <div className="d">{it.detail}</div>}
              {it.when && <time className="w" dateTime={it.when}>{whenLabel(it.when)}</time>}
            </li>
          ))}
          {hidden > 0 && (
            <li className="pjlog-more">
              {hidden} older {hidden === 1 ? "event is" : "events are"} not listed.
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

/* -------------------------------------------------------------- library --- */

function MediaBin({ assets, libraryHref, playingId, toggle, onDrag, onOpen }: {
  assets: Asset[];
  libraryHref: string;
  playingId: string | null;
  toggle: (a: Asset) => void;
  onDrag: (e: React.DragEvent, a: Asset) => void;
  onOpen: (id: string) => void;
}) {
  const nav = useNavigate();
  const [kind, setKind] = useState<"all" | Asset["kind"]>("all");
  // "video" means moving pictures — a timeline render is one too.
  const shown = kind === "all" ? assets
    : kind === "video" ? assets.filter((a) => isMovingImage(a))
    : assets.filter((a) => a.kind === kind || (kind === "image" && a.kind === "frame"));
  // A VIDEO'S OWN FRAME, so its row shows a picture without decoding video.
  // The worker registers one for every block take (`last_frame_asset_id`);
  // most are already in this list, and the rest are one small query away.
  const byId = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const missing = useMemo(() => [...new Set(assets.map(stillIdOf)
    .filter((id): id is string => !!id && !byId.has(id)))], [assets, byId]);
  const [fetched, setFetched] = useState<Map<string, Asset>>(() => new Map());
  const missingKey = missing.join(",");
  useEffect(() => {
    const need = missing.filter((id) => !fetched.has(id));
    if (!need.length) return;
    let alive = true;
    void supabase.from("assets").select("*").in("id", need).is("deleted_at", null)
      .then(({ data }) => {
        if (!alive || !data) return;
        setFetched((cur) => {
          const next = new Map(cur);
          for (const a of data as Asset[]) next.set(a.id, a);
          return next;
        });
      });
    return () => { alive = false; };
  }, [missingKey]);   // eslint-disable-line react-hooks/exhaustive-deps
  const stillOf = (a: Asset): Asset | null => {
    const id = stillIdOf(a);
    return id ? byId.get(id) ?? fetched.get(id) ?? null : null;
  };
  return (
    <div style={{ padding: "8px 12px 14px", display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span className="ws-mlabel">Project assets</span>
        <span style={{ flex: 1 }} />
        <button className="ws-microbtn ghost" style={{ height: 24 }} onClick={() => nav(libraryHref)}>
          open library
        </button>
      </div>
      <div className="ws-seg">
        {(["all", "image", "video", "audio"] as const).map((k) => (
          <button key={k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>{k}</button>
        ))}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        {shown.slice(0, 14).map((a) => (
          <MediaRow key={a.id} asset={a} still={stillOf(a)}
                    label={mediaLabel(a)}
                    sub={a.origin === "uploaded" ? "uploaded" : a.origin ?? a.kind}
                    playing={playingId === a.id}
                    onPlay={toggle}
                    onClick={() => onOpen(a.id)}
                    onDragStart={(e) => onDrag(e, a)} />
        ))}
        {!assets.length && <div className="ws-empty">Nothing here yet — generate or upload something.</div>}
      </div>
      <div className="ws-inline-note">
        Drag any item onto the timeline — video to V lanes, audio to A1–A3.
        Everything here also lives in the full library.
      </div>
    </div>
  );
}
