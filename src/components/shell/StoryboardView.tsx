// The storyboard: one section per scene, each a grid of its shots — the
// picture (the rendered take, or the storyboard panel until there is one) and
// the line of action under it. It answers "what does this episode look like
// and where is it up to" at a glance; everything else a shot or a scene can do
// is one hover or one "…" away rather than chrome on every row.
//
// The block bracket the list used to be built from is still here, in the
// selected shot's detail strip: which block a shot compiles into, its share of
// its model's own pass length, its render state, the camera, the lines, the sound.
//
// Lifted out of Workspace.tsx (same shape as CostsView) once it outgrew an
// inline view function.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { groupBeatsByBlock, stageCounts, type StageCounts } from "../../lib/storyboardStages";
import QuoteSlot from "../ui/QuoteSlot";
import "../../styles/qs-board.css";
import { createPortal } from "react-dom";
import {
  AlertTriangle, AudioLines, Box, Camera, Check, ChevronDown, CircleCheck, Clapperboard, Film, GripVertical,
  Image as ImageIcon, Loader2, Maximize2, MessageSquarePlus, MoreHorizontal, Plus, RefreshCw,
  Sparkles, Trash2, Volume2, Wand2, X,
} from "lucide-react";
import Dropdown from "../ui/Dropdown";
import Lightbox, { stepIndex } from "../ui/Lightbox";
import VideoPreviewThumb from "../ui/VideoPreviewThumb";
import ModalShell from "../modals/ModalShell";
import { PaneActions } from "../../routes/workspace/ChatChrome";
import DeleteSceneDialog from "../modals/DeleteSceneDialog";
import PanelRegenModal from "../modals/PanelRegenModal";
import { ST } from "../../lib/jobMeta";
import { planBlockStatus } from "../../lib/staleBlocks";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { byIds, useDragReorder } from "../../hooks/useDragReorder";
import {
  loadBible, loadBibleAssets, loadStoryboardFull, markSceneBlocksStale,
  reorderScenes, saveBeat, saveScene, storyboardsForEpisode,
} from "../../lib/db/director";
import { blocksWithLiveRender, enqueueJob, queueAnimaticRender, queueBlockRender }
  from "../../lib/db/jobs";
import { beatBlocking, beatImageId, panelDefaults, queueBeatPanel, queueScenePanels, queueSceneStill } from "../../lib/panels";
import { blockingState, queueSceneLayout, renderSceneBlocking, sceneLayout } from "../../lib/blockingFlow";
import { catalogIdOf, modelKeyOf, resolveDefaults, saveProjectSettings, type ProjectSettings } from "../../lib/projectSettings";
import { modelNameByKey, sceneModelState, type ModelBlock } from "../../lib/blockModel";
import { blockCapMs, scenePick, type TimedBlock } from "../../lib/sceneModel";
import SceneModelPicker from "./SceneModelPicker";
import { useMarkedCatalog } from "../../hooks/useSheetModels";
import { loadCatalog } from "../../lib/catalog";
import { blockRef } from "../../../director/refs.js";
import { assetUrl, loadGenerationSource } from "../../lib/db/assets";
import { supabase } from "../../lib/supabase";
import { asArray, asStringList } from "../../lib/jsonb";
import type { Asset, Beat, Episode, GenerationBlock, Scene } from "../../lib/db/types";
import CueSheetModal from "../modals/CueSheetModal";

/** Adjacent brackets alternate so they read as separate renders. Two colours,
 *  because a third would look like it meant something. */
const ACCENTS = ["#F2C14E", "#D2D0C8"];

const fmtS = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const fmtAt = (ms: number) => (ms / 1000).toFixed(1);
const fmtClock = (ms: number) =>
  `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

interface MusicJob {
  id: string;
  status: string;
  progress: number | null;
  progress_note: string | null;
  error_msg: string | null;
  payload: { target?: { storyboard_id?: string }; label?: string;
             model_key?: string; instrumental?: boolean } | null;
}

/** The episode's soundtrack, wherever it came from.
 *
 *  A generated track is queued at plan time and arrives minutes later, so this
 *  has three states and all three matter: rendering (with the model named,
 *  because that is the choice someone made), ready (playable, and on a music
 *  video also the thing every block was cut against), and failed — which is
 *  the one worth showing loudest, since a music video whose track never
 *  arrived renders against silence and looks fine until you play it.
 */
function ScoreStrip({ job, asset, beats, locked }: {
  job: MusicJob | null; asset: Asset | null;
  beats: number | null; locked: boolean;
}) {
  if (!job && !asset) return null;
  const failed = job?.status === "error";
  const rendering = !!job && (job.status === "queued" || job.status === "running");
  const tone = failed ? "var(--bad)" : asset ? "var(--ok)" : "var(--acc)";
  const url = asset ? assetUrl(asset) : null;
  return (
    <div className="qb-score" style={{ ["--tone" as string]: tone }}>
      <Volume2 size={15} style={{ color: tone, flexShrink: 0 }} aria-hidden="true" />
      <span className="qb-scorelabel">
        {failed ? "Score failed"
          : rendering ? (job!.status === "running" ? "Writing the score" : "Score queued")
          : locked ? "Master track" : "Score"}
      </span>
      {url && (
        // A plain <audio>: the track is one file on a public bucket and this
        // is a "is it there, what does it sound like" control, not the
        // timeline's scrubber.
        <audio controls preload="none" src={url} />
      )}
      {rendering && (
        <>
          <Loader2 size={12} className="ns-spin" style={{ color: tone, flexShrink: 0 }} />
          <span className="qb-scorenote num">
            {job!.payload?.model_key ?? "music"}
            {job!.progress ? ` · ${Math.round(job!.progress * 100)}%` : ""}
            {job!.progress_note ? ` · ${job!.progress_note}` : ""}
          </span>
        </>
      )}
      {failed && (
        <span className="qb-scorenote num" style={{ color: "var(--bad)" }}>
          {(job!.error_msg ?? "failed").slice(0, 90)}
        </span>
      )}
      {!rendering && !failed && asset && (
        <span className="qb-scorenote num">
          {asset.duration_ms ? fmtClock(asset.duration_ms) : ""}
          {/* Only on a music video, because only there does the beat grid do
              anything: `plan_blocks` snaps every block boundary to it. */}
          {locked && beats ? ` · ${beats} beats · blocks cut to it` : ""}
        </span>
      )}
    </div>
  );
}

function StatusChip({ tone, label, pulse, title }: {
  tone: string; label: string; pulse?: boolean; title?: string;
}) {
  return (
    <span className={"sb-status" + (pulse ? " pulse" : "")} title={title}
          style={{ background: `${tone}1f`, borderColor: `${tone}55`, color: tone }}>
      <i />{label}
    </span>
  );
}

/** Click-to-edit prose. The storyboard is a document you read far more often
 *  than you rewrite, so a field only becomes an input once you aim at it —
 *  a column of textareas is what made the old list a wall. */
function EditField({ value, placeholder, cls, rows = 2, open, onOpen, onClose, onSave, disabled }: {
  value: string; placeholder: string; cls: string; rows?: number;
  open: boolean; onOpen: () => void; onClose: () => void;
  onSave: (v: string) => void; disabled?: boolean;
}) {
  if (!open) {
    return (
      <button type="button" className={cls + (value ? "" : " ph")} disabled={disabled}
              title={disabled ? "This scene is generating" : "Click to edit"}
              onClick={onOpen}>
        {value || placeholder}
      </button>
    );
  }
  return (
    <textarea className="ws-input ns-scroll qb-editarea" autoFocus rows={rows} defaultValue={value}
              onBlur={(e) => { onClose(); if (e.target.value !== value) onSave(e.target.value); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") { e.currentTarget.value = value; e.currentTarget.blur(); }
              }} />
  );
}

/** A beat whose action repeats an earlier one in the same scene.
 *
 * The planner pads a short scene by holding a shot, and `splitBeat` writes the
 * same sentence with "— held a moment longer" on the end. Both cost a whole
 * extra render and read as a mistake in the cut, so they're flagged where
 * they'd otherwise pass for a new shot. */
/** The shot size out of a prose camera line, longest match first so "medium
 *  wide" doesn't read as "wide". The cinematographer stage writes sentences,
 *  not fields, so this is a display aid — the prose stays next to it. */
const SIZES = [
  "extreme close-up", "extreme close", "medium close", "medium wide", "over-the-shoulder",
  "establishing", "close-up", "two-shot", "insert", "close", "medium", "wide", "full",
];
const sizeOf = (camera: string | null) => {
  const s = (camera ?? "").toLowerCase();
  return SIZES.find((k) => s.includes(k)) ?? null;
};

const HELD = /\s*[—-]\s*held a moment longer\.?\s*$/i;
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/, "");

function repeatOf(beat: Beat, earlier: Beat[]): { of: Beat; note: string } | null {
  const raw = beat.action ?? "";
  if (!raw.trim()) return null;
  const a = norm(raw);
  const held = norm(raw.replace(HELD, ""));
  for (const p of earlier) {
    const pa = norm(p.action ?? "");
    if (!pa) continue;
    if (pa === a) return { of: p, note: "identical action" };
    if (HELD.test(raw) && pa === held) return { of: p, note: "held a moment longer" };
  }
  return null;
}

/** A planner slug is SHOUTY_SNAKE ("COLD_OPEN"); the board reads it as a title
 *  ("Cold open"). The slug itself is what the director resolves, so it stays
 *  one hover away on the heading. A name somebody typed in mixed case is left
 *  as they wrote it. */
export function sceneTitle(s: { slug: string | null; idx: number }): string {
  const raw = (s.slug ?? "").trim();
  if (!raw) return `Scene ${s.idx + 1}`;
  if (/^[A-Z0-9_\- .']+$/.test(raw)) {
    const t = raw.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  return raw.replace(/_/g, " ");
}

/** Whether a tile shows a shot's rendered take or its storyboard panel. A
 *  machine setting (localStorage), like the timeline's own view toggles. */
type Show = "takes" | "panels" | "blocking";
const SHOW_KEY = "qamba.storyboard.show";
const readShow = (): Show => {
  try {
    const v = localStorage.getItem(SHOW_KEY);
    return v === "panels" || v === "blocking" ? v : "takes";
  } catch { return "takes"; }
};

/** The kinds that render a block — `blocksWithLiveRender`'s list, for the
 *  running job's progress. */
const RENDER_KINDS = ["master_pass", "video_edit", "api_generate", "patch_flf"];

/** A pending confirmation: a retake spends GPU time, a re-launch replaces the
 *  block plan. Both ask in a dialog because they are launched from a menu or a
 *  hover toolbar, where there is no row to hold an inline "are you sure". */
type Ask =
  | { kind: "retakeScene"; scene: Scene }
  | { kind: "retakeBlock"; scene: Scene; block: GenerationBlock; shotNo: number }
  | { kind: "relaunch" };

export default function StoryboardView({ episode, projectId }: {
  episode: Episode; projectId: string;
}) {
  const ws = useWorkspaceStore();
  const [sbId, setSbId] = useState<string | null>(null);
  // Scenes are OPEN by default — the board is a grid of pictures, compact
  // enough to read whole. `collapsed` is the exception list.
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [editing, setEditing] = useState<string | null>(null);
  // The shot the board is pointing at: outlined, its detail strip open under
  // its scene, and what the director's context names as "this shot".
  const [selected, setSelected] = useState<string | null>(null);
  // The view as chosen. What is SHOWN is `show` below: the blocking view only exists while the
  // project has 3D blocking on, so a browser left on it (the choice is per machine) falls back to the
  // takes view instead of hiding every panel behind empty frames.
  const [showPref, setShowState] = useState<Show>(readShow);
  const setShow = (v: Show) => {
    setShowState(v);
    try { localStorage.setItem(SHOW_KEY, v); } catch { /* private mode */ }
  };
  const [ask, setAsk] = useState<Ask | null>(null);
  const [asking, setAsking] = useState(false);
  // The scene whose delete dialog is open, held BY VALUE: the row leaves
  // `scenes` the moment the delete lands, and a dialog looked up out of the
  // list would unmount itself before it could report a partial failure.
  const [delScene, setDelScene] = useState<Scene | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // The launch's own two states, apart from `note` because they are the two
  // halves of one gesture: `launching` disables the button while the writes
  // are in flight and `launchErr` is what the button could not do. Both are
  // cleared by the next press, so a receipt never outlives its own action.
  const [launching, setLaunching] = useState(false);
  const [launchErr, setLaunchErr] = useState<string | null>(null);
  // Scenes picked for a staged action — draw their panels, or retake their
  // video — without touching the rest of the episode (COSTU-55's selective
  // generation). Ids, so a re-order or a refetch keeps the selection.
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [armBatchRetake, setArmBatchRetake] = useState(false);
  // Drawing panels for a SELECTION is one image job per shot across every
  // scene picked — so it asks first and says how many, like the retake beside
  // it. (One scene's own "Draw panels" stays a single press.)
  const [armBatchPanels, setArmBatchPanels] = useState(false);
  // An emptied selection takes its bar away; an arm left set would greet the
  // next selection with the question already asked.
  useEffect(() => {
    if (picked.size) return;
    setArmBatchRetake(false);
    setArmBatchPanels(false);
  }, [picked]);
  const [batchBusy, setBatchBusy] = useState<null | "panels" | "retake">(null);
  const [animating, setAnimating] = useState(false);
  const [cueSheet, setCueSheet] = useState(false);
  const [stillsInFlight, setStillsInFlight] = useState(false);
  // 3D blocking: a layout job in flight (it lands as a `scenes` update), and the frames being
  // rendered HERE afterwards. `wantFrames` is the scenes whose layout this page asked for, so their
  // frames render the moment the layout lands without a second press.
  const [layoutInFlight, setLayoutInFlight] = useState(false);
  const [blockingBusy, setBlockingBusy] = useState<{ sceneId: string; done: number; total: number } | null>(null);
  const wantFrames = useRef(new Map<string, number>());   // scene id -> when its layout was asked for
  const renderBlockingRef = useRef<((s: Scene) => Promise<void>) | null>(null);
  const [rendersInFlight, setRendersInFlight] = useState(false);
  const [queuingSceneId, setQueuingSceneId] = useState<string | null>(null);
  const [scoreInFlight, setScoreInFlight] = useState(false);
  // The zoomed slideshow: which scene, and which of its drawn panels. Local
  // state, not a ws.openModal kind — every panel it pages through is already
  // loaded on this page, so routing it through the global modal slot would
  // just be a slower way to hold two numbers.
  const [lightbox, setLightbox] = useState<{ sceneId: string; index: number } | null>(null);
  // The panel's prompt & references editor, once its source has been loaded —
  // same shape and same reasoning as the scene editor's copy.
  const [regen, setRegen] =
    useState<{ asset: Asset; prompt: string; refs: Asset[]; label: string | null; beatId: string } | null>(null);
  const rowRefs = useRef(new Map<string, HTMLElement>());

  const { data, loading, error, reload } = useLiveQuery(
    async () => {
      // The whole list, always — not just when nothing is selected. It is one
      // small query and it is what the version picker renders; fetching it only
      // on the cold path is how "the newest plan" stayed the only reachable one.
      const boards = await storyboardsForEpisode(episode.id);
      let id = sbId;
      if (!id || !boards.some((b) => b.id === id)) {
        id = boards[0]?.id ?? null;
        if (id) setSbId(id);
      }
      if (!id) return null;
      const [full, { bible, links }, proj, stillJobsRes, musicJobsRes, catalog, layoutJobsRes] = await Promise.all([
        loadStoryboardFull(id),
        // The link rows only need the bible, so they ride this round instead
        // of adding a sequential one after it.
        loadBible(projectId).then(async (bible) => ({
          bible,
          links: bible.length ? await loadBibleAssets(bible.map((b) => b.id)) : [],
        })),
        supabase.from("projects").select("style,settings,medium").eq("id", projectId).maybeSingle(),
        // Which still is being made right now, so a tile can say so instead of
        // sitting empty while the GPU works.
        // Claim order, not insertion order: unordered, this 60-row window was
        // an arbitrary slice of a panel batch and could miss the one being
        // drawn — see loadRecentJobs in lib/db/jobs.ts.
        supabase.from("jobs").select("id,status,payload")
          .eq("kind", "image_gen").in("status", ["queued", "running"])
          .order("priority", { ascending: true })
          .order("created_at", { ascending: true }).limit(60),
        // The score, while it renders. A generated track is queued at plan
        // time and lands minutes later, so without this the storyboard says
        // nothing at all about the thing the whole episode may be cut to.
        supabase.from("jobs").select("id,status,progress,progress_note,error_msg,payload")
          .eq("kind", "music_gen").order("created_at", { ascending: false }).limit(12),
        // For the retake's `model_id` and for naming the checkpoint a scene
        // will actually render on. Cached module-side, so this is a round trip
        // once per session — and it is NEVER allowed to fail the page: the
        // storyboard read fine without a catalog for its whole life, and the
        // two things that need it degrade to a raw model_map key and to the
        // old `h3-local` constant rather than to a load error.
        loadCatalog().catch(() => []),
        // 3D blocking layouts in flight (`blocking_layout`, one job per press, naming its scenes).
        supabase.from("jobs").select("id,status,payload")
          .eq("kind", "llm_task").in("status", ["queued", "running"])
          .eq("payload->>task", "blocking_layout").limit(20),
      ]);
      // A block reads `queued`/`generating` from the moment a render is asked
      // for, and nothing clears it when the job is cancelled or dies before the
      // worker claims it — so a board whose renders were all stopped went on
      // saying "rendering" with nothing on the GPU. Ask the jobs table which of
      // those blocks really have a render in flight, and show the rest as what
      // they are: their last take if they have one, otherwise unrendered.
      // The active takes and the running renders' progress ride the same
      // round: a tile shows the take's picture, and a rendering tile its bar.
      const claimed = full.blocks
        .filter((b) => b.status === "queued" || b.status === "generating").map((b) => b.id);
      const takeIds = full.blocks.map((b) => b.active_take_id).filter(Boolean) as string[];
      const [live, takesRes, runRes] = await Promise.all([
        blocksWithLiveRender(claimed),
        takeIds.length
          ? supabase.from("block_takes").select("id,block_id,asset_id").in("id", takeIds)
          : Promise.resolve({ data: [] as { id: string; block_id: string; asset_id: string }[] }),
        claimed.length
          ? supabase.from("jobs").select("status,progress,payload")
              .eq("status", "running").in("kind", RENDER_KINDS).limit(100)
          : Promise.resolve({ data: [] as { status: string; progress: number | null; payload: unknown }[] }),
      ]);
      full.blocks = full.blocks.map((b) =>
        (b.status === "queued" || b.status === "generating") && !live.has(b.id)
          ? { ...b, status: b.active_take_id ? "generated" : "planned" } : b);
      setRendersInFlight(live.size > 0);
      const takeAssetOf = new Map<string, string>();   // block id → take asset id
      for (const t of (takesRes.data ?? []) as { id: string; block_id: string; asset_id: string }[]) {
        takeAssetOf.set(t.block_id, t.asset_id);
      }
      const progressOf = new Map<string, number>();     // block id → 0..1
      for (const j of (runRes.data ?? []) as { progress: number | null; payload: { block_id?: unknown } | null }[]) {
        const bid = j.payload?.block_id;
        if (typeof bid === "string") progressOf.set(bid, j.progress ?? 0);
      }
      const beatStills = [...full.beats.values()].flat()
        .flatMap((b) => [b.meta?.still_asset_id as string | undefined,
                         b.meta?.panel_asset_id as string | undefined,
                         beatBlocking(b)?.asset_id]);
      const ids = [...new Set([
        ...links.map((l) => l.asset_id),
        ...full.scenes.map((s) => s.still_asset_id),
        ...beatStills,
        ...takeAssetOf.values(),
        full.storyboard.audio_asset_id,
      ].filter(Boolean) as string[])];
      const { data: assets } = ids.length
        ? await supabase.from("assets").select("*").in("id", ids) : { data: [] };
      const jobs = (stillJobsRes.data ?? []) as { status: string; payload: { target?: { scene_id?: string; beat_id?: string } } }[];
      const pending = new Map<string, { status: string }>();
      for (const j of jobs) {
        const t = j.payload?.target ?? {};
        if (t.scene_id) pending.set(`s:${t.scene_id}`, { status: j.status });
        if (t.beat_id) {
          const prev = pending.get(`b:${t.beat_id}`);
          if (!prev || (prev.status === "queued" && j.status === "running")) {
            pending.set(`b:${t.beat_id}`, { status: j.status });
          }
        }
      }
      setStillsInFlight(pending.size > 0);
      let layouts = 0;
      for (const j of (layoutJobsRes.data ?? []) as { status: string; payload: { scene_ids?: unknown } | null }[]) {
        const ids2 = Array.isArray(j.payload?.scene_ids) ? j.payload!.scene_ids as unknown[] : [];
        for (const sid of ids2) if (typeof sid === "string") { pending.set(`l:${sid}`, { status: j.status }); layouts++; }
      }
      setLayoutInFlight(layouts > 0);
      // The one that is FOR this storyboard — `target.storyboard_id` is what
      // the worker writes the track back through, so it is also the only
      // honest way to tell "a track is coming" from "someone is making a
      // track for something else".
      const musicJobs = (musicJobsRes.data ?? []) as MusicJob[];
      const scoreJob = musicJobs.find(
        (j) => j.payload?.target?.storyboard_id === id
          && ["queued", "running", "error"].includes(j.status)) ?? null;
      setScoreInFlight(!!scoreJob && scoreJob.status !== "error");
      return {
        ...full, boards, bible, links, pending, scoreJob, takeAssetOf, progressOf,
        style: (proj.data as { style?: string } | null)?.style ?? null,
        // What decides whether the track is a BED or the thing the render is
        // locked to — `handle_launch_render` reads the same field.
        medium: (proj.data as { medium?: string } | null)?.medium ?? null,
        // Style guide + image model exactly as every other generator resolves
        // them — see panelDefaults for what each surface used to do instead.
        panelDefaults: panelDefaults(
          (proj.data as { settings?: ProjectSettings } | null)?.settings,
          (proj.data as { style?: string } | null)?.style ?? null),
        catalog,
        // The project's Video model, as both spellings: the catalog id goes on
        // the re-stamp, the model_map key is what a block's own `model_key` is
        // compared against.
        projModelId: resolveDefaults(
          (proj.data as { settings?: ProjectSettings } | null)?.settings).video_model,
        videoNames: modelNameByKey(catalog, modelKeyOf),
        assets: new Map(((assets ?? []) as Asset[]).map((a) => [a.id, a])),
      };
    },
    ["storyboards", "scenes", "beats", "generation_blocks", "block_takes"],
    [episode.id, projectId, sbId], 400,
    // Realtime carries the still landing (it lands as a `scenes` update), but
    // not the queued→running hop in between — nor a render's progress, which
    // is a job column. Costs nothing when idle. The score is the same shape of
    // gap — it arrives as a `storyboards` update, and everything before that
    // is job progress this query has to ask for.
    stillsInFlight || scoreInFlight || rendersInFlight || layoutInFlight ? 5000 : 0);

  const videoRows = useMarkedCatalog(data?.catalog);
  const sceneIds = useMemo(() => (data?.scenes ?? []).map((s) => s.id), [data?.scenes]);
  const sbRowId = data?.storyboard.id;
  const blockingOn = !!data?.panelDefaults.blocking;
  const show: Show = showPref === "blocking" && !blockingOn ? "takes" : showPref;
  const [blockingSaving, setBlockingSaving] = useState(false);
  const toggleBlocking = async () => {
    setBlockingSaving(true);
    try {
      await saveProjectSettings(projectId, { blocking_3d: !blockingOn });
      if (blockingOn && showPref === "blocking") setShow("takes");
      setNote(blockingOn ? "3D blocking is off. Panels are drawn without blocking frames."
        : "3D blocking is on. Use a scene's menu to block it in 3D; panels drawn after that follow its frames.");
      reload();
    } catch (e) {
      setNote(`Couldn't change 3D blocking: ${(e as Error).message}`);
    } finally {
      setBlockingSaving(false);
    }
  };
  // A layout this page asked for has landed: render its frames now. Matched on the layout's own
  // time (a minute of slack for the worker's clock), so an older layout already on the scene is not
  // rendered by mistake while the new one is still being written.
  useEffect(() => {
    if (!data || blockingBusy || !data.panelDefaults.blocking) return;
    for (const sc of data.scenes) {
      const asked = wantFrames.current.get(sc.id);
      if (asked === undefined || data.pending.has(`l:${sc.id}`)) continue;
      const at = Date.parse(sceneLayout(sc)?.at ?? "");
      if (!Number.isFinite(at) || at < asked - 60_000) continue;
      const st = blockingState(sc, (data.beats.get(sc.id) ?? []) as Beat[]);
      if (st === "frames_missing" || st === "stale") { void renderBlockingRef.current?.(sc); break; }
      wantFrames.current.delete(sc.id);
    }
  }, [data, blockingBusy]);
  const drag = useDragReorder(sceneIds, useCallback(async (ids: string[]) => {
    if (!sbRowId) return;
    await reorderScenes(sbRowId, ids);
    reload();
  }, [sbRowId, reload]));

  /* Where the user is on THIS screen, mirrored into the shell store, so the
     director can be asked about "this shot" and know which one that is. The
     selected shot names its scene; an open intent editor names its scene; a
     beat being edited names itself. Cleared on unmount, because a context
     still naming a scene you left three views ago is worse than one naming
     nothing. */
  const beatScene = useMemo(() => {
    const m = new Map<string, string>();
    for (const [sid, list] of data?.beats ?? []) for (const b of list) m.set(b.id, sid);
    return m;
  }, [data?.beats]);
  useEffect(() => {
    const fromSel = selected ? beatScene.get(selected) ?? null : null;
    ws.set("openSceneId", fromSel ?? (editing?.startsWith("s:") ? editing.slice(2) : null));
    ws.set("editingBeatId", editing?.startsWith("b:") ? editing.slice(2) : selected);
  }, [selected, editing, beatScene]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => {
    const s = useWorkspaceStore.getState();
    s.set("openSceneId", null);
    s.set("editingBeatId", null);
  }, []);

  if (!data) {
    // Loading and "there is no storyboard" are different answers, and showing
    // the second while the first is true told everyone their plan was gone
    // for the length of every load.
    if (loading) {
      return (
        <div className="qb-board">
          <div className="qb-state"><Loader2 size={15} className="ns-spin" /> Loading the storyboard…</div>
        </div>
      );
    }
    // Nor is a FAILED load an empty storyboard. Read as one, the page told
    // you to run the one-shot wizard — a paid re-plan — over a plan that was
    // still there and simply had not loaded.
    if (error) {
      return (
        <div className="qb-board">
          <div className="qb-state" role="alert">
            <span>Couldn't load the storyboard. {String(error.message).slice(0, 140)}</span>
            <button type="button" className="ws-ghost" onClick={reload}>
              <RefreshCw size={13} aria-hidden="true" /> Try again
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="qb-board">
        <div className="qb-state empty">
          <p className="qb-state-t">No storyboard yet</p>
          <span>Tell the director what the episode is about and it will plan the scenes and shots, or run the one-shot wizard.</span>
        </div>
      </div>
    );
  }

  const { storyboard, scenes, beats, blocks, bible, links, assets, pending,
          projModelId, videoNames, takeAssetOf, progressOf } = data;
  // The project's Video model as a model_map key — undefined for a desktop
  // `local:` pick, which is what `sceneModelState` reads as "could not tell"
  // rather than as drift.
  const projModelKey = modelKeyOf(projModelId);
  const bibleById = new Map(bible.map((b) => [b.id, b]));
  const total = scenes.reduce((n, s) => n + s.duration_ms, 0);
  const shotTotal = scenes.reduce((n, s) => n + (beats.get(s.id) ?? []).length, 0);
  const assetOf = (id?: string | null) => (id ? assets.get(id) ?? null : null);
  const firstRefOf = (entryId: string) =>
    links.filter((l) => l.entry_id === entryId).sort((a, b) => a.slot - b.slot)[0]?.asset_id;
  const blocksFor = (sceneId: string) => blocks.filter((b) => b.scene_ids.includes(sceneId));
  /** A scene's drawn panels, in shot order — what the zoomed slideshow pages
   *  through. Only beats that resolved to a picture (beatImageId's
   *  precedence: a deliberate still, else the generated panel) can appear. */
  const panelAssets = (sceneId: string) =>
    (beats.get(sceneId) ?? [])
      .map((b) => ({ beat: b, asset: assetOf(beatImageId(b).id) }))
      .filter((x): x is { beat: Beat; asset: Asset } => !!x.asset);
  const isOpen = (id: string) => !collapsed.has(id);
  const toggle = (id: string) =>
    setCollapsed((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  const focusScene = (id: string) => {
    if (!isOpen(id)) toggle(id);
    rowRefs.current.get(id)?.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  const togglePick = (id: string) => setPicked((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  /** The key still, drawn through the same generator as the panels — see
   *  lib/panels.ts `sceneStillSpec` for why it stopped hand-rolling its own
   *  references and prose. */
  const generateStill = async (scene: Scene) => {
    const n = await queueSceneStill(scene, {
      projectId, episodeId: episode.id, bible, ...data.panelDefaults,
    });
    setNote(`Key still queued for ${sceneTitle(scene)}`
      + (n ? `, anchored on ${n} sheet${n === 1 ? "" : "s"}.` : ". It has no sheets to anchor on, so faces may drift."));
  };

  /** One panel per shot — the scene's storyboard. The job it queues lives in
   *  lib/panels.ts, shared with the scene editor and mirroring what tier 1
   *  queues in worker/llm.py: one mechanism, so a panel drawn here is the
   *  same picture as a panel drawn anywhere else. */
  const generatePanels = async (scene: Scene) => {
    const mine = (data.beats.get(scene.id) ?? []) as Beat[];
    if (!mine.length) { setNote("This scene has no shots yet."); return; }
    setQueuingSceneId(scene.id);
    try {
      const n = await queueScenePanels(scene, mine, {
        projectId, episodeId: episode.id, bible, ...data.panelDefaults,
      });
      setNote(`${n} panel${n === 1 ? "" : "s"} queued for ${sceneTitle(scene)}.`);
      reload();
    } finally {
      setQueuingSceneId(null);
    }
  };
  /** One shot's panel, drawn the way the whole-scene batch draws it. */
  const drawOnePanel = async (scene: Scene, beat: Beat) => {
    const sceneBeats = (data.beats.get(scene.id) ?? []) as Beat[];
    await queueBeatPanel(scene, beat, {
      projectId, episodeId: episode.id, bible, ...data.panelDefaults,
    }, sceneBeats);
    setNote(`Panel queued for shot ${beat.idx + 1} of ${sceneTitle(scene)}.`);
    reload();
  };

  /** 3D blocking: lay the scene out (a model call on your own key or local model), then render one frame per shot
   *  in this page. A panel drawn afterwards stages its shot's frame as its first reference, which is
   *  what makes it follow the planned camera and placement. See lib/blockingFlow.ts. */
  const blockScene = async (scene: Scene) => {
    try {
      await queueSceneLayout({ projectId, episodeId: episode.id, sceneIds: [scene.id],
        label: `${sceneTitle(scene)} · 3D blocking` });
      wantFrames.current.set(scene.id, Date.now());
      setNote(`Laying out ${sceneTitle(scene)} in 3D. Its blocking frames render here when the layout lands.`);
      reload();
    } catch (e) {
      setNote(`Couldn't queue the 3D layout: ${(e as Error).message}`);
    }
  };
  const renderBlocking = async (scene: Scene) => {
    const mine = (data?.beats.get(scene.id) ?? []) as Beat[];
    if (!mine.length || blockingBusy) return;
    wantFrames.current.delete(scene.id);
    setBlockingBusy({ sceneId: scene.id, done: 0, total: mine.length });
    try {
      const { rendered, skipped } = await renderSceneBlocking(scene, mine, {
        projectId, onProgress: (p) => setBlockingBusy({ sceneId: scene.id, ...p }),
      });
      setNote(`${rendered} blocking frame${rendered === 1 ? "" : "s"} for ${sceneTitle(scene)}`
        + (skipped ? `; ${skipped} shot${skipped === 1 ? " has" : "s have"} no shot in the layout (re-block the scene)` : "")
        + ". Panels drawn now follow them.");
      reload();
    } catch (e) {
      setNote(`Couldn't render the blocking frames: ${(e as Error).message}`);
    } finally {
      setBlockingBusy(null);
    }
  };
  renderBlockingRef.current = renderBlocking;

  /** Redraw an existing panel, prompt first — see the scene editor's twin for
   *  why a panel is the one picture you argue with rather than re-roll. */
  const openPanelEditor = async (assetId: string, beatId: string) => {
    const src = await loadGenerationSource(assetId);
    if (!src?.prompt) {
      setNote("That picture has no stored prompt. Draw a panel first, then it can be edited.");
      return;
    }
    setRegen({ asset: src.asset, prompt: src.prompt, refs: src.refs, label: src.label, beatId });
  };

  /** Roll this scene's blocks again.
   *
   *  `recompute_refs` is what makes the button mean what the page implies.
   *  `handle_master_pass` stages the plan STORED on the block, computed when
   *  the episode was planned — so redrawing a panel here (or recasting a
   *  voice, or casting an outfit variant, or redrawing a location plate)
   *  moved every text surface on this page and reached the render nowhere:
   *  `ref_plan` still named the archived asset ids and the retake came back
   *  staging the pictures that had just been replaced. Nothing errors, which
   *  is why it reads as the redraw not having worked.
   *
   *  It is the same flag `queueStaleRerenders` and the director's
   *  `rerender_block` already send by default — this surface was the outlier —
   *  and it needs no pod deploy: the worker has always read it.
   *
   *  The cost, stated because it is silent: a recompute REPLACES the plan and
   *  writes it back, so a reference hand-picked in the prompt & references
   *  modal does not survive one (a designated closing frame does — the worker
   *  carries it across, since nothing derives one from the beats). That modal
   *  deliberately does not send this flag, so its own regenerate still renders
   *  exactly what it shows.
   *
   *  `only` narrows it to one block — the shot toolbar's "Retake" — through
   *  the same path, so the two cannot disagree about any of the above.
   */
  const retakeBlocks = async (scene: Scene, opts: { quiet?: boolean; only?: string } = {}): Promise<string> => {
    // WHICH BLOCKS ARE ACTUALLY BUSY — asked of the JOBS table, not of the
    // block's status. `queued`/`generating` is a status the worker writes on
    // claim and a cancelled job never clears, so a block can sit `queued` with
    // nothing coming and be skipped by every retake forever. Measured on this
    // studio's own data: a cancelled render left b17 stranded, the next retake
    // of its scene silently rendered one of two blocks, and the receipt said
    // it had queued them. A stranded block is re-queued; a genuinely live one
    // is left alone AND NAMED, because a skip nobody is told about is what
    // made the first failure invisible.
    const all = blocksFor(scene.id).filter((b) => !opts.only || b.id === opts.only);
    const claimed = all.filter((b) => b.status === "queued" || b.status === "generating");
    const live = await blocksWithLiveRender(claimed.map((b) => b.id));
    const busy = claimed.filter((b) => live.has(b.id));
    const mine = all.filter((b) => !live.has(b.id));
    // The catalog, for `catalogIdOf` — loaded with the page, and never
    // allowed to fail the retake: `model_id` is bookkeeping, so an unreadable
    // catalog degrades to the old constant instead of leaving the scene
    // unrendered.
    const catalog = data?.catalog ?? [];
    for (const b of mine) {
      await queueBlockRender(b.id, {
        project_id: projectId, episode_id: episode.id,
        // …so the queue row reads "b12 retake (yours)" rather than "b? retake".
        blockIdx: b.idx,
        // NOT "h3-local". This column does not pick the checkpoint —
        // `_block_model` does, off the block's own `params.model_key` — but it
        // is what `job_timings` and `cost_ledger` file the render under, so
        // hardcoding it booked every PDD and turbo block's wall time against
        // plain h3 and skewed the per-model ETA that corrects itself from
        // those samples. Deliberately NOT accompanied by a `model_key` on the
        // payload: that would be a per-run OVERRIDE of a value the block
        // already holds authoritatively, and computing it here is a second
        // chance to get it wrong.
        model_id: catalogIdOf(b.params as Record<string, unknown> | null, catalog),
        payload: {
          auto_activate: false, take_of: true, recompute_refs: true,
          seed: Math.floor(Math.random() * 1e9),
        },
      });
    }
    const msg =
      (mine.length
        ? `Queued ${mine.length} retake${mine.length === 1 ? "" : "s"} for `
          + `${sceneTitle(scene)}. References are restaged, so redrawn `
          + "panels and sheets are what render."
        : `Nothing to retake in ${sceneTitle(scene)}.`)
      // Name them. "Queued 1 retake" on a two-block scene is the same lie as
      // reporting a partial failure as a success.
      + (busy.length
        ? ` ${busy.map((b) => blockRef(b.idx)).join(", ")} `
          + `${busy.length === 1 ? "is" : "are"} already rendering and ${busy.length === 1 ? "was" : "were"} left alone.`
        : "");
    if (!opts.quiet) setNote(msg);
    reload();
    return msg;
  };

  /** Approve the storyboard and hand it to the pod.
   *
   *  The press is two writes and then a wait of minutes, so it has to leave a
   *  receipt: without one, a launch and a launch that was REFUSED look
   *  identical — and the refusal is the likely case, since `enqueueJob` throws
   *  its own sentence for a local project (the pod cannot see one) and the
   *  `storyboards` update is RLS-refusable for a viewer on a shared project.
   *  That update is therefore checked rather than fired and forgotten: queued
   *  behind a status that never moved to `approved`, the render is a job the
   *  page has no way to explain.
   *
   *  The generating check is the worker's own — `handle_launch_render` raises
   *  "a block is currently generating" — asked here so the answer arrives on
   *  the click instead of on the pod, minutes later, under a receipt that had
   *  already said the launch worked.
   */
  const launchRender = async () => {
    setNote(null);
    setLaunchErr(null);
    if (blocks.some((b) => b.status === "generating")) {
      setLaunchErr("A block is still rendering. Cancel it before re-launching, "
        + "or the plan will be refused.");
      return;
    }
    setLaunching(true);
    try {
      const { error } = await supabase.from("storyboards")
        .update({ status: "approved" }).eq("id", storyboard.id);
      // A PostgrestError is a plain object, not an Error — throwing it raw
      // would reach the catch below and stringify as "[object Object]".
      if (error) throw new Error(error.message);
      await enqueueJob({
        kind: "launch_render", lane: "cpu", priority: 30,
        project_id: projectId, episode_id: episode.id,
        payload: { storyboard_id: storyboard.id },
      });
      // What it will DO, not just that it went: a re-launch throws away the
      // planner's blocks and the takes hanging off them, which is worth
      // reading after the fact and not only in the button's own verb.
      setNote(blocks.length
        ? "Render re-launched. It replaces the current "
          + `${blocks.length} block${blocks.length === 1 ? "" : "s"} and their takes; `
          + "blocks you made on the timeline are kept."
        : "Render launched on this computer. It plans the blocks, then "
          + "renders them one at a time.");
    } catch (e) {
      setLaunchErr((e as { message?: string })?.message || String(e));
    } finally {
      setLaunching(false);
      reload();
    }
  };

  /** The whole storyboard as a timed, voiced, captioned preview — panels (or
   *  the location plate, or a card), the dialogue spine, ffmpeg. No GPU, so it
   *  is how a long episode gets WATCHED before the render is launched. Leaves a
   *  receipt for the same reason `launchRender` does: the press is one write
   *  and then minutes of work somewhere else. */
  const renderAnimatic = async () => {
    setNote(null);
    setLaunchErr(null);
    setAnimating(true);
    try {
      await queueAnimaticRender({
        storyboardId: storyboard.id, projectId, episodeId: episode.id,
      });
      setNote("Animatic queued on this computer, "
        + `with no GPU time. It lands in the library tagged "animatic", with captions beside it; `
        + "a shot with no panel shows the location or its own words.");
    } catch (e) {
      setLaunchErr((e as { message?: string })?.message || String(e));
    } finally {
      setAnimating(false);
    }
  };

  /** What follows a delete on THIS screen. The delete itself, and every
   *  consequence of it, belongs to DeleteSceneDialog — see db/director.ts
   *  `deleteScene` for the three writes and why only the first one throws.
   *  The pictures already drawn are NOT deleted: they are ordinary library
   *  assets, and destroying them because a scene was cut is more damage than
   *  the action implies (the same line the bin draws). */
  const sceneDeleted = (scene: Scene) => {
    const shots = (beats.get(scene.id) ?? []).length;
    setDelScene(null);
    // The row is gone, so anything on this screen still pointing at it would
    // be holding an id that resolves to nothing.
    setCollapsed((cur) => {
      if (!cur.has(scene.id)) return cur;
      const next = new Set(cur); next.delete(scene.id); return next;
    });
    setEditing((cur) => (cur === `s:${scene.id}` ? null : cur));
    setSelected((cur) => (cur && beatScene.get(cur) === scene.id ? null : cur));
    setPicked((cur) => {
      if (!cur.has(scene.id)) return cur;
      const next = new Set(cur); next.delete(scene.id); return next;
    });
    setNote(`Deleted ${sceneTitle(scene)}`
      + (shots ? ` and its ${shots} shot${shots === 1 ? "" : "s"}` : "")
      + ". Re-launch the render to rebuild the block plan.");
    reload();
  };

  /** Fold a repeat back into the beat it repeats: its time goes to that beat,
   *  the row goes away, and the block re-compiles one shot shorter. */
  const mergeRepeat = async (scene: Scene, beat: Beat, into: Beat) => {
    await saveBeat(into.id, { duration_ms: into.duration_ms + beat.duration_ms });
    await supabase.from("beats").delete().eq("id", beat.id);
    const later = (beats.get(scene.id) ?? []).filter((x) => x.idx > beat.idx)
      .sort((a, c) => a.idx - c.idx);
    for (const x of later) await saveBeat(x.id, { idx: x.idx - 1 });
    await markSceneBlocksStale(scene.id);
    setSelected(into.id);
    reload();
  };

  const editBeat = async (scene: Scene, beat: Beat, patch: Partial<Beat>) => {
    await saveBeat(beat.id, patch);
    await markSceneBlocksStale(scene.id);
    reload();
  };

  /** A new shot at the end of the scene — the scene editor's own "add a
   *  beat", with the scene's length kept as the sum of its shots (the rule
   *  the director's tools follow) and the new shot selected with its action
   *  open, since an empty shot is a sentence waiting to be written. */
  const addShot = async (scene: Scene) => {
    const mine = beats.get(scene.id) ?? [];
    const { data: row, error: e } = await supabase.from("beats").insert({
      scene_id: scene.id, idx: mine.length, duration_ms: 4000, action: "", meta: {},
    }).select("id").single();
    if (e) { setNote(`Couldn't add a shot: ${e.message}`); return; }
    await saveScene(scene.id, { duration_ms: mine.reduce((n, b) => n + b.duration_ms, 0) + 4000 });
    await markSceneBlocksStale(scene.id);
    const id = (row as { id: string } | null)?.id ?? null;
    if (id) { setSelected(id); setEditing(`b:${id}`); }
    reload();
  };

  /** Hand a shot to the director: its picture on the composer, and the
   *  sentence started so the next keystroke is the request. */
  const askAbout = (scene: Scene, beat: Beat, pictureId: string | null) => {
    if (pictureId) ws.shelfChat(pictureId);
    ws.askDirector(`Shot ${beat.idx + 1} of ${sceneTitle(scene)}: `);
  };

  /** Where a shot goes when it is OPENED (double-click, Enter): a rendered
   *  block to its takes, anything else to the scene editor. */
  const openShot = (scene: Scene, block: GenerationBlock | null) => {
    if (block?.active_take_id) ws.openModal({ kind: "takes", blockId: block.id });
    else ws.openModal({ kind: "scene", sceneId: scene.id });
  };

  // Blocks only: `storyboards.status` is set to "rendering" at launch and
  // nothing moves it back when the renders are cancelled, so on its own it
  // kept the board saying "rendering" over a board with nothing in flight. The
  // loader has already settled any block whose job is gone.
  const running = blocks.some((b) => b.status === "queued" || b.status === "generating");

  let acc = 0;
  const windows = new Map<string, { t0: number; t1: number }>();
  for (const s of scenes) { windows.set(s.id, { t0: acc, t1: acc + s.duration_ms }); acc += s.duration_ms; }

  const isNewest = storyboard.id === data.boards[0]?.id;
  const runAsk = async () => {
    if (!ask) return;
    setAsking(true);
    try {
      if (ask.kind === "relaunch") { setAsk(null); await launchRender(); return; }
      if (ask.kind === "retakeScene") await retakeBlocks(ask.scene);
      else await retakeBlocks(ask.scene, { only: ask.block.id });
      setAsk(null);
    } finally { setAsking(false); }
  };

  // The selection bar's numbers, computed once.
  const sel = scenes.filter((x) => picked.has(x.id));
  const selBlocks = sel.flatMap((x) => blocksFor(x.id));
  // What "Draw panels" would queue: one per shot, breath holds excepted (the
  // same rule lib/panels applies when it queues them).
  const selPanels = sel.reduce((n, x) =>
    n + ((beats.get(x.id) ?? []) as Beat[]).filter((b) => !b.meta?.breath).length, 0);

  return (
    <div className="qb-board">
      <PaneActions>
        <span className="num qb-sum" title={`${blocks.length} block${blocks.length === 1 ? "" : "s"} in the render plan`}>
          {scenes.length} scene{scenes.length === 1 ? "" : "s"}, {shotTotal} shot{shotTotal === 1 ? "" : "s"}, {fmtClock(total)}
        </span>
        {/* Re-planning inserts a board rather than replacing one, and every read
            takes the newest — so before this the previous plan kept its scenes,
            beats and blocks and became unreachable. The picker is the whole fix:
            the rows were always there. Only shown when there IS a choice, since
            "v1" alone on a page with one plan is a control that does nothing. */}
        {data.boards.length > 1 && (
          <Dropdown width={280} align="right"
            trigger={({ toggle: t }) => (
              <button className={"qb-ver" + (isNewest ? "" : " old")} onClick={t}
                      title={isNewest
                        ? "The current plan. Earlier ones are still here, each with its own scenes, shots and blocks."
                        : `You are reading an earlier plan. Version ${data.boards[0].version} is the current one.`}>
                <span className="num">Version {storyboard.version}{isNewest ? "" : ` of ${data.boards[0].version}`}</span>
                <ChevronDown size={13} aria-hidden="true" />
              </button>
            )}>
            {(close) => (
              <>
                {data.boards.map((b) => (
                  <button key={b.id} className="ws-menu-row"
                          onClick={() => { setSbId(b.id); setSelected(null); setCollapsed(new Set()); close(); }}>
                    <span className="num" style={{ width: 70, flexShrink: 0, color: b.id === storyboard.id ? "var(--ink)" : "var(--ink3)" }}>
                      Version {b.version}
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflow: "hidden",
                                   textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {String((b.brief as { title?: string })?.title ?? "").trim() || b.status}
                    </span>
                    <span className="num" style={{ fontSize: 12, color: "var(--ink3)", flexShrink: 0 }}>
                      {new Date(b.created_at).toLocaleDateString()}
                    </span>
                    {b.id === storyboard.id && <Check size={13} aria-hidden="true" style={{ flex: "none" }} />}
                  </button>
                ))}
              </>
            )}
          </Dropdown>
        )}
        {/* The first launch is the board's one next step, so it is a button;
            once there is a plan, re-launching it replaces every take and moves
            into the menu behind a question. Disabled while the two writes are
            in flight, because a second press queues a second launch. */}
        {blocks.length === 0 && shotTotal > 0 && (
          <button className="ws-primary qb-launch" disabled={launching}
                  title="Plan the blocks and render the whole episode on this computer."
                  onClick={() => void launchRender()}>
            {launching ? <Loader2 size={14} className="ns-spin" /> : <Clapperboard size={14} />}
            {launching ? "Launching…" : "Render the episode"}
          </button>
        )}
        <Dropdown width={280} align="right"
          trigger={({ open, toggle: t }) => (
            <button className={"qb-icobtn" + (open ? " on" : "")} onClick={t}
                    aria-label="Storyboard actions" title="Storyboard actions">
              <MoreHorizontal size={16} />
            </button>
          )}>
          {(close) => (
            <>
              <div className="ws-menu-label">Show on each shot</div>
              <button className="ws-menu-row" onClick={() => { setShow("takes"); close(); }}>
                <span style={{ flex: 1 }}>The rendered take, or the panel until there is one</span>
                {show === "takes" && <Check size={13} aria-hidden="true" />}
              </button>
              <button className="ws-menu-row" onClick={() => { setShow("panels"); close(); }}>
                <span style={{ flex: 1 }}>The storyboard panel</span>
                {show === "panels" && <Check size={13} aria-hidden="true" />}
              </button>
              {blockingOn && (
                <button className="ws-menu-row" onClick={() => { setShow("blocking"); close(); }}
                        title="The 3D blocking frame each panel follows (scene menu: Block the scene in 3D)">
                  <span style={{ flex: 1 }}>The 3D blocking frame</span>
                  {show === "blocking" && <Check size={13} aria-hidden="true" />}
                </button>
              )}
              <div className="ws-menu-sep" />
              <button className="ws-menu-row" role="menuitemcheckbox" aria-checked={blockingOn}
                      disabled={blockingSaving || !data}
                      onClick={() => { close(); void toggleBlocking(); }}
                      title={"Lay each scene out in 3D and draw its panels from one frame per shot. Off by default: "
                        + "it costs a layout call per scene, and the panel models follow the frames' camera only some of the time."}>
                <Box size={14} aria-hidden="true" />
                <span style={{ flex: 1 }}>3D blocking for panels</span>
                {blockingOn && <Check size={13} aria-hidden="true" />}
              </button>
              <div className="ws-menu-sep" />
              <button className="ws-menu-row"
                      onClick={() => { setCollapsed(collapsed.size ? new Set() : new Set(sceneIds)); close(); }}>
                {collapsed.size ? "Expand every scene" : "Collapse every scene"}
              </button>
              <button className="ws-menu-row"
                      onClick={() => { close(); ws.askDirector("Add a scene "); }}>
                <Plus size={14} aria-hidden="true" /> Add a scene with the director
              </button>
              <div className="ws-menu-sep" />
              <button className="ws-menu-row" onClick={() => { close(); setCueSheet(true); }}
                      title="The episode's music, ambience, effects and silences. Edit, render and place them on the cut.">
                <AudioLines size={14} aria-hidden="true" /> Cue sheet
              </button>
              <button className="ws-menu-row" disabled={animating}
                      onClick={() => { close(); void renderAnimatic(); }}
                      title="Watch the whole storyboard before rendering it: every shot's panel, timed to the plan, with the recorded dialogue and captions. No GPU time.">
                {animating ? <Loader2 size={14} className="ns-spin" /> : <Film size={14} aria-hidden="true" />}
                Render the animatic
              </button>
              {blocks.length > 0 && (
                <button className="ws-menu-row" disabled={launching}
                        onClick={() => { close(); setLaunchErr(null); setAsk({ kind: "relaunch" }); }}
                        title="Re-plan and render the whole episode. Replaces the current blocks and their takes; blocks you made on the timeline are kept.">
                  <Clapperboard size={14} aria-hidden="true" /> Re-launch the render…
                </button>
              )}
              {scenes.length > 1 && (
                <>
                  <div className="ws-menu-sep" />
                  <div className="ws-menu-label">Go to a scene</div>
                  {scenes.map((s) => (
                    <button key={s.id} className="ws-menu-row" onClick={() => { close(); focusScene(s.id); }}>
                      <span className="num" style={{ width: 22, color: "var(--ink3)", flex: "none" }}>{s.idx + 1}</span>
                      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {sceneTitle(s)}
                      </span>
                      <span className="num" style={{ color: "var(--ink3)", flex: "none" }}>{fmtClock(s.duration_ms)}</span>
                    </button>
                  ))}
                </>
              )}
            </>
          )}
        </Dropdown>
      </PaneActions>
      {cueSheet && createPortal(
        <CueSheetModal storyboardId={storyboard.id} episodeId={episode.id}
                       projectId={projectId} onClose={() => setCueSheet(false)} />,
        document.body)}

      {/* Phone: the two things the pane's tab row carries on a desk, in the
          bar the phone board has room for. Hidden above 720px. */}
      <div className="qb-phonebar">
        <div className="qb-seg" role="group" aria-label="Show on each shot">
          <button aria-pressed={show === "panels"} onClick={() => setShow("panels")}>Panels</button>
          <button aria-pressed={show === "takes"} onClick={() => setShow("takes")}>Takes</button>
          {blockingOn && (
            <button aria-pressed={show === "blocking"} onClick={() => setShow("blocking")}>Blocking</button>
          )}
        </div>
        <button className="ws-ghost" onClick={() => ws.askDirector("Add a scene ")}>
          <Plus size={15} aria-hidden="true" /> Add a scene
        </button>
      </div>

      {/* Scenes picked for a staged action. Present only while something is
          picked, so the page carries no idle chrome for it. */}
      {picked.size > 0 && (
        <div className="qb-selbar" role="region" aria-label="Selected scenes">
          <span className="qb-selcount">
            {sel.length} scene{sel.length === 1 ? "" : "s"} selected
            <span className="num"> · {fmtClock(sel.reduce((n, x) => n + x.duration_ms, 0))}, {selBlocks.length} block{selBlocks.length === 1 ? "" : "s"}</span>
          </span>
          <span style={{ flex: 1 }} />
          {armBatchPanels ? (
            <span className="ws-confirm">
              <span>Draw {selPanels} panel{selPanels === 1 ? "" : "s"}?</span>
              <button className="yes" autoFocus onClick={async () => {
                setArmBatchPanels(false); setBatchBusy("panels");
                try { for (const x of sel) await generatePanels(x); }
                finally {
                  setBatchBusy(null);
                  setNote(`Panels queued for ${sel.length} scene${sel.length === 1 ? "" : "s"}: `
                    + sel.map((x) => sceneTitle(x)).join(", ") + ".");
                }
              }}>Draw</button>
              <button onClick={() => setArmBatchPanels(false)}>No</button>
            </span>
          ) : (
            <button className="ws-ghost" disabled={!!batchBusy || !selPanels}
                    title={selPanels
                      ? "Queue one storyboard panel per shot in each selected scene (asks first)"
                      : "None of the selected scenes has a shot to draw yet"}
                    onClick={() => setArmBatchPanels(true)}>
              {batchBusy === "panels" ? <Loader2 size={14} className="ns-spin" /> : <Sparkles size={14} />}
              Draw panels
            </button>
          )}
          {armBatchRetake ? (
            <span className="ws-confirm">
              <span>Retake {selBlocks.length} block{selBlocks.length === 1 ? "" : "s"}?</span>
              <button className="yes" autoFocus onClick={async () => {
                setArmBatchRetake(false); setBatchBusy("retake");
                const notes: string[] = [];
                try { for (const x of sel) notes.push(await retakeBlocks(x, { quiet: true })); }
                finally { setBatchBusy(null); setNote(notes.join(" ")); }
              }}>Retake</button>
              <button onClick={() => setArmBatchRetake(false)}>No</button>
            </span>
          ) : (
            <button className="ws-ghost" disabled={!!batchBusy || !selBlocks.length}
                    title={selBlocks.length
                      ? "Render a new take of every block in the selected scenes; the rest of the episode is untouched"
                      : "None of the selected scenes has a planned block yet. Launch the render to plan them"}
                    onClick={() => setArmBatchRetake(true)}>
              {batchBusy === "retake" ? <Loader2 size={14} className="ns-spin" /> : <RefreshCw size={14} />}
              Retake video
            </button>
          )}
          <button className="ws-ghost"
                  onClick={() => { setPicked(new Set()); setArmBatchRetake(false); setArmBatchPanels(false); }}>
            Clear
          </button>
        </div>
      )}

      {/* The soundtrack: one line about the whole episode, not about any scene,
          and only there while there is a track or a job for one. */}
      <ScoreStrip
        job={data.scoreJob}
        asset={storyboard.audio_asset_id
          ? data.assets.get(storyboard.audio_asset_id) ?? null : null}
        beats={(storyboard.audio_meta?.beats_ms ?? []).length || null}
        locked={!!storyboard.audio_asset_id && data.medium === "music_video"} />

      {note && (
        <div className="qb-note ok" role="status">
          <span>{note}</span>
          <button onClick={() => setNote(null)} aria-label="Dismiss"><X size={13} /></button>
        </div>
      )}
      {launchErr && (
        <div className="qb-note bad" role="alert">
          <span>Couldn't launch the render. {launchErr}</span>
          <button onClick={() => setLaunchErr(null)} aria-label="Dismiss"><X size={13} /></button>
        </div>
      )}
      {drag.error && (
        <div className="qb-note bad" role="alert">
          <span>Couldn't re-order the scenes. {drag.error}</span>
          <button onClick={drag.clearError} aria-label="Dismiss"><X size={13} /></button>
        </div>
      )}

      <div className="qb-scenes" {...drag.listProps}>
        {byIds(scenes, drag.ids).map((s, i) => {
          const win = windows.get(s.id) ?? { t0: 0, t1: s.duration_ms };
          const mine = beats.get(s.id) ?? [];
          const sceneBlocks = blocksFor(s.id);
          const locked = sceneBlocks.some((b) => b.status === "generating");
          // WHAT THE RETAKE WILL ACTUALLY RENDER ON. `_block_model` reads the
          // BLOCK's own `params.model_key`, stamped once at plan time, so the
          // project's Video model does not reach a board that was already
          // planned — and the retake said nothing about the difference. Named
          // in the menu and in the confirm so the surprise cannot recur; the
          // scene editor is where it can be changed.
          const vmodel = sceneModelState(
            s, sceneBlocks as unknown as ModelBlock[], modelKeyOf(scenePick(s)) ?? projModelKey);
          const vmodelLabel = vmodel.byKey.length === 1
            ? (videoNames.get(vmodel.byKey[0].key) ?? vmodel.byKey[0].key)
            : `${vmodel.byKey.length} models`;
          const still = assetOf(s.still_asset_id);
          const withStills = mine.filter((b) => b.meta?.still_asset_id || b.meta?.panel_asset_id).length;
          const scenePanels = panelAssets(s.id);
          const last = i === drag.ids.length - 1;
          const open = isOpen(s.id);
          // The drag hook and the menu's "go to" both want the row element, so
          // the ref is merged rather than one silently winning.
          const rp = drag.rowProps(s.id);
          const setRow = (el: HTMLElement | null) => {
            rp.ref(el);
            if (el) rowRefs.current.set(s.id, el); else rowRefs.current.delete(s.id);
          };
          const dragCls = " ws-dragrow"
            + (drag.dragId === s.id ? " dragging" : "")
            + (drag.dragId && drag.gap === i ? " dropbefore" : "")
            + (drag.dragId && last && drag.gap === drag.ids.length ? " dropafter" : "");
          const isPicked = picked.has(s.id);
          const title = sceneTitle(s);
          const env = s.environment_id ? bibleById.get(s.environment_id)?.name ?? null : null;
          const cast = asStringList(s.cast_ids).map((c) => bibleById.get(c)?.name ?? "?");

          // Beats grouped by the block they compile into — each shot's block,
          // its offset inside that block's take, and the block's place in the
          // scene, all off one pass.
          const groups = groupBeatsByBlock(mine, sceneBlocks);
          const blockOf = new Map<string, GenerationBlock | null>();
          const offsetIn = new Map<string, number>();
          const groupOf = new Map<string, (typeof groups)[number]>();
          for (const g of groups) {
            let t = 0;
            for (const b of g.items) {
              blockOf.set(b.id, g.block); offsetIn.set(b.id, t); groupOf.set(b.id, g); t += b.duration_ms;
            }
          }
          const takeIdFor = (blk: GenerationBlock | null) =>
            blk?.active_take_id ? takeAssetOf.get(blk.id) ?? null : null;
          // Takes beside panels in one scene: only then does a panel tile need
          // to say it is a panel. A scene that is all panels says so once, in
          // its status.
          const mixed = show === "takes"
            && mine.some((b) => takeIdFor(blockOf.get(b.id) ?? null))
            && mine.some((b) => !takeIdFor(blockOf.get(b.id) ?? null));
          const status = sceneStatus(mine, sceneBlocks, pending, s.id, queuingSceneId === s.id);
          const selBeat = selected ? mine.find((b) => b.id === selected) ?? null : null;

          return (
            <section key={s.id} {...rp} ref={setRow}
                     className={"qb-scene" + dragCls + (isPicked ? " picked" : "") + (open ? "" : " shut")}
                     aria-label={title}>
              <button className="ws-grip qb-grip" {...drag.handleProps(s.id)}
                      title="Drag to re-order, or focus and press ↑ / ↓"
                      aria-label={`Re-order ${title}`}>
                <GripVertical size={14} />
              </button>
              <div className="qb-scenehead">
                {picked.size > 0 && (
                  // A real checkbox: picking a scene must never open or start
                  // anything. Shown while a selection is being made.
                  <label className="qb-pick" title={isPicked ? "Deselect" : "Select for a staged action"}>
                    <input type="checkbox" checked={isPicked}
                           aria-label={`Select ${title}`}
                           onChange={() => togglePick(s.id)} />
                  </label>
                )}
                <h2 className="qb-scenename"
                    title={[s.slug ?? title, cast.length ? `Cast: ${cast.join(", ")}` : "", s.scene_prompt ?? ""]
                      .filter(Boolean).join("\n")}>
                  <span className="qb-sceneno num">{s.idx + 1}. </span>{title}
                </h2>
                <span className="qb-scenemeta num">
                  <span className="qb-where">Scene {s.idx + 1}{env ? `, ${env}` : ""}, </span>
                  {mine.length} shot{mine.length === 1 ? "" : "s"}, {fmtClock(s.duration_ms)}
                </span>
                <span className="qb-flex" />
                <span className={"qb-scenestatus " + status.tone} title={status.title}>
                  {status.tone === "ok" ? <Check size={14} aria-hidden="true" />
                    : status.tone === "busy" || status.tone === "bad" ? <i aria-hidden="true" />
                    : null}
                  <span className="num">{status.label}</span>
                </span>
                {/* Hidden until the head is hovered or focused: the board
                    reads as pictures at rest. */}
                <span className="qb-sceneacts">
                <SceneModelPicker scene={s} sceneTitle={title} blocks={sceneBlocks as unknown as TimedBlock[]}
                  rows={videoRows} episodeModel={projModelId}
                  disabled={locked} onDone={(m) => { setNote(m); reload(); }} />
                <span className="qb-headquote" aria-hidden={false}>
                  <QuoteSlot projectId={projectId} scope="scene" id={s.id} stage="video" />
                </span>
                <button className="qb-icobtn qb-scenedel" disabled={locked}
                        onClick={() => setDelScene(s)}
                        aria-label={`Delete ${title}`}
                        title={locked
                          ? "A block of this scene is rendering. Wait for it, or cancel the run first"
                          : "Delete the scene"}>
                  <Trash2 size={15} />
                </button>
                <Dropdown width={300} align="right" className="qb-scenemenu"
                  trigger={({ open: o, toggle: t }) => (
                    <button className={"qb-icobtn" + (o ? " on" : "")} onClick={t}
                            aria-label={`${title}: more`} title="Scene actions">
                      <MoreHorizontal size={16} />
                    </button>
                  )}>
                  {(close) => (
                    <>
                      <button className="ws-menu-row"
                              disabled={pending.has(`s:${s.id}`) || queuingSceneId === s.id || !mine.length}
                              title={`One panel per shot, anchored on this scene's cast and location sheets. ${withStills} of ${mine.length} shots drawn.`}
                              onClick={() => { close(); void generatePanels(s); }}>
                        {pending.has(`s:${s.id}`) || queuingSceneId === s.id
                          ? <Loader2 size={14} className="ns-spin" /> : <Sparkles size={14} aria-hidden="true" />}
                        <span style={{ flex: 1 }}>{withStills ? "Redraw the panels" : "Draw the panels"}</span>
                        <QuoteSlot projectId={projectId} scope="scene" id={s.id} stage="images" />
                      </button>
                      {blockingOn && (() => {
                        const bst3 = blockingState(s, mine);
                        const laying = pending.has(`l:${s.id}`);
                        const mineBusy = blockingBusy?.sceneId === s.id;
                        return (
                          <>
                            <button className="ws-menu-row" disabled={laying || !!blockingBusy || !mine.length}
                                    title={"Lays the scene out as a simple 3D set with everyone placed per shot, then renders "
                                      + "one blocking frame per shot on this computer. Panels drawn after that follow each "
                                      + "frame's camera and placement (on MiniMax H3-Image, Nano Banana and GPT Image)."}
                                    onClick={() => { close(); void blockScene(s); }}>
                              {laying ? <Loader2 size={14} className="ns-spin" /> : <Box size={14} aria-hidden="true" />}
                              <span style={{ flex: 1 }}>
                                {laying ? "Laying out in 3D…" : bst3 === "none" ? "Block the scene in 3D" : "Re-block the scene in 3D"}
                              </span>
                            </button>
                            {bst3 !== "none" && (
                              <button className="ws-menu-row" disabled={!!blockingBusy || laying}
                                      title="Render the blocking frames from the scene's stored 3D layout, on this computer."
                                      onClick={() => { close(); void renderBlocking(s); }}>
                                {mineBusy ? <Loader2 size={14} className="ns-spin" /> : <RefreshCw size={14} aria-hidden="true" />}
                                <span style={{ flex: 1 }}>
                                  {mineBusy ? `Rendering blocking ${blockingBusy!.done}/${blockingBusy!.total}…`
                                    : bst3 === "ready" ? "Re-render the blocking frames"
                                    : bst3 === "stale" ? "Render the new blocking frames" : "Render the blocking frames"}
                                </span>
                              </button>
                            )}
                          </>
                        );
                      })()}
                      <button className="ws-menu-row" disabled={!sceneBlocks.length}
                              title={!sceneBlocks.length
                                ? "No block is planned for this scene yet. Launch the render to plan them."
                                : "Retake this scene's blocks"
                                  + (vmodel.total ? ` on ${vmodelLabel}` : "")
                                  + (vmodel.drifted && !scenePick(s) && projModelKey
                                    ? `. The project's default is ${videoNames.get(projModelKey) ?? projModelKey}, `
                                      + "but a block keeps the model it was planned with. Change it in this scene's header."
                                    : "")}
                              onClick={() => { close(); setAsk({ kind: "retakeScene", scene: s }); }}>
                        <RefreshCw size={14} aria-hidden="true" />
                        <span style={{ flex: 1 }}>Retake the scene's video…</span>
                      </button>
                      <button className="ws-menu-row" onClick={() => { close(); ws.openModal({ kind: "scene", sceneId: s.id }); }}>
                        <Film size={14} aria-hidden="true" /> Edit the scene
                      </button>
                      <button className="ws-menu-row" disabled={locked}
                              onClick={() => { close(); if (!open) toggle(s.id); setEditing(`s:${s.id}`); }}>
                        <Wand2 size={14} aria-hidden="true" /> {s.scene_prompt ? "Edit the scene's intent" : "Write the scene's intent"}
                      </button>
                      <button className="ws-menu-row"
                              onClick={() => { close(); ws.askDirector(`Scene ${s.idx + 1}, ${title}: `); }}>
                        <MessageSquarePlus size={14} aria-hidden="true" /> Ask the director about it
                      </button>
                      <button className="ws-menu-row" onClick={() => { close(); void generateStill(s); }}>
                        <ImageIcon size={14} aria-hidden="true" /> {still ? "Redraw the key still" : "Draw a key still"}
                      </button>
                      <div className="ws-menu-sep" />
                      <button className="ws-menu-row" onClick={() => { close(); togglePick(s.id); }}>
                        {isPicked ? "Deselect" : "Select for a staged action"}
                      </button>
                      <button className="ws-menu-row" onClick={() => { close(); toggle(s.id); }}>
                        {open ? "Collapse" : "Expand"}
                      </button>
                      {sceneBlocks.length > 0 && (
                        <>
                          <div className="ws-menu-sep" />
                          <div className="ws-menu-label">Blocks in this scene</div>
                          {sceneBlocks.map((b) => {
                            const bst = planBlockStatus(b.status, !!b.active_take_id);
                            return (
                              <button key={b.id} className="ws-menu-row"
                                      onClick={() => {
                                        close();
                                        ws.openModal(b.active_take_id
                                          ? { kind: "takes", blockId: b.id }
                                          : { kind: "prompt", blockId: b.id });
                                      }}>
                                <span style={{ flex: 1, minWidth: 0 }}>
                                  Block {blockRef(b.idx)}, {b.active_take_id ? "takes and assembly" : "prompt and references"}
                                </span>
                                <span className="num" style={{ flex: "none", color: ST[bst] ?? "var(--ink3)" }}>{bst}</span>
                              </button>
                            );
                          })}
                        </>
                      )}
                      <div className="ws-menu-sep" />
                      {/* Last, under a rule, and it opens a dialog rather than
                          deleting on the click. Refused outright while a block
                          of this scene is on the GPU: the beats cascade away
                          with the scene, and the render mid-flight compiles
                          from them. */}
                      <button className="ws-menu-row danger" disabled={locked}
                              title={locked
                                ? "A block of this scene is rendering. Wait for it, or cancel the run first"
                                : "Remove this scene and its shots from the episode. Panels already drawn stay in the library."}
                              onClick={() => { close(); setDelScene(s); }}>
                        <Trash2 size={14} style={{ flex: "none" }} aria-hidden="true" />
                        <span style={{ flex: 1 }}>Delete the scene</span>
                      </button>
                    </>
                  )}
                </Dropdown>
                </span>
                {!open && (
                  <button className="qb-icobtn" onClick={() => toggle(s.id)}
                          aria-expanded={false} aria-label={`Expand ${title}`} title="Expand">
                    <ChevronDown size={16} />
                  </button>
                )}
              </div>
              <span className="qb-phonestatus num">{status.label}</span>

              {editing === `s:${s.id}` && (
                <EditField value={s.scene_prompt ?? ""} placeholder="Scene intent, mood, light…"
                           cls="qb-intent" rows={2} disabled={locked}
                           open={editing === `s:${s.id}`}
                           onOpen={() => setEditing(`s:${s.id}`)} onClose={() => setEditing(null)}
                           onSave={(v) => void saveScene(s.id, { scene_prompt: v })
                             .then(() => markSceneBlocksStale(s.id)).then(reload)} />
              )}

              {open && (
                <div className="qb-grid">
                  {mine.map((b) => {
                    const blk = blockOf.get(b.id) ?? null;
                    const g = groupOf.get(b.id);
                    const firstOfBlock = !!g && g.items[0]?.id === b.id;
                    const panelPick = beatImageId(b);
                    const panel = assetOf(panelPick.id);
                    const takeId = show === "takes" ? takeIdFor(blk) : null;
                    const take = assetOf(takeId);
                    const pictureId = take?.id ?? panel?.id ?? null;
                    const blockPic = show === "blocking" ? assetOf(beatBlocking(b)?.asset_id) : null;
                    const bst = blk ? planBlockStatus(blk.status, !!blk.active_take_id) : null;
                    const outOfDate = firstOfBlock && bst === "stale";
                    const rendering = !!blk && blk.status === "generating";
                    const queued = !!blk && blk.status === "queued";
                    const prog = blk ? progressOf.get(blk.id) : undefined;
                    const panelBusy = pending.get(`b:${b.id}`) ?? (queuingSceneId === s.id ? { status: "queued" } : null);
                    const on = selected === b.id;
                    const off = offsetIn.get(b.id) ?? 0;
                    return (
                      <figure key={b.id} className={"qb-shot" + (on ? " on" : "")}>
                        <div className="qb-pic" role="button" tabIndex={0}
                             aria-pressed={on}
                             aria-label={`Shot ${b.idx + 1}: ${b.action || "no action written yet"}`}
                             title="Click to select. Double-click to open its takes, or the scene editor."
                             onClick={() => setSelected(on ? null : b.id)}
                             onDoubleClick={() => openShot(s, blk)}
                             onKeyDown={(e) => {
                               if (e.target !== e.currentTarget) return;
                               if (e.key === "Enter") { e.preventDefault(); openShot(s, blk); }
                               else if (e.key === " ") { e.preventDefault(); setSelected(on ? null : b.id); }
                             }}>
                          {show === "blocking" ? (blockPic ? (
                            // its own element: a reused <img> keeps showing the panel until the frame loads
                            <img key={`bk-${blockPic.id}`} src={assetUrl(blockPic) ?? undefined} alt="" loading="lazy" draggable={false} />
                          ) : panel ? (
                            // no frame for this shot yet: its panel, not an empty box
                            <img src={assetUrl(panel) ?? undefined} alt="" loading="lazy" draggable={false} />
                          ) : (
                            <span className="qb-empty" aria-hidden="true"><Box size={18} /></span>
                          )) : take && (take.kind === "video" || take.kind === "render") ? (
                            <VideoPreviewThumb src={assetUrl(take) ?? undefined} overlay={false}
                                               startSec={off / 1000} endSec={(off + b.duration_ms) / 1000} />
                          ) : take ? (
                            <img src={assetUrl(take) ?? undefined} alt="" loading="lazy" draggable={false} />
                          ) : panel ? (
                            <img src={assetUrl(panel) ?? undefined} alt="" loading="lazy" draggable={false}
                                 className={panelBusy ? "busy" : undefined} />
                          ) : (
                            <span className="qb-empty" aria-hidden="true"><ImageIcon size={18} /></span>
                          )}
                          <span className="qb-numbadge num" aria-hidden="true">{b.idx + 1}</span>
                          {outOfDate ? (
                            <span className="qb-badge dark" title="The plan changed after this was rendered">
                              <RefreshCw size={12} aria-hidden="true" />Out of date
                            </span>
                          ) : null}
                          {panelBusy && !take && (
                            <span className="qb-badge dark corner">
                              <Loader2 size={12} className="ns-spin" aria-hidden="true" />
                              {panelBusy.status === "running" ? "Drawing" : "In the queue"}
                            </span>
                          )}
                          {mixed && !take && panel && !panelBusy && (
                            <span className="qb-badge dark low"
                                  title="The storyboard panel. This shot has not been rendered yet.">Draft</span>
                          )}
                          {show === "blocking" && blockingBusy?.sceneId === s.id && !blockPic && (
                            <span className="qb-badge dark corner">
                              <Loader2 size={12} className="ns-spin" aria-hidden="true" />Blocking
                            </span>
                          )}
                          {panelPick.kind === "still" && !take && show !== "blocking" && (
                            <span className="qb-badge dark low right" title="A picture you chose for this shot">Your still</span>
                          )}
                          {rendering && (
                            <span className="qb-prog" role="progressbar" aria-valuemin={0} aria-valuemax={100}
                                  aria-valuenow={Math.round((prog ?? 0) * 100)} aria-label={`Rendering shot ${b.idx + 1}`}>
                              <i style={{ transform: `scaleX(${Math.max(0.02, prog ?? 0)})` }} />
                            </span>
                          )}
                          <span className="qb-tools" onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}>
                            {/* The panel's own redraw, first: the Retake beside it
                                re-renders the shot's VIDEO. A drawn panel opens the
                                redraw editor (prompt and references); a shot with no
                                panel yet, or a still you chose, queues a fresh one. */}
                            {panel && panelPick.kind === "panel" ? (
                              <button title="Redraw the panel" aria-label={`Redraw the panel for shot ${b.idx + 1}`}
                                      onClick={() => void openPanelEditor(panel.id, b.id)}>
                                <ImageIcon size={15} />
                              </button>
                            ) : (
                              <button title={panel ? "Draw a panel" : "Draw the panel"}
                                      aria-label={`Draw the panel for shot ${b.idx + 1}`}
                                      disabled={!!panelBusy}
                                      onClick={() => void drawOnePanel(s, b)}>
                                <ImageIcon size={15} />
                              </button>
                            )}
                            <button title="Ask the director about this shot" aria-label="Ask the director about this shot"
                                    onClick={() => askAbout(s, b, pictureId)}>
                              <MessageSquarePlus size={15} />
                            </button>
                            {blk && (
                              <button title={`Retake block ${blockRef(blk.idx)}`} aria-label="Retake"
                                      disabled={rendering || queued}
                                      onClick={() => setAsk({ kind: "retakeBlock", scene: s, block: blk, shotNo: b.idx + 1 })}>
                                <RefreshCw size={15} />
                              </button>
                            )}
                            <Dropdown width={250} align="right"
                              trigger={({ open: o, toggle: t }) => (
                                <button className={o ? "on" : ""} onClick={t} aria-label="More for this shot" title="More">
                                  <MoreHorizontal size={15} />
                                </button>
                              )}>
                              {(close) => (
                                <>
                                  {blk && (
                                    <button className="ws-menu-row" onClick={() => {
                                      close();
                                      ws.openModal(blk.active_take_id
                                        ? { kind: "takes", blockId: blk.id }
                                        : { kind: "prompt", blockId: blk.id });
                                    }}>
                                      <Clapperboard size={14} aria-hidden="true" />
                                      {blk.active_take_id ? "Open the takes" : "Prompt and references"}
                                    </button>
                                  )}
                                  {panel && panelPick.kind === "panel" ? (
                                    <button className="ws-menu-row" onClick={() => { close(); void openPanelEditor(panel.id, b.id); }}>
                                      <Wand2 size={14} aria-hidden="true" /> Redraw the panel…
                                    </button>
                                  ) : (
                                    <button className="ws-menu-row" disabled={!!panelBusy}
                                            onClick={() => { close(); void drawOnePanel(s, b); }}>
                                      <Sparkles size={14} aria-hidden="true" /> {panel ? "Draw a panel" : "Draw the panel"}
                                    </button>
                                  )}
                                  {panel && (
                                    <button className="ws-menu-row" onClick={() => {
                                      close();
                                      setLightbox({ sceneId: s.id, index: scenePanels.findIndex((y) => y.beat.id === b.id) });
                                    }}>
                                      <Maximize2 size={14} aria-hidden="true" /> View the panel larger
                                    </button>
                                  )}
                                  <button className="ws-menu-row" onClick={() => { close(); setSelected(b.id); setEditing(`b:${b.id}`); }}
                                          disabled={locked}>
                                    <Wand2 size={14} aria-hidden="true" /> Edit what happens
                                  </button>
                                  <button className="ws-menu-row" onClick={() => { close(); ws.openModal({ kind: "scene", sceneId: s.id }); }}>
                                    <Film size={14} aria-hidden="true" /> Open the scene editor
                                  </button>
                                </>
                              )}
                            </Dropdown>
                          </span>
                        </div>
                        <figcaption className="qb-cap">
                          <span className="qb-n num">{b.idx + 1}</span>
                          <span className="qb-act">{b.action || <em>No action written yet</em>}</span>
                          {rendering ? <span className="qb-trail num on">{Math.round((prog ?? 0) * 100)}%</span>
                            : queued ? <span className="qb-trail">Queued</span>
                            : null}
                        </figcaption>
                        {/* Phone only: the row's status chip and length. */}
                        <span className="qb-rowmeta">
                          <span className={"qb-chip " + (rendering ? "busy" : bst === "generated" ? "ok" : "")}>
                            {rendering ? "Rendering"
                              : queued ? "Queued"
                              : bst === "generated" ? "Rendered"
                              : bst === "failed" ? "Failed"
                              : panel ? "Draft" : "Not drawn"}
                          </span>
                          <span className="num mono">{fmtClock(b.duration_ms)}</span>
                        </span>
                      </figure>
                    );
                  })}
                  <button className="qb-addshot" disabled={locked} onClick={() => void addShot(s)}
                          title={locked ? "A block of this scene is rendering" : "Add a shot at the end of this scene"}>
                    <Plus size={16} aria-hidden="true" /> Add a shot
                  </button>
                </div>
              )}

              {open && selBeat && (
                <ShotDetail
                  scene={s} beat={selBeat} sceneBeats={mine}
                  cap={blockCapMs(blockOf.get(selBeat.id)
                    ?? { params: { model_key: modelKeyOf(scenePick(s) ?? projModelId) } }, data.catalog)}
                  group={groupOf.get(selBeat.id) ?? null}
                  bibleName={(id) => bibleById.get(id)?.name ?? null}
                  firstRef={(id) => assetOf(firstRefOf(id))}
                  start={(() => {
                    let t = win.t0;
                    for (const x of mine) { if (x.id === selBeat.id) break; t += x.duration_ms; }
                    return t;
                  })()}
                  editing={editing === `b:${selBeat.id}`}
                  locked={locked}
                  onEdit={() => setEditing(`b:${selBeat.id}`)}
                  onEditDone={() => setEditing(null)}
                  onSave={(patch) => void editBeat(s, selBeat, patch)}
                  onMerge={(into) => void mergeRepeat(s, selBeat, into)}
                  onOpenBlock={(blk) => ws.openModal(blk.active_take_id
                    ? { kind: "takes", blockId: blk.id } : { kind: "prompt", blockId: blk.id })}
                  onOpenScene={() => ws.openModal({ kind: "scene", sceneId: s.id })}
                  onClose={() => { setSelected(null); setEditing((e) => (e === `b:${selBeat.id}` ? null : e)); }}
                />
              )}

              {open && !mine.length && (
                <p className="qb-hint">
                  <AlertTriangle size={14} aria-hidden="true" />
                  No shots yet. Add one, or ask the director to write the scene.
                </p>
              )}
            </section>
          );
        })}
      </div>

      {/* Where the whole episode stands, stage by stage (COSTU-55). */}
      <footer className="qb-foot">
        <StageLine c={stageCounts([...beats.values()].flat(), blocks)} />
        {running && <span className="qb-footnote">Renders are running. This board updates as they land.</span>}
        <QuoteSlot projectId={projectId} scope="episode" id={storyboard.id} stage="video" />
      </footer>

      {lightbox && (() => {
        const imgs = panelAssets(lightbox.sceneId);
        if (!imgs.length) return null;
        const idx = Math.min(Math.max(0, lightbox.index), imgs.length - 1);
        return (
          <Lightbox assets={imgs.map((x) => x.asset)} index={idx}
                    onClose={() => setLightbox(null)}
                    onStep={(d) => setLightbox((cur) => cur && {
                      ...cur, index: stepIndex(cur.index, d, imgs.length) ?? 0,
                    })}
                    actions={(asset, i) => {
                      // Same rule as the scene editor: only a picture with a
                      // stored prompt can be edited, and the label says which
                      // surface you are about to get.
                      const beat = imgs[i]?.beat;
                      const sceneId = lightbox.sceneId;
                      const editable = !!beat && !!asset.meta?.prompt;
                      return (
                        <button className="ws-lb-action"
                                title={editable
                                  ? "Edit this panel's prompt and references, then redraw it"
                                  : "Open this picture's details"}
                                onClick={() => {
                                  setLightbox(null);
                                  if (editable) void openPanelEditor(asset.id, beat!.id);
                                  else ws.openModal({
                                    kind: "asset", assetId: asset.id,
                                    fromScene: sceneId, ...(beat ? { fromBeat: beat.id } : {}),
                                  });
                                }}>
                          <Wand2 size={13} /> {editable ? "Redraw…" : "Details…"}
                        </button>
                      );
                    }} />
        );
      })()}

      {ask && createPortal(
        <ModalShell z={150} width={460}
                    tone={ask.kind === "relaunch" ? "danger" : "accent"}
                    icon={ask.kind === "relaunch" ? <Clapperboard size={15} /> : <RefreshCw size={15} />}
                    title={ask.kind === "relaunch" ? "Re-launch the render"
                      : ask.kind === "retakeScene" ? `Retake ${sceneTitle(ask.scene)}`
                      : `Retake shot ${ask.shotNo}`}
                    onClose={() => { if (!asking) setAsk(null); }}
                    footer={(
                      <>
                        <span style={{ flex: 1 }} />
                        <button className="ws-ghost" autoFocus onClick={() => setAsk(null)} disabled={asking}>Cancel</button>
                        <button className={"ws-primary" + (ask.kind === "relaunch" ? " danger" : "")}
                                disabled={asking} onClick={() => void runAsk()}>
                          {asking ? <Loader2 size={14} className="ns-spin" /> : null}
                          {ask.kind === "relaunch" ? "Re-launch" : "Retake"}
                        </button>
                      </>
                    )}>
          <div className="qb-askbody">
            {ask.kind === "relaunch" ? (
              <>
                <p>This re-plans and renders the whole episode on this computer.</p>
                <ul>
                  <li>It replaces the current {blocks.length} block{blocks.length === 1 ? "" : "s"} and every take on them.</li>
                  <li>Blocks you made on the timeline are kept.</li>
                  <li>Panels, sheets and the library are not touched.</li>
                </ul>
              </>
            ) : (() => {
              const sceneBlocks = ask.kind === "retakeScene" ? blocksFor(ask.scene.id) : [ask.block];
              const own = scenePick(ask.scene);
              const vm = sceneModelState(ask.scene, sceneBlocks as unknown as ModelBlock[],
                modelKeyOf(scenePick(ask.scene)) ?? projModelKey);
              const label = vm.byKey.length === 1
                ? (videoNames.get(vm.byKey[0].key) ?? vm.byKey[0].key) : `${vm.byKey.length} models`;
              return (
                <>
                  <p>
                    {ask.kind === "retakeScene"
                      ? `Render a new take of ${sceneBlocks.length} block${sceneBlocks.length === 1 ? "" : "s"} in this scene`
                      : `Render a new take of block ${blockRef(ask.block.idx)}, which holds this shot`}
                    {vm.total > 0 && <> on <b>{label}</b></>}.
                  </p>
                  <ul>
                    <li>References are restaged, so redrawn panels and sheets are what render.</li>
                    <li>The current take stays. Pick between them in the takes.</li>
                    {vm.drifted && !own && projModelKey && (
                      <li>The project's default is {videoNames.get(projModelKey) ?? projModelKey}, but a block keeps the model it was planned with. Change it in the scene's header.</li>
                    )}
                  </ul>
                </>
              );
            })()}
          </div>
        </ModalShell>,
        document.body)}

      {delScene && (
        <DeleteSceneDialog
          scene={delScene}
          shots={(beats.get(delScene.id) ?? []).length}
          blocks={blocksFor(delScene.id).length}
          onCancel={() => setDelScene(null)}
          onDeleted={() => sceneDeleted(delScene)} />
      )}

      {regen && (
        <PanelRegenModal
          asset={regen.asset}
          prompt={regen.prompt}
          refs={regen.refs}
          beatId={regen.beatId}
          projectId={projectId}
          label={regen.label}
          onClose={() => { setRegen(null); reload(); }}
        />
      )}
    </div>
  );
}

/** A scene's state, in one line, worst news first. Off the BLOCKS where there
 *  are any (what renders), off the panels where there are not (what has been
 *  drawn). `stale` only ever appears through `planBlockStatus`, which is what
 *  decides whether the word may be on screen at all. */
function sceneStatus(
  beats: Beat[], blocks: GenerationBlock[],
  pending: Map<string, { status: string }>, sceneId: string, queuing: boolean,
): { label: string; tone: "ok" | "busy" | "bad" | "dim" | ""; title?: string } {
  const n = beats.length;
  if (blocks.length) {
    const st = blocks.map((b) => planBlockStatus(b.status, !!b.active_take_id));
    const gen = blocks.find((b) => b.status === "generating");
    if (gen) {
      const first = beats.find((b) => gen.beat_ids.includes(b.id));
      return { label: first ? `Rendering shot ${first.idx + 1} of ${n}` : "Rendering", tone: "busy" };
    }
    const failed = st.filter((x) => x === "failed").length;
    if (failed) return { label: `${failed} block${failed === 1 ? "" : "s"} failed`, tone: "bad",
                         title: "Open the scene's menu for the block, or retake the scene" };
    if (st.includes("queued")) return { label: "Queued", tone: "dim" };
    const done = st.filter((x) => x === "generated" || x === "stale").length;
    const stale = st.filter((x) => x === "stale").length;
    if (done === blocks.length) {
      return { label: stale ? `Rendered, ${stale} out of date` : "Rendered", tone: "ok" };
    }
    if (done) return { label: `${done} of ${blocks.length} blocks rendered`, tone: "" };
    if (queuing || pending.has(`s:${sceneId}`) || beats.some((b) => pending.has(`b:${b.id}`))) {
      return { label: "Drawing the panels", tone: "busy" };
    }
    return { label: "Not rendered yet", tone: "dim" };
  }
  if (queuing || pending.has(`s:${sceneId}`) || beats.some((b) => pending.has(`b:${b.id}`))) {
    return { label: "Drawing the panels", tone: "busy" };
  }
  const drawn = beats.filter((b) => b.meta?.still_asset_id || b.meta?.panel_asset_id).length;
  if (!n) return { label: "No shots yet", tone: "dim" };
  if (drawn === n) return { label: blocks.length ? "Not rendered yet" : "Panels drawn", tone: blocks.length ? "dim" : "" };
  if (drawn) return { label: `${drawn} of ${n} panels drawn`, tone: "" };
  return { label: "Not drawn yet", tone: "dim" };
}

/** The selected shot, opened up: everything the board keeps off its tiles.
 *  The block bracket the old list was built from lives here — which block the
 *  shot compiles into, how full that block's pass is, its render state — beside
 *  the camera, the action (click to edit), the lines and the sound. */
function ShotDetail({
  scene, beat, sceneBeats, cap, group, bibleName, firstRef, start, editing, locked,
  onEdit, onEditDone, onSave, onMerge, onOpenBlock, onOpenScene, onClose,
}: {
  scene: Scene; beat: Beat; sceneBeats: Beat[];
  /** The longest pass of the model this shot's block renders on. */
  cap: number;
  group: { block: GenerationBlock | null; items: Beat[]; after: Beat | null } | null;
  bibleName: (id: string) => string | null;
  firstRef: (id: string) => Asset | null;
  start: number; editing: boolean; locked: boolean;
  onEdit: () => void; onEditDone: () => void;
  onSave: (patch: Partial<Beat>) => void;
  onMerge: (into: Beat) => void;
  onOpenBlock: (b: GenerationBlock) => void;
  onOpenScene: () => void;
  onClose: () => void;
}) {
  const earlier = sceneBeats.filter((x) => x.idx < beat.idx);
  const rep = repeatOf(beat, earlier);
  const dur = group ? group.items.reduce((n, b) => n + b.duration_ms, 0) : beat.duration_ms;
  const blk = group?.block ?? null;
  const bst = blk ? planBlockStatus(blk.status, !!blk.active_take_id) : null;
  const size = sizeOf(beat.camera);
  const lines = asArray<NonNullable<Beat["dialogue"]>[number]>(beat.dialogue);
  return (
    <div className="qb-detail" role="region" aria-label={`Shot ${beat.idx + 1}`}>
      <div className="qb-dhead">
        <b className="num">Shot {beat.idx + 1}</b>
        <span className="num qb-dim">{fmtS(beat.duration_ms)} at {fmtAt(start)}s</span>
        {size && <span className="qb-chip"><Camera size={12} aria-hidden="true" />{size[0].toUpperCase() + size.slice(1)}</span>}
        {beat.meta?.start_frame_asset_id ? (
          <span className="qb-chip" title="This block opens on that exact frame">Opens on a set frame</span>
        ) : null}
        <span className="qb-flex" />
        <button className="qb-icobtn" onClick={onClose} aria-label="Close the shot" title="Close"><X size={15} /></button>
      </div>
      <button className={"qb-camera" + (beat.camera ? "" : " ph")} onClick={onOpenScene}
              title="Choose the camera in the scene editor">
        {beat.camera || "No camera yet"}
      </button>
      {rep && !editing ? (
        <div className="qb-repeat">
          <span>Repeats shot {rep.of.idx + 1}: {rep.note}.</span>
          <span className="qb-flex" />
          <button className="ws-ghost" disabled={locked}
                  title={`Give its ${fmtS(beat.duration_ms)} to shot ${rep.of.idx + 1} and drop this shot`}
                  onClick={() => onMerge(rep.of)}>
            Merge into shot {rep.of.idx + 1}
          </button>
          <button className="ws-ghost" disabled={locked} onClick={onEdit}>Make it distinct</button>
        </div>
      ) : (
        <EditField value={beat.action} placeholder="What happens…" cls="qb-action"
                   rows={2} disabled={locked}
                   open={editing} onOpen={onEdit} onClose={onEditDone}
                   onSave={(v) => onSave({ action: v })} />
      )}
      {lines.map((d, di) => {
        const ref = d.speaker_id ? firstRef(d.speaker_id) : null;
        return (
          <div key={di} className="qb-line">
            {ref ? <img src={assetUrl(ref) ?? undefined} alt="" /> : null}
            <b>{bibleName(d.speaker_id) ?? d.speaker ?? "Someone"}</b>
            <span>“{d.line}”{d.offscreen ? " (off screen)" : ""}</span>
            {d.delivery && <span className="qb-dim"> {d.delivery}</span>}
          </div>
        );
      })}
      {beat.sfx && (
        <div className="qb-sfx"><Volume2 size={13} aria-hidden="true" /><span>{beat.sfx}</span></div>
      )}
      <div className="qb-blockline">
        {blk ? (
          <button className="qb-link" onClick={() => onOpenBlock(blk)}
                  title={blk.active_take_id ? "Open the takes and assembly" : "Open the prompt and references"}>
            Block {blockRef(blk.idx)}
          </button>
        ) : (
          <span title="Added after the block plan was made. It renders once the render is re-launched.">
            Not in the render plan yet{group?.after ? `, after shot ${group.after.idx + 1}` : ""}
          </span>
        )}
        <span className={"qb-cap15" + (dur > cap ? " over" : "")} aria-hidden="true">
          <i style={{ transform: `scaleX(${Math.min(1, dur / cap)})` }} />
        </span>
        <span className="num qb-dim">{fmtS(dur)} of {fmtS(cap)}, {group?.items.length ?? 1} shot{(group?.items.length ?? 1) === 1 ? "" : "s"}</span>
        {dur > cap && <span className="qb-badtext">Longer than this model renders in one pass. Launch the render again to split it</span>}
        {bst && <span className="num" style={{ color: ST[bst] ?? "var(--ink3)" }}>{bst}</span>}
      </div>
    </div>
  );
}

/** The three stages with their counts (COSTU-55): storyboard images,
 *  generated video, accepted takes. Nothing here is estimated — see
 *  lib/storyboardStages. Each stage has its own shape (picture, film, check),
 *  so the marks differ in more than colour, and every count is said in words. */
function StageLine({ c }: { c: StageCounts }) {
  const part = (done: number, of: number, label: string, Icon: typeof Film) => (
    <span className={"qb-stage" + (of > 0 && done === of ? " full" : "")}>
      <Icon size={14} aria-hidden="true" />
      <span className="num"><b>{done}</b> of {of} {label}</span>
    </span>
  );
  return (
    <span className="qb-stages">
      {part(c.drawn, c.shots, "panels drawn", ImageIcon)}
      {part(c.rendered, c.blocks, "blocks rendered", Film)}
      {c.rendering > 0 && (
        <span className="qb-stage run">
          <Loader2 size={14} className="ns-spin" aria-hidden="true" />
          <span className="num">{c.rendering} rendering now</span>
        </span>
      )}
      {part(c.accepted, c.blocks, "takes chosen", CircleCheck)}
    </span>
  );
}
