// The timeline, as Edit mode's design draws it: a 44px toolbar (cut picker,
// Split, Snap, Close gaps, Add a transition, Add sound, undo, zoom), a 72px
// gutter naming each lane (148px with the mixer's mute and solo showing), a
// serif scene ribbon over a mono ruler, 76px picture clips as filmstrips and
// 38px sound lanes as waveforms, under a 2px accent playhead.
// Data comes from useTimelineStore / usePlaybackStore exactly as before; every
// gesture (drag, trim with the frame card, ripple, rubber band, linked audio,
// automation, markers, context menus, drops) is unchanged.
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlignHorizontalSpaceAround, AudioLines, AudioWaveform, Blend, Clapperboard, Film,
  Headphones, Link2, Lock, Magnet, Mic, Minus, MoreHorizontal, Move, Music, Plus, Redo2, RefreshCw, Scissors,
  SlidersHorizontal, Sparkles, Undo2, Volume2, VolumeX,
} from "lucide-react";
import Dropdown from "../ui/Dropdown";
import { useEditUi } from "../timeline/editUiStore";
import { jobForBlock, sceneTitle, useEditDataCtx } from "../timeline/editShots";
import { laneName } from "./InspectorRail";
import { planBlockStatus, STALE_UI } from "../../lib/staleBlocks";
import { useTimelineStore } from "../../stores/useTimelineStore";
import TimelineMenu from "../timeline/TimelineMenu";
import { usePlaybackStore } from "../../stores/usePlaybackStore";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { supabase } from "../../lib/supabase";
import { isMacUA } from "../../lib/titlebar";
import { updateTrack } from "../../lib/db/timeline";
import {
  AUTO_MAX_DB, AUTO_MIN_DB, addPoint, clampDb, dbToFrac, fracToDb, hitPoint, movePoint,
  removePoint, soloActive, type AutoPoint,
} from "../../lib/mix";
import { activeFx, describeFx, normalizeFx } from "../../lib/audioFx";
import type { Asset, BlockTake, Clip, GenerationBlock, Track } from "../../lib/db/types";
import { asArray } from "../../lib/jsonb";
import AudioClipMenu from "../timeline/AudioClipMenu";
import BlockContextMenu from "../timeline/BlockContextMenu";
import { earlyFrameUrl, isMovingImage } from "../../lib/assetThumb";
import { assetUrl } from "../../lib/db/assets";
import BlockActionModal, { BlockModalMode } from "../timeline/BlockActionModal";
import TrimFramePopover from "../timeline/TrimFramePopover";
import { trimPatch, trimReadout, MIN_CLIP_MS } from "../../lib/clipFrames";
import { fadeDrag, fadeOf, withFade } from "../../lib/layerLook";
import { clipFade } from "../../lib/mix";
import { isStill } from "../../lib/assetKind";
import { displayBlockStatus } from "../../lib/staleBlocks";
import { extractAndSaveClipFrame } from "../../lib/frameExtractor";
import { blockFromClipBlocker, nearestLaneBlockId } from "../../lib/blockFromClip";
import { blockKind, blockLabel, clipKindClass } from "../../lib/blockKind";
import { groupTargets, nextCopyLabel } from "../../lib/clipClipboard";
import {
  clipsInMarquee, edgeScroll, groupMove, isDrag, normalizeRect, type MarqueeBand,
} from "../../lib/marquee";
import { emitTimelineNote, onTimelineNote } from "../../lib/timelineSignals";
import { queueBlockFromClip } from "../../lib/db/jobs";
import SaveAsBlockModal, { type BlockPlacement } from "../timeline/SaveAsBlockModal";
import { ClipWave } from "../timeline/ClipWave";
import { ClipFilmstrip } from "../timeline/ClipFilmstrip";
import { rulerStep, smpte, timelineFps } from "../../lib/timecode";
import { MarkerEditor, MarkerLines, RulerMarkers } from "../timeline/TimelineMarkers";
import type { TimelineMarker } from "../../lib/db/types";

/** The gutter's width — basic, mixer showing, and phone (icons only). Read
 *  by the zoom anchor and the rubber band's edge scroll, which both have to
 *  know where the lanes start; the CSS reads the same number as `--gut`. */
const GUT_W = { basic: 72, mixer: 148, phone: 36 } as const;
let LANE_LABEL_W: number = GUT_W.basic;

/** Payloads a lane accepts. Blocks come from the scene rail, assets from the
 *  library grid — both already set these on dragstart; nothing accepted them. */
export const DND_BLOCK = "application/x-qamba-block";
export const DND_ASSET = "application/x-qamba-asset";

const LANE_ROLE: Record<string, string> = {
  V1: "video", V2: "overlays", V3: "titles",
  A1: "music", A2: "sfx", A3: "vox",
};

/** The gutter cell for one lane: its icon and plain name, and — with the
 *  mixer showing — mute and solo. Clicking the name selects the LANE, which
 *  opens its Mix and Effects rack in the inspector; the level, the volume
 *  curve, lock and delete moved there with it (they were five 18px buttons in
 *  a 120px column, and the trash button painted over the clips). */
function LaneLabel({ track, audio = false, mixer, phone }: {
  track: Track; audio?: boolean; mixer: boolean; phone: boolean;
}) {
  const store = useTimelineStore();
  const on = store.selectedTrackId === track.id;
  const name = laneName(track);
  const n = track.name ?? "";
  const icon = !audio ? <Film size={14} aria-hidden />
    : n === "A1" ? <Music size={14} aria-hidden />
    : n === "A2" ? <Sparkles size={14} aria-hidden />
    : n === "A3" ? <Mic size={14} aria-hidden />
    : <Volume2 size={14} aria-hidden />;
  const nFx = audio ? activeFx(normalizeFx(track.audio_fx)).length : 0;
  return (
    <div className={"ws-lanelabel qs-gut" + (on ? " on" : "") + (audio ? " audio" : " video")
         + (track.muted ? " muted" : "")}>
      <button type="button" className="qs-gutname"
              aria-pressed={on}
              title={`${name}${track.name && track.name !== name ? ` (${track.name})` : ""}`
                + (track.locked ? " · locked" : "")
                + (nFx ? ` · ${nFx} effect${nFx === 1 ? "" : "s"}` : "")
                + (on ? ". Click to close its mix." : ". Click to mix this lane.")}
              onClick={() => store.selectTrack(on ? null : track.id)}>
        {icon}{!phone && <span>{name}</span>}
        {track.locked && !phone && <Lock size={11} aria-hidden className="lk" />}
      </button>
      {mixer && !phone && (
        <>
          <button type="button" className={"qs-gutms" + (track.muted ? " on" : "")}
                  aria-pressed={track.muted} aria-label={`Mute ${name}`}
                  title={track.muted ? "Unmute" : audio ? "Mute" : "Mute the sound in this lane's shots"}
                  onClick={() => store.setTrackMuted(track.id, !track.muted)}>
            {track.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
          </button>
          <button type="button" className={"qs-gutms" + (track.solo ? " on" : "")}
                  aria-pressed={track.solo} aria-label={`Solo ${name}`}
                  title={track.solo ? "Un-solo" : "Solo — silences every lane that isn't soloed"}
                  onClick={() => store.setTrackSolo(track.id, !track.solo)}>
            <Headphones size={13} />
          </button>
        </>
      )}
    </div>
  );
}

/** The lane's volume curve, drawn over its clips and editable when armed.
 *
 * Armed, the overlay takes the lane's pointer events — so a lane in
 * automation mode edits the curve and not the clips, which is the modality
 * every DAW uses and the only way one surface can host both without a
 * modifier key nobody discovers. Unarmed it is a read-only line. */
function AutomationLane({ track, total, armed }: { track: Track; total: number; armed: boolean }) {
  const setAutomation = useTimelineStore((s) => s.setTrackAutomation);
  const ref = useRef<HTMLDivElement>(null);
  const pts = useMemo(() => (track.automation ?? []) as AutoPoint[], [track.automation]);
  const base = Number(track.gain_db) || 0;

  const x = (p: AutoPoint) => (p.t_ms / Math.max(1, total)) * 100;
  const y = (p: AutoPoint) => dbToFrac(p.gain_db) * 100;

  const poly = pts.length
    ? [`0,${y(pts[0])}`, ...pts.map((p) => `${x(p)},${y(p)}`), `100,${y(pts[pts.length - 1])}`].join(" ")
    : `0,${dbToFrac(base) * 100} 100,${dbToFrac(base) * 100}`;

  const fromEvent = (e: { clientX: number; clientY: number }): AutoPoint => {
    const r = ref.current!.getBoundingClientRect();
    return {
      t_ms: Math.max(0, ((e.clientX - r.left) / r.width) * total),
      gain_db: fracToDb((e.clientY - r.top) / r.height),
    };
  };
  /** The curve as the STORE has it, not as this render closed over it. Two
   *  points added in one tick (a double-click) both read the same stale props
   *  otherwise, and the second write silently discards the first. */
  const live = () =>
    ((useTimelineStore.getState().tracks.find((t) => t.id === track.id)?.automation ?? []) as AutoPoint[]);
  const hit = (e: { clientX: number; clientY: number }, list = live()) => {
    const r = ref.current!.getBoundingClientRect();
    return hitPoint(list, { x: e.clientX - r.left, y: e.clientY - r.top },
                    (p) => ({ x: (x(p) / 100) * r.width, y: (y(p) / 100) * r.height }));
  };

  const onDown = (e: React.PointerEvent) => {
    if (!armed || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const cur = live();
    const idx = hit(e, cur);
    if (idx >= 0 && (e.altKey || e.metaKey)) {           // alt-click removes
      setAutomation(track.id, removePoint(cur, idx));
      return;
    }
    // A new point is born under the cursor and dragged in the same gesture —
    // click-then-drag-to-place is one interaction, not two.
    let list = cur;
    let i = idx;
    if (i < 0) {
      const p = fromEvent(e);
      list = addPoint(cur, p);
      i = list.findIndex((q) => q.t_ms === Math.round(p.t_ms));
      if (i < 0) return;                                  // point cap reached
      setAutomation(track.id, list);
    }
    const move = (ev: PointerEvent) => {
      const p = fromEvent(ev);
      const want = { t_ms: Math.max(0, Math.round(p.t_ms)), gain_db: clampDb(p.gain_db) };
      list = movePoint(list, i, p);
      // The list re-sorts as a point passes its neighbour, so the index is
      // recovered from the values just written rather than remembered.
      i = list.findIndex((q) => q.t_ms === want.t_ms && q.gain_db === want.gain_db);
      if (i < 0) i = 0;
      setAutomation(track.id, list);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  if (!armed && !pts.length) return null;
  return (
    <div ref={ref} className={"ws-auto" + (armed ? " armed" : "")}
         onPointerDown={onDown}
         onContextMenu={(e) => {
           if (!armed) return;
           const cur = live();
           const idx = hit(e, cur);
           if (idx < 0) return;
           e.preventDefault();
           e.stopPropagation();
           setAutomation(track.id, removePoint(cur, idx));
         }}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none">
        <polyline points={poly} fill="none" vectorEffect="non-scaling-stroke" />
      </svg>
      {armed && pts.map((p, i) => (
        <i key={`${p.t_ms}:${i}`} style={{ left: `${x(p)}%`, top: `${y(p)}%` }}
           title={`${(p.t_ms / 1000).toFixed(2)}s · ${p.gain_db.toFixed(1)} dB`} />
      ))}
      {armed && !pts.length && (
        <span className="ws-autohint mono">click to add a volume point</span>
      )}
    </div>
  );
}

function getInsertionIndexAndMs(
  atMs: number,
  targetTrackId: string,
  clips: Clip[],
  excludeClipId?: string
): { insertIndex: number; insertMs: number } {
  // All clips currently on target track, sorted visually by t_start_ms
  const allTrackClips = clips
    .filter((c) => c.track_id === targetTrackId)
    .sort((a, b) => a.t_start_ms - b.t_start_ms);

  // Clips excluding the one being dragged/reordered
  const targetClips = allTrackClips.filter((c) => c.id !== excludeClipId);

  if (targetClips.length === 0) {
    return { insertIndex: 0, insertMs: 0 };
  }

  // If hovering before the midpoint of the first clip on track
  const first = allTrackClips[0];
  const firstMid = first.t_start_ms + first.duration_ms / 2;
  if (atMs < firstMid) {
    const insertIdx = first.id === excludeClipId ? 0 : 0;
    return { insertIndex: insertIdx, insertMs: first.t_start_ms };
  }

  for (let i = 0; i < allTrackClips.length; i++) {
    const c = allTrackClips[i];
    const mid = c.t_start_ms + c.duration_ms / 2;
    const nextMid = i < allTrackClips.length - 1
      ? allTrackClips[i + 1].t_start_ms + allTrackClips[i + 1].duration_ms / 2
      : Infinity;

    if (atMs >= mid && atMs < nextMid) {
      if (c.id === excludeClipId) {
        const idxInTarget = targetClips.findIndex((x) => x.t_start_ms > c.t_start_ms);
        const idx = idxInTarget === -1 ? targetClips.length : idxInTarget;
        return { insertIndex: idx, insertMs: c.t_start_ms + c.duration_ms };
      }
      const idxInTarget = targetClips.indexOf(c);
      const insertIndex = idxInTarget !== -1 ? idxInTarget + 1 : targetClips.length;
      return { insertIndex, insertMs: c.t_start_ms + c.duration_ms };
    }

    if (atMs < mid) {
      if (c.id === excludeClipId) {
        const idxInTarget = targetClips.findIndex((x) => x.t_start_ms >= c.t_start_ms);
        const idx = idxInTarget === -1 ? 0 : idxInTarget;
        return { insertIndex: idx, insertMs: c.t_start_ms };
      }
      const idxInTarget = targetClips.indexOf(c);
      const insertIndex = idxInTarget !== -1 ? idxInTarget : 0;
      return { insertIndex, insertMs: c.t_start_ms };
    }
  }

  const last = allTrackClips[allTrackClips.length - 1];
  return {
    insertIndex: targetClips.length,
    insertMs: last.t_start_ms + last.duration_ms,
  };
}

/** The undo chord, spelled for the platform — the desktop app ships on both.
 *  Reuses titlebar.ts's sniff rather than adding a second one. */
const MOD = isMacUA() ? "⌘" : "Ctrl+";

export default function WsTimeline({
  onRender,
  phone = false,
}: {
  onRender?: () => void;
  /** Only provided once the cut has a rendered asset. */
  /** The phone layout: icon gutter, no toolbar (the bar under the timeline
   *  carries those actions), no scene ribbon (the chips above it do). */
  phone?: boolean;
}) {
  const ws = useWorkspaceStore();
  const mixerPicked = useEditUi((s) => s.mixer);
  const setUi = useEditUi((s) => s.set);
  const selectedTrackId = useTimelineStore((s) => s.selectedTrackId);
  // The mixer gutter shows while a lane is being mixed, or when asked for.
  const mixer = !phone && (mixerPicked || !!selectedTrackId);
  const gutW = phone ? GUT_W.phone : mixer ? GUT_W.mixer : GUT_W.basic;
  LANE_LABEL_W = gutW;
  const editData = useEditDataCtx();
  const { clips, tracks, assets, beatsMs, selectedClipId, selectedClipIds,
          select, selectMany, patchClip, snap } = useTimelineStore();
  // A Set for the render: every clip on every lane asks "am I selected", and
  // `.includes` over a 40-clip marquee is that question answered 40 times per
  // clip on every frame of a group drag.
  const selSet = useMemo(() => new Set(selectedClipIds), [selectedClipIds]);
  const durationMs = useTimelineStore((s) => s.durationMs());
  const tlFps = useTimelineStore((s) => timelineFps(s.timeline));
  const beginGesture = useTimelineStore((s) => s.beginGesture);
  const endGesture = useTimelineStore((s) => s.endGesture);
  // Subscribed to the DEPTH, not to the stacks: the arrays are replaced on
  // every edit and re-rendering the whole slab for a step nobody can see is
  // the stutter reconcile already goes out of its way to avoid.
  const undoDepth = useTimelineStore((s) => s.undoStack.length);
  const redoDepth = useTimelineStore((s) => s.redoStack.length);
  const seek = usePlaybackStore((s) => s.seek);
  const onTick = usePlaybackStore((s) => s.onTick);

  const scrollRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const lanesRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [dropLane, setDropLane] = useState<string | null>(null);
  const [dropNote, setDropNote] = useState<string | null>(null);
  /** A job this panel queued and is still waiting on. The timeline's own
   *  actions are the only ones whose OUTCOME has nowhere else to appear:
   *  the queue popover reports the whole studio, and the note that says
   *  "queued…" clears itself after five seconds — so a job that failed two
   *  seconds later left the last thing on screen saying it was working.
   *  That is indistinguishable from a pod that has not got to it yet. */
  const [watchJob, setWatchJob] = useState<{ id: string; verb: string } | null>(null);
  /** The clip whose "Save as new block…" dialog is open. The menu item has
   *  always carried an ellipsis; this is what it now opens. */
  const [saveBlock, setSaveBlock] = useState<Clip | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  /** Lanes whose automation curve is being edited (UI only, never persisted —
   *  arming a lane is about this minute, not about the project). */
  const autoLanes = useEditUi((s) => s.autoLanes);
  /** The time scale, held still for the length of a gesture.
   *
   *  Every position on this timeline is a percentage of the whole duration, so
   *  trimming the clip that DEFINES the duration re-scales the ruler under the
   *  cursor and the edge crawls away from the pointer. Freezing the scale
   *  while a drag is in flight makes the edge track the pointer exactly; it
   *  re-fits on release. */
  const [frozenTotal, setFrozenTotal] = useState<number | null>(null);
  /** The trim in flight, for the frame card. Everything here is fixed for the
   *  length of the gesture — the readout itself is derived from the store's
   *  own clip on every render, so the card cannot drift from what a release
   *  would commit. */
  const [trimHud, setTrimHud] = useState<
    { clipId: string; side: "l" | "r"; origDur: number; scale: number;
      lane: HTMLElement; audio: boolean } | null>(null);
  const [assemblyIndicator, setAssemblyIndicator] = useState<{
    trackId: string; insertMs: number; insertIndex: number;
  } | null>(null);
  /** The rubber band in flight, in `.ws-tinner` coordinates and NOT in client
   *  ones: the slab scrolls under the gesture (it auto-scrolls at the edges),
   *  and an anchor held in viewport pixels slides off the content it was
   *  dropped on the moment it does. `n` is what the badge reports while the
   *  drag is live — a band whose hit count you only learn on release is one
   *  you have to draw twice. */
  const [marquee, setMarquee] = useState<
    { x0: number; y0: number; x1: number; y1: number; n: number } | null>(null);
  const dragRef = useRef<
    { id: string; startX: number; startMs: number; kind: string; laneW: number } | null>(null);
  const store = useTimelineStore;

  const [contextMenu, setContextMenu] = useState<{
    clip: Clip; x: number; y: number; hasNext: boolean; nextClip: Clip | null;
  } | null>(null);
  const [audioMenu, setAudioMenu] = useState<{ clip: Clip; x: number; y: number } | null>(null);
  const [blockModal, setBlockModal] = useState<{
    mode: BlockModalMode; clip: Clip; nextClip?: Clip | null;
  } | null>(null);

  /** Zoom around a fixed viewport x (keeps the time under the cursor put). */
  const zoomAt = (factor: number, clientX?: number) => {
    const el = scrollRef.current;
    setZoom((z) => {
      const next = Math.min(40, Math.max(1, z * factor));
      if (el) {
        const r = el.getBoundingClientRect();
        const anchorX = (clientX ?? r.left + r.width / 2) - r.left - LANE_LABEL_W;
        const contentX = el.scrollLeft + anchorX;               // px into the track area
        const laneW = (r.width - LANE_LABEL_W);
        const ratio = next / z;
        requestAnimationFrame(() => {
          el.scrollLeft = Math.max(0, contentX * ratio - anchorX);
          void laneW;
        });
      }
      return next;
    });
  };

  const total = frozenTotal ?? Math.max(1000, durationMs);
  const pct = (ms: number) => (ms / total) * 100;
  /** The store's snap at this lane's real scale, with the playhead as a
   *  target. The store's own `pxPerMs` is not this component's zoom, so the
   *  tolerance was a different number of pixels at every zoom but one. */
  const snapAt = (ms: number, o: { excludeClipId?: string; excludeIds?: readonly string[]; span?: number } = {}) =>
    snap(ms, { ...o, pxPerMs: trackPx > 0 ? trackPx / total : undefined,
               playheadMs: usePlaybackStore.getState().nowMs() });

  // Live playhead without re-rendering the tree — moved by TRANSFORM, not
  // `left`. A percentage `left` write is a layout pass per frame, and the
  // playhead carries a 12px blurred glow the full height of the lanes, so on
  // WKWebView every tick was layout + a blurred repaint band. A translate on
  // a promoted layer (will-change in workspace.css) is compositor-only. The
  // pixel width comes from a ResizeObserver on the wrap, and the position is
  // re-applied on resize so a paused playhead doesn't drift off its time.
  const headWrapRef = useRef<HTMLDivElement>(null);
  const headWrapW = useRef(0);
  const lastHeadMs = useRef(0);
  /** The track area's width in STATE, for the few things drawn per pixel
   *  (an audio clip's waveform pools its peaks to its own width). Quantised
   *  to 8 px so a resize does not re-render the lanes on every pixel; the
   *  playhead keeps reading the exact ref above. */
  const [trackPx, setTrackPx] = useState(0);
  /** The marker whose editor is open, and where its diamond was on screen. */
  const [markerEdit, setMarkerEdit] = useState<{ marker: TimelineMarker; anchor: DOMRect } | null>(null);
  useEffect(() => {
    const place = () => {
      if (headRef.current) {
        headRef.current.style.transform =
          `translateX(${(lastHeadMs.current / total) * headWrapW.current}px)`;
      }
    };
    const wrap = headWrapRef.current;
    let ro: ResizeObserver | null = null;
    if (wrap) {
      headWrapW.current = wrap.clientWidth;
      setTrackPx(Math.round(wrap.clientWidth / 8) * 8);
      ro = new ResizeObserver(() => {
        headWrapW.current = wrap.clientWidth;
        setTrackPx(Math.round(wrap.clientWidth / 8) * 8);
        place();
      });
      ro.observe(wrap);
    }
    lastHeadMs.current = usePlaybackStore.getState().nowMs();
    place();
    const off = onTick((ms) => { lastHeadMs.current = ms; place(); });
    return () => { ro?.disconnect(); off(); };
  }, [onTick, total]);

  const videoTracks = useMemo(
    () => tracks.filter((t) => t.kind === "video").sort((a, b) => b.idx - a.idx), [tracks]);
  const audioTracks = useMemo(
    () => tracks.filter((t) => t.kind === "audio").sort((a, b) => a.idx - b.idx), [tracks]);
  const anySolo = useMemo(() => soloActive(tracks), [tracks]);

  const blockIds = useMemo(
    () => clips.map((c) => c.block_id).filter(Boolean) as string[], [clips]);
  const { data: blockData } = useLiveQuery(
    async () => {
      if (!blockIds.length) return null;
      const { data: blocks } = await supabase
        .from("generation_blocks").select("*").in("id", blockIds);
      const { data: takes } = await supabase
        .from("block_takes").select("*").in("block_id", blockIds).order("created_at");
      const byBlock = new Map<string, BlockTake[]>();
      for (const t of (takes ?? []) as BlockTake[]) {
        byBlock.set(t.block_id, [...(byBlock.get(t.block_id) ?? []), t]);
      }
      const takeAssetIds = [...new Set((takes ?? []).map((t) => t.asset_id))];
      const { data: takeAssets } = takeAssetIds.length
        ? await supabase.from("assets").select("*").in("id", takeAssetIds)
        : { data: [] };
      return {
        blocks: new Map(((blocks ?? []) as GenerationBlock[]).map((b) => [b.id, b])),
        takes: byBlock,
        takeAssets: new Map(((takeAssets ?? []) as { id: string; b2_key: string }[]).map((a) => [a.id, a])),
      };
    },
    ["generation_blocks", "block_takes"], [blockIds.join(",")]
  );

  // Ruler ticks from the zoom: labels far enough apart to read, frames when
  // the lane is zoomed onto a cut, SMPTE at the timeline's own rate. Counted
  // in whole steps rather than accumulated, so 1000/24 does not drift a tick
  // off its frame by the end of a long cut.
  const ticks = useMemo(() => {
    const out: { at: number; major: boolean; label?: string }[] = [];
    const { major, minor } = rulerStep(trackPx / total, tlFps);
    const per = Math.max(1, Math.round(major / minor));
    const n = Math.floor(total / minor + 1e-6);
    // A cut longer than the ruler can sensibly hold (ticks beyond ~2000) is
    // only possible at a zoom the ladder has already coarsened for.
    for (let i = 0; i <= n && i < 4000; i++) {
      const at = i * minor;
      const isMajor = i % per === 0;
      out.push({ at, major: isMajor,
                 // Whole seconds read as 0:10; a ruler zoomed onto frames keeps
                 // the frame-accurate SMPTE it needs.
                 label: isMajor ? (major >= 1000 && at % 1000 === 0
                   ? `${Math.floor(at / 60000)}:${String(Math.floor(at / 1000) % 60).padStart(2, "0")}`
                   : smpte(at, tlFps, { short: total < 3600000 })) : undefined });
    }
    return out;
  }, [total, trackPx, tlFps]);

  const divisorPct = 100 / (total / 10000) / ws.divisor;

  /** The scene ribbon: runs of picture clips on the base lane that open the
   *  same scene, measured on the CUT (where the clips are), not on the plan. */
  const ribbon = useMemo(() => {
    const base = videoTracks[videoTracks.length - 1];
    if (!base || phone) return [] as { key: string; name: string; start: number; end: number }[];
    const laneClips = clips.filter((c) => c.track_id === base.id)
      .sort((a, b) => a.t_start_ms - b.t_start_ms);
    const out: { key: string; id: string; name: string; start: number; end: number }[] = [];
    for (const c of laneClips) {
      const b = c.block_id ? blockData?.blocks.get(c.block_id) : null;
      const sid = b?.scene_ids?.[0] ?? null;
      const sc = sid ? editData?.plan?.sceneById.get(sid) ?? null : null;
      if (!sc) continue;
      const last = out[out.length - 1];
      const end = c.t_start_ms + c.duration_ms;
      if (last && last.id === sc.id && c.t_start_ms - last.end < 100) last.end = Math.max(last.end, end);
      else out.push({ key: `${sc.id}:${out.length}`, id: sc.id, name: sceneTitle(sc), start: c.t_start_ms, end });
    }
    return out;
  }, [videoTracks, clips, blockData, editData?.plan, phone]);

  /** Press anywhere on the ruler (or grab the playhead) and drag to scrub. */
  const startScrub = (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const lane = (scrollRef.current?.querySelector(".ws-ruler .ws-rulertrack") as HTMLElement) ?? null;
    const rect = (lane ?? e.currentTarget).getBoundingClientRect();
    const to = (clientX: number) => {
      const f = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      seek(f * total);
    };
    to(e.clientX);
    setScrubbing(true);
    const move = (ev: PointerEvent) => to(ev.clientX);
    const up = () => {
      setScrubbing(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /** ── DRAG ON EMPTY LANE = RUBBER BAND ────────────────────────────────────
   *
   *  Attached to `.ws-track` rather than to the lane, so it can never fire on
   *  the sticky label column's buttons; clips `stopPropagation` on their own
   *  pointerdown, so anything that reaches here is genuinely empty lane. The
   *  automation overlay is `pointer-events: none` until its lane is armed and
   *  stops propagation once it is, so an armed lane still edits its curve.
   *
   *  A PRESS THAT DOES NOT TRAVEL IS A CLICK, and on empty lane a click means
   *  "select nothing" — which is also the only way out of a selection without
   *  one, and something this timeline simply did not do before. */
  const onLaneDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || ws.tool === "blade") return;
    const scroller = scrollRef.current;
    const tinner = lanesRef.current;
    if (!scroller || !tinner) return;
    e.preventDefault();
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    const base = additive ? [...useTimelineStore.getState().selectedClipIds] : [];

    // Anchored in CONTENT coordinates, once. Everything downstream re-reads
    // the live rect, so a slab that scrolls mid-gesture (below) keeps the
    // anchor glued to the lane it was dropped on.
    const t0 = tinner.getBoundingClientRect();
    const anchor = { x: e.clientX - t0.left, y: e.clientY - t0.top };
    const startX = e.clientX, startY = e.clientY;
    let last = { x: e.clientX, y: e.clientY };
    let dragging = false;
    let hits: string[] = [];
    let raf = 0;

    /** The band each lane sees, in ms. Converted per lane off its own
     *  `.ws-track` box: that is exact at any zoom, where comparing a clip's
     *  rendered rect is at the mercy of sub-pixel rounding — at fit zoom a
     *  200ms clip is a couple of pixels wide. */
    const bandsFor = (box: { top: number; bottom: number; left: number; right: number }) => {
      const out: MarqueeBand[] = [];
      for (const el of tinner.querySelectorAll<HTMLElement>("[data-track-id]")) {
        const id = el.dataset.trackId;
        const track = el.querySelector<HTMLElement>(".ws-track");
        if (!id || !track) continue;
        const lr = el.getBoundingClientRect();
        if (box.bottom <= lr.top || box.top >= lr.bottom) continue;   // misses this lane
        const tr = track.getBoundingClientRect();
        if (tr.width <= 0) continue;
        const toMs = (x: number) => ((x - tr.left) / tr.width) * total;
        out.push({
          trackId: id,
          fromMs: Math.max(0, toMs(Math.max(box.left, tr.left))),
          toMs: Math.max(0, toMs(Math.min(box.right, tr.right))),
        });
      }
      return out;
    };

    const paint = () => {
      const t = tinner.getBoundingClientRect();
      const cur = { x: last.x - t.left, y: last.y - t.top };
      const r = normalizeRect(anchor, cur);
      const box = {
        left: t.left + r.x, right: t.left + r.x + r.w,
        top: t.top + r.y, bottom: t.top + r.y + r.h,
      };
      hits = clipsInMarquee(useTimelineStore.getState().clips, bandsFor(box));
      setMarquee({ x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h,
                   n: additive ? new Set([...base, ...hits]).size : hits.length });
    };

    /** Reaching past the viewport. Without it a marquee at any zoom above
     *  "fit" can only take what happens to be on screen, and the gesture stops
     *  dead at the edge — which reads as the band being broken rather than as
     *  a missing feature. Driven by rAF off the LAST pointer position, so it
     *  keeps scrolling while the pointer is held still at the edge; a
     *  pointermove-driven version silently stops the moment the hand does. */
    const tick = () => {
      const { dx, dy } = edgeScroll(last, scroller.getBoundingClientRect(),
                                    { leftInset: LANE_LABEL_W });
      if (dx || dy) {
        scroller.scrollLeft += dx;
        scroller.scrollTop += dy;
        paint();
      }
      raf = requestAnimationFrame(tick);
    };

    const move = (ev: PointerEvent) => {
      last = { x: ev.clientX, y: ev.clientY };
      if (!dragging) {
        if (!isDrag(ev.clientX - startX, ev.clientY - startY)) return;
        dragging = true;
        raf = requestAnimationFrame(tick);
      }
      paint();
    };

    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (raf) cancelAnimationFrame(raf);
      setMarquee(null);
      if (!dragging) {
        // A click on empty lane clears the selection — and clears the lane
        // rack with it, since the two are alternatives.
        if (!additive) { select(null); useTimelineStore.getState().selectTrack(null); }
        return;
      }
      selectMany(hits, { mode: additive ? "add" : "replace" });
      if (hits.length && !ws.inspOpen) ws.set("inspOpen", true);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const onClipDown = (e: React.PointerEvent, c: Clip) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const st0 = useTimelineStore.getState();
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    // Shift-click PICKS rather than drags: it is the one gesture that has to
    // be able to take a clip back out of a selection, and starting a move on
    // the same press would drag whatever it had just added.
    if (additive && ws.tool === "select") {
      selectMany([c.id], { mode: "toggle" });
      if (!ws.inspOpen) ws.set("inspOpen", true);
      return;
    }
    // A press INSIDE an existing selection keeps the set — that is what makes
    // a group drag possible at all — and only moves the primary onto what was
    // pressed. Collapsing here instead would mean a group could never be
    // dragged by any of its own members. A press outside replaces it.
    const inSel = st0.selectedClipIds.includes(c.id);
    if (inSel && st0.selectedClipIds.length > 1) selectMany(st0.selectedClipIds, { primary: c.id });
    else select(c.id);
    // A LINK GROUP selects as one (lib/linkGroups), so this press may have
    // just made a multi-clip selection out of a single clip — ask the store,
    // not `selSet`, which is the selection from before the press.
    const picked = new Set(useTimelineStore.getState().selectedClipIds);
    const group = picked.size > 1;
    if (!ws.inspOpen) ws.set("inspOpen", true);
    if (ws.tool === "blade") {
      const lane = (e.currentTarget as HTMLElement).parentElement!;
      const r = lane.getBoundingClientRect();
      const atMs = ((e.clientX - r.left) / r.width) * total;
      void useTimelineStore.getState().splitAt(c.id, atMs);
      return;
    }
    if (ws.tool !== "select") return;
    const track = tracks.find((t) => t.id === c.track_id);
    if (track?.locked) return;

    // ── a GROUP drag: rigid, horizontal, on the lanes the clips are already on
    //
    // Deliberately not the single-clip drag N times over. Cross-lane movement
    // is meaningless for a set spanning several lanes, and assembly mode packs
    // ONE lane end to end — so a group in assembly mode falls back to dragging
    // the clip that was grabbed, and SAYS so rather than appearing to move a
    // selection it did not.
    if (group && !ws.autoAlign) {
      const locked = new Set(tracks.filter((t) => t.locked).map((t) => t.id));
      const movers = clips
        .filter((x) => picked.has(x.id) && !locked.has(x.track_id))
        .map((x) => ({ id: x.id, t_start_ms: x.t_start_ms }));
      if (!movers.length) return;
      const laneEl = (e.currentTarget as HTMLElement).parentElement!;
      const laneW = laneEl.getBoundingClientRect().width;
      const startX = e.clientX;
      const scale = total;
      let moved = false;
      setFrozenTotal(total);
      beginGesture(movers.length > 1 ? "Move clips" : "Move clip");
      const gmove = (ev: PointerEvent) => {
        if (!moved && !isDrag(ev.clientX - startX, 0)) return;
        moved = true;
        // Snap the clip UNDER THE POINTER and take the delta from where it
        // landed, so the whole set stays rigid: snapping each clip on its own
        // would let them drift apart onto different beats.
        const rawDelta = ((ev.clientX - startX) / laneW) * scale;
        const want = Math.max(0, c.t_start_ms + rawDelta);
        const snapped = ws.snap
          ? snapAt(want, { excludeIds: movers.map((m) => m.id), span: c.duration_ms }) : want;
        useTimelineStore.getState()
          .moveClips(groupMove(movers, snapped - c.t_start_ms), { undoable: false });
      };
      const gup = () => {
        window.removeEventListener("pointermove", gmove);
        window.removeEventListener("pointerup", gup);
        endGesture();
        setFrozenTotal(null);
        // A press that never travelled is a CLICK, and a click on one member
        // of a group means "just this one" — otherwise there is no way to pick
        // a single clip out of a selection without first clicking empty lane.
        if (!moved) select(c.id);
      };
      window.addEventListener("pointermove", gmove);
      window.addEventListener("pointerup", gup);
      return;
    }
    if (group && ws.autoAlign) {
      setDropNote(`Assembly mode re-orders one clip at a time — the other `
        + `${selSet.size - 1} stayed put. Turn Auto Align off to move them together.`);
    }

    const lane = (e.currentTarget as HTMLElement).parentElement!;
    const laneW = lane.getBoundingClientRect().width;
    dragRef.current = { id: c.id, startX: e.clientX, startMs: c.t_start_ms,
                        kind: track?.kind ?? "video", laneW };
    setFrozenTotal(total);
    beginGesture("Move clip");
    let targetLane: string | null = c.track_id;
    let currentInsertIndex: number | null = null;

    const move = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;

      const laneEls = lanesRef.current?.querySelectorAll<HTMLElement>("[data-track-id]") ?? [];
      targetLane = c.track_id;
      for (const el of laneEls) {
        const r = el.getBoundingClientRect();
        if (ev.clientY >= r.top && ev.clientY <= r.bottom) {
          const t = tracks.find((x) => x.id === el.dataset.trackId);
          if (t && t.kind === d.kind && !t.locked) targetLane = t.id;
          break;
        }
      }
      setDropLane(targetLane && targetLane !== c.track_id ? targetLane : null);

      if (ws.autoAlign && targetLane) {
        const laneEl = lanesRef.current?.querySelector<HTMLElement>(`[data-track-id="${targetLane}"] .ws-track`);
        if (laneEl) {
          const r = laneEl.getBoundingClientRect();
          const atMs = Math.max(0, ((ev.clientX - r.left) / r.width) * total);
          const ins = getInsertionIndexAndMs(atMs, targetLane, clips, d.id);
          currentInsertIndex = ins.insertIndex;
          setAssemblyIndicator({ trackId: targetLane, insertMs: ins.insertMs, insertIndex: ins.insertIndex });
        }
      } else {
        setAssemblyIndicator(null);
        const deltaMs = ((ev.clientX - d.startX) / d.laneW) * total;
        const raw = Math.max(0, d.startMs + deltaMs);
        // `undoable: false` through the drag — one undo entry is committed on
        // release. Patching undoably per pointermove filled the 60-deep stack
        // with one gesture, so ⌘Z could not reach past the last drag.
        patchClip(d.id, { t_start_ms: Math.round(ws.snap
                    ? snapAt(raw, { excludeClipId: d.id, span: c.duration_ms }) : raw) },
                  { undoable: false });
      }
    };

    const up = () => {
      const d = dragRef.current;
      if (d) {
        if (ws.autoAlign && targetLane && currentInsertIndex != null) {
          store.getState().reorderClipOnTrack(d.id, targetLane, currentInsertIndex);
        } else if (targetLane && targetLane !== c.track_id) {
          store.getState().moveClipToTrack(d.id, targetLane);
        }
      }
      endGesture();   // after the re-pack: it is part of this gesture
      dragRef.current = null;
      setDropLane(null);
      setFrozenTotal(null);
      setAssemblyIndicator(null);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /** Trim by dragging an end.
   *
   *  The left edge moves the source in-point WITH the clip start, so the
   *  frames you see are the frames you keep; the right edge moves the
   *  out-point. Both are clamped to the source media — a clip cannot be
   *  dragged longer than the file it plays — and to a floor that leaves
   *  something to grab. In assembly mode the lane closes up behind the trim,
   *  which is the whole point of that mode. */
  const onTrimDown = (e: React.PointerEvent, c: Clip, side: "l" | "r") => {
    if (e.button !== 0 || ws.tool !== "select") return;
    e.preventDefault();
    e.stopPropagation();
    const track = tracks.find((t) => t.id === c.track_id);
    if (track?.locked) return;
    select(c.id);
    if (!ws.inspOpen) ws.set("inspOpen", true);
    const laneEl = (e.currentTarget as HTMLElement).closest(".ws-track") as HTMLElement | null;
    if (!laneEl) return;
    const laneW = laneEl.getBoundingClientRect().width;
    const scale = total;                       // frozen for the gesture, below
    setFrozenTotal(total);
    setTrimHud({ clipId: c.id, side, origDur: c.duration_ms, scale, lane: laneEl,
                 audio: track?.kind === "audio" });
    beginGesture("Trim clip");
    const orig = { ...c };
    // A handle moves in TIMELINE ms; `in_ms`/`out_ms` are SOURCE ms. The two
    // scales are the same only at 1x, so every clamp and every write across
    // them carries the rate — and on a REVERSED clip the two handles move the
    // opposite ends of the source window, which is what this used to get
    // wrong. All of that lives in `clipFrames.trimPatch`, with tests: this
    // component owns the pointer and the snap grid and nothing else, the same
    // split `marquee.edgeScroll` already follows.
    const asset = assets.get(c.asset_id);
    const startX = e.clientX;

    const move = (ev: PointerEvent) => {
      const dMs = ((ev.clientX - startX) / laneW) * scale;
      let edge = orig.t_start_ms + (side === "l" ? 0 : orig.duration_ms) + dMs;
      if (ws.snap) edge = snapAt(edge, { excludeClipId: orig.id });
      patchClip(orig.id, trimPatch(orig, side, edge, asset), { undoable: false });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      // Close the gap the trim left BEFORE committing, so undo puts the lane
      // back the way it was rather than half-way.
      if (ws.autoAlign) useTimelineStore.getState().autoAlignTrack(orig.track_id);
      endGesture();
      setFrozenTotal(null);
      setTrimHud(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const trimHandles = (c: Clip) => (
    <>
      <span className="ws-trim l" title="Drag to trim the start"
            onPointerDown={(e) => onTrimDown(e, c, "l")} />
      <span className="ws-trim r" title="Drag to trim the end"
            onPointerDown={(e) => onTrimDown(e, c, "r")} />
    </>
  );

  /** A FADE HANDLE (ED-4): the diamond at the clip's top edge sits where its
   *  fade-in ends (or its fade-out begins); dragging it inward lengthens the
   *  ramp. It writes the one `fade` op the render reads for picture and sound
   *  alike (lib/layerLook), and the whole drag is ONE undo step — the patches
   *  in flight are not undoable and `endGesture` records the difference, the
   *  trim's own shape. Nothing re-scales under the pointer: a fade never
   *  changes the clip's length, so the timeline's total cannot move. */
  const onFadeDown = (e: React.PointerEvent, c: Clip, side: "in" | "out") => {
    if (e.button !== 0 || ws.tool !== "select") return;
    e.preventDefault();
    e.stopPropagation();
    const track = tracks.find((t) => t.id === c.track_id);
    if (track?.locked) return;
    select(c.id);
    const laneEl = (e.currentTarget as HTMLElement).closest(".ws-track") as HTMLElement | null;
    if (!laneEl) return;
    const laneW = laneEl.getBoundingClientRect().width;
    const scale = total;
    const orig = { ...c };
    const f0 = fadeOf(orig.ops);
    const anchor = side === "in" ? orig.t_start_ms + f0.in_ms
      : orig.t_start_ms + orig.duration_ms - f0.out_ms;
    const startX = e.clientX;
    beginGesture("Fade");
    const move = (ev: PointerEvent) => {
      const f = fadeDrag(orig, side, anchor + ((ev.clientX - startX) / laneW) * scale);
      patchClip(orig.id, { ops: withFade(orig.ops, f) }, { undoable: false });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      endGesture();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const fadeHandles = (c: Clip) => {
    // The ramps as the render clamps them, so the drawing is the fade you get.
    const [fi, fo] = clipFade(c);
    const dur = Math.max(1, c.duration_ms);
    const s = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
    const black = fadeOf(c.ops).kind === "black";
    return (
      <>
        {fi > 0 && (
          <svg className="ws-faderamp in" viewBox="0 0 1 1" preserveAspectRatio="none"
               style={{ width: `${(fi / dur) * 100}%` }} aria-hidden>
            <polygon points="0,0 1,0 0,1" />
            <line x1="0" y1="1" x2="1" y2="0" />
          </svg>
        )}
        {fo > 0 && (
          <svg className="ws-faderamp out" viewBox="0 0 1 1" preserveAspectRatio="none"
               style={{ width: `${(fo / dur) * 100}%` }} aria-hidden>
            <polygon points="0,0 1,0 1,1" />
            <line x1="0" y1="0" x2="1" y2="1" />
          </svg>
        )}
        <span className={"ws-fadeh in" + (fi > 0 ? " set" : "")}
              style={{ left: `${(fi / dur) * 100}%` }}
              title={fi > 0 ? `Fade in ${s(fi)}${black ? " from black" : ""} — drag to change`
                : "Drag right to fade in"}
              onPointerDown={(e) => onFadeDown(e, c, "in")} />
        <span className={"ws-fadeh out" + (fo > 0 ? " set" : "")}
              style={{ right: `${(fo / dur) * 100}%` }}
              title={fo > 0 ? `Fade out ${s(fo)}${black ? " to black" : ""} — drag to change`
                : "Drag left to fade out"}
              onPointerDown={(e) => onFadeDown(e, c, "out")} />
      </>
    );
  };

  /** The frame card for a trim in flight.
   *
   *  It follows the EDGE rather than the pointer: the two part company the
   *  moment a clamp binds, and an edge that has stopped moving under a card
   *  that has not is the one reading that would make the card a liar. The
   *  lane's rect is re-read per render rather than captured — the slab scrolls
   *  horizontally, and a card anchored to a stale rect drifts off its own
   *  clip. */
  const trimCard = (() => {
    if (!trimHud) return null;
    const c = clips.find((x) => x.id === trimHud.clipId);
    if (!c) return null;
    const asset = assets.get(c.asset_id) ?? null;
    const r = trimHud.lane.getBoundingClientRect();
    const edgeMs = trimHud.side === "l" ? c.t_start_ms : c.t_start_ms + c.duration_ms;
    return (
      <TrimFramePopover
        asset={asset}
        audio={trimHud.audio}
        readout={trimReadout(c, trimHud.side, asset,
                             { origDurationMs: trimHud.origDur, minMs: MIN_CLIP_MS })}
        x={r.left + (edgeMs / trimHud.scale) * r.width}
        y={r.top}
      />
    );
  })();

  // ── drop a block or a library asset onto a lane ───────────────────────────
  const dropAt = (e: React.DragEvent) => {
    const track = (e.currentTarget as HTMLElement).querySelector(".ws-track");
    const r = (track ?? (e.currentTarget as HTMLElement)).getBoundingClientRect();
    const raw = Math.max(0, ((e.clientX - r.left) / r.width) * total);
    return Math.round(ws.snap ? snapAt(raw) : raw);
  };

  const dropBlock = async (blockId: string, track: Track, atMs: number, insertIndex?: number) => {
    const { data: b } = await supabase.from("generation_blocks")
      .select("id,idx,status,active_take_id,t_start_ms,t_end_ms,params")
      .eq("id", blockId).maybeSingle();
    if (!b) { setDropNote("That block no longer exists."); return; }
    const block = b as Pick<GenerationBlock,
      "id" | "idx" | "status" | "active_take_id" | "t_start_ms" | "t_end_ms" | "params">;
    // Named for what it IS on every line it appears in, the lane's label
    // included — "Block 9 has no kept take yet" about a chain sends someone
    // looking for a shot that is not there.
    const name = blockLabel(blockKind(block), block.idx);
    if (!block.active_take_id) {
      setDropNote(`${name} has no kept take yet (${block.status}) — ` +
                  `it can go on the timeline once a render lands.`);
      return;
    }
    const { data: take } = await supabase.from("block_takes")
      .select("asset_id").eq("id", block.active_take_id).maybeSingle();
    const assetId = (take as { asset_id?: string } | null)?.asset_id;
    if (!assetId) { setDropNote("That take has no media."); return; }
    const { data: asset } = await supabase.from("assets").select("*").eq("id", assetId).maybeSingle();
    if (!asset) { setDropNote("That take's media is missing."); return; }

    // A SECOND COPY IS A REAL EDIT, so a drag gets one. This refused outright
    // — and nothing else in the app has ever held the one-clip-per-block rule
    // that implied: the rail's own tooltip offers "another copy", ⌘D on a
    // block clip makes one, `splitAt` copies `block_id` onto both halves, and
    // the sync has keyed its repoint and its relabel to a LIST of clips per
    // block since it was measured finding 51 blocks with more than one. Every
    // copy plays the block's active take and follows it there. What keeps
    // refusing is the AUTOMATIC inserts — `placeBlockPlaceholder` and the
    // sync's own insert branch — because nobody asked for those, and a copy
    // appearing on its own is not an edit anyone made.
    //
    // PICTURE clips only, the rule `exclusionsAfterStep` and the sync already
    // state: `detachedClipFrom` copies `block_id` onto the detached audio
    // half, so counting every lane called a block whose picture was deleted
    // and whose sound outlived it "already on the timeline" — with no way to
    // put the picture back. Read from the STORE rather than this render's
    // closure, so two quick drops name themselves in order.
    const live = store.getState().clips;
    const videoLanes = new Set(videoTracks.map((t) => t.id));
    const already = live.filter((c) => c.block_id === block.id && videoLanes.has(c.track_id));
    // Named the way ⌘D names a copy — one spelling — and that is also what
    // keeps it legible: the sync rewrites the studio's own auto forms on a
    // renumber and leaves everything else alone, so two clips both called
    // "Block 8" would stay identical on the lane forever. The trade is ⌘D's
    // own: a copy's number goes stale if shots are inserted ahead of it.
    const label = already.length
      ? nextCopyLabel(name, live.map((c) => c.label ?? ""))
      : name;
    await store.getState().insertAsset(asset as Asset, track.id, atMs, {
      blockId: block.id,
      label,
      durationMs: block.t_end_ms - block.t_start_ms,
      insertIndex,
    });
    // Said rather than silent: dropping the wrong row is easy, and "there are
    // now two of these" is the fact the old refusal was carrying.
    setDropNote(already.length
      ? `${label} — ${already.length + 1} copies of ${name} are on this cut, all playing its take.`
      : null);
  };

  const dropAsset = async (assetId: string, track: Track, atMs: number, insertIndex?: number) => {
    const known = assets.get(assetId);
    const asset = known ?? ((await supabase.from("assets").select("*").eq("id", assetId)
      .maybeSingle()).data as Asset | null);
    if (!asset) { setDropNote("That asset is missing."); return; }
    const wantAudio = track.kind === "audio";
    if (wantAudio !== (asset.kind === "audio")) {
      setDropNote(asset.kind === "audio"
        ? "Audio belongs on an audio lane."
        : `${asset.kind} media belongs on a video lane.`);
      return;
    }
    // Measuring a file the registry could not size is a network round trip
    // (~1s on a 6MB track), and a drop that appears to do nothing for a second
    // reads as a drop that failed.
    if (asset.duration_ms == null && !isStill(asset)) {
      setDropNote(`Reading how long ${asset.b2_key.split("/").pop()} is…`);
    }
    const clip = await store.getState().insertAsset(asset, track.id, atMs, { insertIndex });
    // A dropped file lands at its FULL length. When neither the registry nor
    // the browser can size it the clip falls back to a constant, and a clip
    // that is quietly the wrong length reads as the drop being broken — so it
    // is said, with the reason and the way out.
    const sized = store.getState().assets.get(asset.id);
    setDropNote(clip && sized?.duration_ms == null && !isStill(asset)
      ? `Couldn't read how long ${asset.b2_key.split("/").pop()} is — it landed at `
        + `${((clip.duration_ms ?? 0) / 1000).toFixed(1)}s. Drag its right edge to the length you want.`
      : null);
  };

  const laneDrop = (track: Track) => ({
    onDragOver: (e: React.DragEvent) => {
      const types = Array.from(e.dataTransfer.types);
      if (!types.includes(DND_BLOCK) && !types.includes(DND_ASSET)) return;
      e.preventDefault();                       // without this, no drop fires
      e.dataTransfer.dropEffect = "copy";
      if (!track.locked && dropLane !== track.id) setDropLane(track.id);

      if (ws.autoAlign && !track.locked) {
        const laneEl = (e.currentTarget as HTMLElement).querySelector(".ws-track");
        const r = (laneEl ?? (e.currentTarget as HTMLElement)).getBoundingClientRect();
        const atMs = Math.max(0, ((e.clientX - r.left) / r.width) * total);
        const ins = getInsertionIndexAndMs(atMs, track.id, clips);
        setAssemblyIndicator({ trackId: track.id, insertMs: ins.insertMs, insertIndex: ins.insertIndex });
      }
    },
    onDragLeave: (e: React.DragEvent) => {
      if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) return;
      setDropLane((l) => (l === track.id ? null : l));
      setAssemblyIndicator(null);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDropLane(null);
      const targetInsertIndex = (ws.autoAlign && assemblyIndicator?.trackId === track.id)
        ? assemblyIndicator.insertIndex : undefined;
      setAssemblyIndicator(null);

      if (track.locked) { setDropNote(`${track.name ?? "That lane"} is locked.`); return; }
      const atMs = dropAt(e);
      const blockId = e.dataTransfer.getData(DND_BLOCK);
      const assetId = e.dataTransfer.getData(DND_ASSET);
      if (blockId) {
        if (track.kind !== "video") { setDropNote("Blocks are video — drop them on a video lane."); return; }
        void dropBlock(blockId, track, atMs, targetInsertIndex);
      } else if (assetId) {
        void dropAsset(assetId, track, atMs, targetInsertIndex);
      }
    },
  });

  /** Copy / paste / duplicate, shared by both context menus and the key map.
   *
   *  One implementation rather than two: the picture menu and the sound menu
   *  offer the same three actions on the same clips (a detached pair is two
   *  rows), and the note they report through lives here. The store does the
   *  work and hands back a sentence when there is something to say — a paste
   *  that landed somewhere other than the playhead, or could not run at all.
   *  Silence means it did exactly what the label promised. */
  /** The clips an action on `clip` means: the whole selection when the
   *  clicked clip is part of a bigger one, else that clip alone. */
  const actOn = (clip: Clip): string[] => {
    const ids = store.getState().selectedClipIds;
    return ids.length > 1 && ids.includes(clip.id) ? ids : [clip.id];
  };
  const clipCopy = (clip: Clip) => {
    const ids = actOn(clip);
    const ok = store.getState().copyClips(ids);
    const n = store.getState().clipboard?.entries.length ?? 0;
    setDropNote(!ok ? "Couldn't copy that clip."
      : n > 1 ? `Copied ${n} clips — ⌘V pastes them at the playhead, spacing kept.`
      : `Copied “${clip.label ?? "clip"}”${clip.linked_clip_id ? " and its linked half" : ""}.`);
  };
  const clipPaste = (clip: Clip) => {
    void store.getState().pasteClip(clip.track_id, usePlaybackStore.getState().nowMs())
      .then((note) => note && setDropNote(note), (err) => {
        console.error("paste failed", err);
        setDropNote(`Couldn't paste: ${(err as Error)?.message ?? err}`);
      });
  };
  const clipDuplicate = (clip: Clip) => {
    void store.getState().duplicateClips(actOn(clip))
      .then((note) => note && setDropNote(note), (err) => {
        console.error("duplicate failed", err);
        setDropNote(`Couldn't duplicate: ${(err as Error)?.message ?? err}`);
      });
  };
  /** Why paste is unavailable on this clip's lane, in the words the tooltip
   *  should use. `pasteTarget` answers the same question the store asks at
   *  write time, so a greyed item and a refused action always agree. */
  const pasteBlockerFor = (clip: Clip): string | null => {
    const cb = clips.length ? store.getState().clipboard : null;
    if (!cb) return "Nothing has been copied yet.";
    const t = groupTargets(cb, tracks, clip.track_id);
    return "error" in t ? t.error : null;
  };

  /** Save this clip's trimmed window as a block of its own. Given the PICTURE
   *  clip: on an audio menu the caller passes the linked half, because the
   *  block is made from the picture and a detached pair mirrors its geometry,
   *  so the trim is the same one either way. */
  const saveAsNewBlock = (clip: Clip) => setSaveBlock(clip);

  /** Queue it, once the dialog has answered WHERE it goes. Split from the
   *  menu handler so the placement is a decision the user made rather than
   *  one this function assumed. */
  const doSaveAsNewBlock = (clip: Clip, placement: BlockPlacement) => {
    const a = assets.get(clip.asset_id);
    void queueBlockFromClip(clip, a, {
      projectId: a?.project_id,
      episodeId: store.getState().timeline?.episode_id,
      append: placement === "append",
      // A BLOCKLESS clip (a landed extend/chain from before those made blocks,
      // or imported media) is PROMOTED into the storyboard beside its nearest
      // lane neighbour — chosen here, where the lane is on screen.
      afterBlockId: clip.block_id ? undefined
        : nearestLaneBlockId(store.getState().clips, clip),
    }).then((job) => {
      // The cut is one ffmpeg pass on the pod's cpu lane, so it is seconds
      // rather than GPU-minutes — but it is still queued work, and the clip
      // does not change until it lands. Watched to the end: a job that fails
      // two seconds later must not leave the note saying it is working.
      setWatchJob({ id: job.id, verb: `Saving “${clip.label ?? "block"}” as a new block` });
      setDropNote(
        `Saving “${clip.label ?? "block"}” as a new block — the trim is being cut `
        + "to its own take. The clip will repoint when it lands.");
    }, (err) => {
      console.error("save as new block failed", err);
      setDropNote(`Couldn't save that as a new block: ${(err as Error)?.message ?? err}`);
    });
  };

  // The keyboard's actions report here. `useTimelineKeys` is mounted by
  // Workspace and cannot reach this component's state, so the note travels as
  // a signal — see lib/timelineSignals.ts.
  useEffect(() => onTimelineNote(setDropNote), []);

  useEffect(() => {
    // A note about work still in flight stays until the work settles —
    // otherwise the outcome arrives with nothing left on screen to correct.
    if (!dropNote || watchJob) return;
    const t = setTimeout(() => setDropNote(null), 5000);
    return () => clearTimeout(t);
  }, [dropNote, watchJob]);

  useLiveQuery(async () => {
    if (!watchJob) return null;
    const { data } = await supabase.from("jobs")
      .select("id,status,error_msg").eq("id", watchJob.id).maybeSingle();
    const row = data as { status?: string; error_msg?: string | null } | null;
    if (!row || row.status === "queued" || row.status === "running") return null;
    setWatchJob(null);
    if (row.status === "done") setDropNote(`${watchJob.verb} — done.`);
    else if (row.status === "canceled") setDropNote(`${watchJob.verb} — canceled.`);
    else {
      // The provider's own sentence, verbatim. "unknown job kind
      // 'block_from_clip'" says the pod is on an older build, and rewording it
      // into something friendlier would cost the one word that identifies it.
      setDropNote(`${watchJob.verb} — failed: ${row.error_msg || "no reason recorded"}`);
    }
    return null;
    // Polled as well as subscribed: a cpu-lane job can start AND finish inside
    // one realtime debounce, and a missed event here means the note says
    // "working" for good.
  }, ["jobs"], [watchJob?.id], 300, watchJob ? 2000 : 0);

  // ── pinch / ctrl-wheel zoom, anchored at the pointer ──────────────────────
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      // trackpad pinch arrives as wheel + ctrlKey; ⌘/ctrl + wheel too
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      // clamp per event: a mouse wheel notch is ~120px and a pinch is ~1-10,
      // so an unclamped exponent turns one flick into 10x zoom
      const d = Math.max(-40, Math.min(40, e.deltaY));
      zoomAt(Math.exp(-d * 0.008), e.clientX);
    };
    let pinch = 0;
    const dist = (t: TouchList) =>
      Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) pinch = dist(e.touches);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 2 || !pinch) return;
      e.preventDefault();
      const d = dist(e.touches);
      const mid = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      if (Math.abs(d - pinch) > 2) { zoomAt(d / pinch, mid); pinch = d; }
    };
    const onTouchEnd = () => { pinch = 0; };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const takeChips = (c: Clip) => {
    const takes = c.block_id ? blockData?.takes.get(c.block_id) ?? [] : [];
    if (!takes.length) return null;
    return (
      <div className="takes">
        {takes.slice(0, 6).map((t) => (
          <span key={t.id} style={
            t.state === "kept" ? { height: 11, background: "var(--acc-t)" }
              : t.state === "rejected" ? { height: 8, background: "rgba(240, 138, 123, 0.5)" }
              : { height: 8, background: "rgba(255,255,255,.16)" }
          } />
        ))}
      </div>
    );
  };

  const renderVideoClip = (c: Clip) => {
    const block = c.block_id ? blockData?.blocks.get(c.block_id) : null;
    const asset = assets.get(c.asset_id);
    // `displayBlockStatus` is what keeps `stale` off the cut: the clip plays
    // the take that rendered, and painting it purple while you edit says the
    // picture is wrong when what moved on is the PLAN. Stale is reported on the
    // storyboard and on the director's banner — see lib/staleBlocks.
    const status = displayBlockStatus(block?.status, !!block?.active_take_id);
    const speed = asArray<{ op: string; rate?: number }>(c.ops).find((o) => o.op === "speed");
    // A CHAIN IS NOT A SHOT. It is the join between two of them, so it reads
    // as its own thing on the lane rather than as another block of the plan —
    // and an extension likewise. `blockKind` is the one place that decides; a
    // clip with no block yet (a placeholder still, a render in flight) has no
    // kind and stays neutral.
    const kind = block ? blockKind(block) : null;
    const sub = status === "planned" ? `planned · ${(c.duration_ms / 1000).toFixed(1)}s`
      : `${(c.duration_ms / 1000).toFixed(1)}s${speed ? ` · ×${speed.rate}` : ""}`;
    // OUT OF DATE is the plan's word, shown only where the product shows
    // stale at all (lib/staleBlocks STALE_UI) — the take on the lane is fine.
    const stale = STALE_UI && planBlockStatus(block?.status, !!block?.active_take_id) === "stale";
    const job = block ? jobForBlock(editData?.jobs ?? [], block.id) : undefined;
    const busy = !!job || block?.status === "generating";
    return (
      <div
        key={c.id}
        className={"ws-clip" + (selSet.has(c.id) ? " on" : "")
          + (busy ? " busy" : "")
          + (selSet.size > 1 && selectedClipId === c.id ? " pri" : "")
          + (status === "planned" ? " planned" : "")
          + (c.disabled ? " off" : "")
          + (kind ? clipKindClass(kind) : "")}
        data-group={c.link_group_id ? "1" : undefined}
        title={c.disabled ? "Off — stays on the cut and does not play (shift-E turns it on)" : undefined}
        style={{ left: `${pct(c.t_start_ms)}%`, width: `${pct(c.duration_ms)}%` }}
        onPointerDown={(e) => onClipDown(e, c)}
        onDoubleClick={() => c.block_id && ws.openModal({ kind: "takes", blockId: c.block_id })}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          select(c.id);
          const trackClips = clips
            .filter((x) => x.track_id === c.track_id)
            .sort((a, b) => a.t_start_ms - b.t_start_ms);
          const idx = trackClips.findIndex((x) => x.id === c.id);
          const nextC = idx !== -1 && idx < trackClips.length - 1 ? trackClips[idx + 1] : null;

          setContextMenu({
            clip: c,
            x: e.clientX,
            y: e.clientY,
            hasNext: Boolean(nextC),
            nextClip: nextC,
          });
        }}
      >
        <div className="body">
          {status !== "planned" && (
            // The frames this clip PLAYS, windowed to its trim (lib/filmstrip);
            // the plain strip until ingest has written the media's sprite.
            <ClipFilmstrip meta={asset?.meta} inMs={c.in_ms} durationMs={c.duration_ms}
                           ops={c.ops} px={(trackPx * c.duration_ms) / total} />
          )}
          {stale && !busy && (
            <span className="qs-cchip" title="The plan for this shot changed after this take was made">
              <RefreshCw size={11} aria-hidden /> Out of date
            </span>
          )}
          {busy && (
            <span className="qs-cbusy" role="status">
              <b>{block?.active_take_id ? "Retake rendering" : "Rendering"}</b>
              <span className="num">
                {job?.status === "queued" ? "Waiting for a worker"
                  : job?.progress ? `${Math.round(job.progress * 100)}%` : "Starting"}
              </span>
            </span>
          )}
          {c.transition_in?.type === "xfade" && (
            <span className="ws-xfade mono">
              Xfade<br />{((c.transition_in.dur_ms ?? 0) / 1000).toFixed(1)}s
            </span>
          )}
          {c.transition_in?.type === "generated" && (
            <span style={{
              position: "absolute", left: 0, top: 0, bottom: 0, width: 14,
              background: "linear-gradient(90deg, rgba(255, 255, 255, 0.33), transparent)",
            }} />
          )}
          <span className="lbl" style={status === "planned" ? { color: "var(--ink3)" } : undefined}>
            {c.label ?? asset?.b2_key.split("/").pop() ?? "clip"}
          </span>
          <span className="sub" style={
            status === "planned" ? { color: "var(--ink3)" } : undefined
          }>{sub}</span>
          {/* A silent picture has to say it is silent — otherwise "detach"
              reads as "the audio vanished". */}
          {c.audio_detached && (
            <span className="ws-detached" title={c.linked_clip_id
              ? "Audio is on an audio lane, linked to this clip"
              : "Audio is on an audio lane and unlinked — they move separately now"}>
              {c.linked_clip_id ? <Link2 size={9} /> : <AudioLines size={9} />}
              {c.linked_clip_id ? "A/V" : "AUD"}
            </span>
          )}
        </div>
        {takeChips(c)}
        {fadeHandles(c)}
        {trimHandles(c)}
      </div>
    );
  };

  /** Every video clip whose block audio is still baked into the picture. */
  const attachedBlockClips = useMemo(() => {
    const videoIds = new Set(tracks.filter((t) => t.kind === "video" && !t.locked).map((t) => t.id));
    return clips.filter((c) => videoIds.has(c.track_id) && !c.audio_detached && !c.linked_clip_id);
  }, [clips, tracks]);

  const detachAll = async () => {
    const store_ = useTimelineStore.getState();
    let n = 0;
    try {
      for (const c of attachedBlockClips) {
        if (await store_.detachAudio(c.id)) n++;
      }
    } catch (err) {
      // Half-done is the honest report: the clips already detached stay
      // detached, and saying which one stopped is what makes it fixable.
      console.error("detach audio failed", err);
      setDropNote(`Detached ${n} of ${attachedBlockClips.length} — the rest failed. `
        + `${(err as Error)?.message ?? "See the console."}`);
      return;
    }
    setDropNote(n
      ? `Moved ${n} clip${n === 1 ? "'s" : "s'"} audio onto audio lanes — faders, solo and automation reach it now.`
      : "Nothing to detach.");
  };

  /** Split at the playhead: the selected clip when the playhead is inside it,
   *  else whatever picture is under the playhead on the base lane. */
  const splitHere = () => {
    const at = usePlaybackStore.getState().nowMs();
    const st = useTimelineStore.getState();
    const inside = (c: Clip) => at > c.t_start_ms + 40 && at < c.t_start_ms + c.duration_ms - 40;
    const sel = st.clips.find((c) => c.id === st.selectedClipId);
    const base = videoTracks[videoTracks.length - 1];
    const target = sel && inside(sel) ? sel
      : st.clips.find((c) => c.track_id === base?.id && inside(c));
    if (!target) { setDropNote("Nothing under the playhead to split — move it onto a clip."); return; }
    void st.splitAt(target.id, at);
  };
  /** The selected picture clip and the one before it on its lane — a
   *  transition goes INTO a clip, from the one ahead of it. */
  const selClip = clips.find((c) => c.id === selectedClipId) ?? null;
  const selIsVideo = !!selClip && tracks.find((t) => t.id === selClip.track_id)?.kind === "video";
  const prevOf = (c: Clip) => clips
    .filter((x) => x.track_id === c.track_id && x.t_start_ms < c.t_start_ms)
    .sort((a, b) => b.t_start_ms - a.t_start_ms)[0] ?? null;
  const setTransition = (ms: number | null) => {
    if (!selClip) return;
    patchClip(selClip.id, { transition_in: ms == null ? null : { type: "xfade", dur_ms: ms, style: "fade" } });
  };
  const zoomMax = 40;
  const zoomLog = Math.log(zoom) / Math.log(zoomMax);

  return (
    <div className={"ws-slab qs-tl" + (phone ? " phone" : "") + (mixer ? " mixer" : "")}
         style={{ ["--gut" as string]: `${gutW}px` }}>
      {!phone && (
      <div className="qs-tlbar" role="toolbar" aria-label="Timeline">
        {/* The cut picker — `timelines` holds a list per episode. */}
        <TimelineMenu />
        <span className="qs-vsep" aria-hidden="true" />
        <button type="button" className="qs-tlb" onClick={splitHere}
                title="Split at the playhead (S) — the selected clip, or the picture under the playhead">
          <Scissors size={15} aria-hidden /> Split
        </button>
        {/* Snap: edges, markers, the playhead and beats catch a drag, and a
            drag nothing catches lands on a frame. */}
        <button type="button" className={"qs-tlb" + (ws.snap ? " on" : "")} aria-pressed={ws.snap}
                title={ws.snap
                  ? "Snap is on — clip edges, markers, the playhead and beats catch a drag"
                  : "Snap is off — drags land wherever they are let go"}
                onClick={() => ws.toggle("snap")}>
          <Magnet size={15} aria-hidden /> Snap
        </button>
        <button type="button" className={"qs-tlb" + (ws.autoAlign ? " on" : "")} aria-pressed={ws.autoAlign}
                title={ws.autoAlign
                  ? "Closing gaps: shots stay end to end with nothing between them. Click to place freely."
                  : "Close gaps: pack every lane end to end and keep it that way as you edit"}
                onClick={() => {
                  ws.toggle("autoAlign");
                  if (!ws.autoAlign) useTimelineStore.getState().autoAlignAllTracks();
                }}>
          <AlignHorizontalSpaceAround size={15} aria-hidden /> Close gaps
        </button>
        <Dropdown width={260} align="left"
          trigger={({ open, toggle }) => (
            <button type="button" className={"qs-tlb" + (open ? " on" : "")} onClick={toggle}
                    aria-haspopup="menu" aria-expanded={open}
                    title={selIsVideo ? "Choose how the selected shot comes in" : "Select a shot first"}>
              <Blend size={15} aria-hidden /> Add a transition
            </button>
          )}>
          {(close) => (
            <div role="menu" aria-label="Transition into the selected shot">
              {!selIsVideo ? (
                <div className="ws-menu-label">Select a shot on the picture lane first.</div>
              ) : (
                <>
                  <div className="ws-menu-label">Into {selClip?.label ?? "this shot"}</div>
                  {([null, 500, 1000, 2000] as const).map((ms) => {
                    const on = ms == null ? !selClip?.transition_in
                      : selClip?.transition_in?.type === "xfade" && selClip.transition_in.dur_ms === ms;
                    return (
                      <button key={String(ms)} role="menuitemradio" aria-checked={!!on}
                              className={"ws-menu-row" + (on ? " on" : "")}
                              onClick={() => { close(); setTransition(ms); }}>
                        {ms == null ? "Straight cut" : `Crossfade, ${(ms / 1000).toFixed(1)} seconds`}
                      </button>
                    );
                  })}
                  {(() => {
                    const prev = selClip ? prevOf(selClip) : null;
                    return (
                      <button role="menuitem" className="ws-menu-row" disabled={!prev}
                              title={prev ? "Render a new shot that moves from the one before into this one"
                                : "There is no shot before this one to bridge from"}
                              onClick={() => {
                                close();
                                if (prev && selClip) setBlockModal({ mode: "chain", clip: prev, nextClip: selClip });
                              }}>
                        Bridge from the shot before…
                      </button>
                    );
                  })()}
                </>
              )}
            </div>
          )}
        </Dropdown>
        <button type="button" className="qs-tlb"
                title="Make a voice, music, an effect or sound from the picture, and place it at the playhead"
                onClick={() => useEditUi.getState().openAddSound(usePlaybackStore.getState().nowMs())}>
          <AudioWaveform size={15} aria-hidden /> Add sound
        </button>
        <span className="qs-spacer" />
        <Dropdown width={280} align="right"
          trigger={({ open, toggle }) => (
            <button type="button" className={"qs-tlb ico" + (open ? " on" : "")} onClick={toggle}
                    aria-haspopup="menu" aria-expanded={open} aria-label="More timeline tools" title="More">
              <MoreHorizontal size={16} />
            </button>
          )}>
          {(close) => (
            <div role="menu" aria-label="More timeline tools">
              <div className="ws-menu-label">Pointer</div>
              {(["select", "blade", "ripple"] as const).map((t) => (
                <button key={t} role="menuitemradio" aria-checked={ws.tool === t}
                        className={"ws-menu-row" + (ws.tool === t ? " on" : "")}
                        onClick={() => { close(); ws.set("tool", t); }}>
                  {t === "select" ? <Move size={14} aria-hidden /> : t === "blade" ? <Scissors size={14} aria-hidden /> : <RefreshCw size={14} aria-hidden />}
                  <span>{t === "select" ? "Select and move" : t === "blade" ? "Blade: click a clip to split it" : "Ripple: trims close the gap"}</span>
                </button>
              ))}
              <div className="ws-menu-label">Sound</div>
              <button role="menuitemcheckbox" aria-checked={mixer} className={"ws-menu-row" + (mixer ? " on" : "")}
                      onClick={() => { close(); setUi("mixer", !mixerPicked); if (mixerPicked) store.getState().selectTrack(null); }}>
                <SlidersHorizontal size={14} aria-hidden /> <span>Show the mixer beside the lanes</span>
              </button>
              <button role="menuitem" className="ws-menu-row" disabled={!attachedBlockClips.length}
                      title={attachedBlockClips.length
                        ? "Move each shot's sound onto a sound lane, linked to its picture, where a fader, solo and the volume curve can reach it"
                        : "Every shot's sound is already on a sound lane"}
                      onClick={() => { close(); void detachAll(); }}>
                <AudioLines size={14} aria-hidden />
                <span>Move every shot's sound to its own lane{attachedBlockClips.length ? ` (${attachedBlockClips.length})` : ""}</span>
              </button>
              <div className="ws-menu-label">Lanes</div>
              <button role="menuitem" className="ws-menu-row"
                      onClick={() => { close(); void store.getState().addTrack("video"); }}>
                <Plus size={14} aria-hidden /> <span>Add a picture lane</span>
              </button>
              <button role="menuitem" className="ws-menu-row"
                      onClick={() => { close(); void store.getState().addTrack("audio"); }}>
                <Plus size={14} aria-hidden /> <span>Add a sound lane</span>
              </button>
              {onRender && <div className="ws-menu-label">This cut</div>}
              {onRender && (
                <button role="menuitem" className="ws-menu-row" onClick={() => { close(); onRender(); }}>
                  <Clapperboard size={14} aria-hidden /> <span>Export…</span>
                </button>
              )}
            </div>
          )}
        </Dropdown>
        <span className="qs-vsep" aria-hidden="true" />
        {/* ⌘Z has always been bound; the buttons say WHAT will be rewound. */}
        <button type="button" className="qs-tlb ico" disabled={!undoDepth} aria-label="Undo"
                title={undoDepth ? `Undo ${useTimelineStore.getState().undoLabel()} (${MOD}Z)` : "Nothing to undo"}
                onClick={() => useTimelineStore.getState().undo()}>
          <Undo2 size={16} />
        </button>
        <button type="button" className="qs-tlb ico" disabled={!redoDepth} aria-label="Redo"
                title={redoDepth ? `Redo ${useTimelineStore.getState().redoLabel()} (${MOD}⇧Z)` : "Nothing to redo"}
                onClick={() => useTimelineStore.getState().redo()}>
          <Redo2 size={16} />
        </button>
        <button type="button" className="qs-tlb ico" aria-label="Zoom out" title="Zoom out"
                onClick={() => zoomAt(1 / 1.4)}>
          <Minus size={16} />
        </button>
        <input type="range" className="qs-zoom" min={0} max={1} step={0.01} value={zoomLog}
               aria-label="Zoom" title={zoom < 1.05 ? "Whole cut" : `${zoom.toFixed(1)}×`}
               style={{ ["--p" as string]: `${zoomLog * 100}%` }}
               onChange={(e) => zoomAt(zoomMax ** +e.target.value / zoom)} />
        <button type="button" className="qs-tlb ico" aria-label="Zoom in" title="Zoom in"
                onClick={() => zoomAt(1.4)}>
          <Plus size={16} />
        </button>
      </div>
      )}

      {/* The note reports a refused drop or a failed detach. It floats over
          the lanes rather than sitting in the toolbar, where it was the item
          an overflowing row squeezed out — i.e. the message was reliably
          invisible on exactly the narrow windows that need it most. */}
      {dropNote && (
        <div className="ws-tlnote mono" title={dropNote} onClick={() => setDropNote(null)}>
          {dropNote}
        </div>
      )}

      <div className="ws-tracks ns-scroll" ref={scrollRef}>
        <div className="ws-tinner" style={{ width: `${zoom * 100}%` }} ref={lanesRef}>
          {/* the scene ribbon and the ruler, one sticky header */}
          <div className="qs-tlhead">
          {!phone && (
            <div className="qs-ribbon">
              <div className="ws-lanelabel qs-gut"><span className="qs-gutname plain">Scenes</span></div>
              <div className="qs-ribbontrack">
                {ribbon.map((r) => (
                  <span key={r.key} className="qs-scene" title={r.name}
                        style={{ left: `${pct(r.start)}%`, width: `${pct(r.end - r.start)}%` }}>
                    <span>{r.name}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
          {/* ruler */}
          <div className="ws-ruler">
            <div className="ws-lanelabel qs-gut" aria-hidden="true" />
            <div className="ws-rulertrack" onPointerDown={startScrub}
                 title="Drag to scrub · double-click to add a marker (M at the playhead)"
                 onDoubleClick={(e) => {
                   const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                   const at = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * total;
                   void store.getState().addMarker(at).then(emitTimelineNote);
                 }}>
              {ticks.map((t, i) => (
                <React.Fragment key={i}>
                  <span className={"ws-tick" + (t.major ? "" : " minor")} style={{ left: `${pct(t.at)}%` }} />
                  {t.label && <span className="ws-ticklabel" style={{ left: `${pct(t.at)}%` }}>{t.label}</span>}
                </React.Fragment>
              ))}
              <RulerMarkers pct={pct} fps={tlFps}
                            onEdit={(marker, anchor) => setMarkerEdit({ marker, anchor })} />
            </div>
          </div>
          </div>

          {/* video lanes */}
          {videoTracks.map((t, i) => {
            const isBase = i === videoTracks.length - 1;
            const laneClips = clips.filter((c) => c.track_id === t.id);
            // A video lane is never dimmed — only its SOUND leaves the mix.
            const silenced = t.muted || (anySolo && !t.solo);
            return (
              <div className={"ws-lane vid" + (dropLane === t.id ? " drop" : "")
                    + (silenced ? " silenced" : "") + (t.solo ? " soloed" : "")} key={t.id}
                   data-track-id={t.id} style={{ height: isBase ? 76 : 40 }}
                   {...laneDrop(t)}>
                <LaneLabel track={t} mixer={mixer} phone={phone} />
                <div className="ws-track" onPointerDown={onLaneDown}
                     style={{ ["--div" as string]: `${divisorPct}%` }}>
                  {laneClips.map(renderVideoClip)}
                  {ws.autoAlign && assemblyIndicator?.trackId === t.id && (
                    <div className="ws-assembly-indicator" style={{ left: `${pct(assemblyIndicator.insertMs)}%` }}>
                      <div className="ws-assembly-badge">INSERT #{assemblyIndicator.insertIndex + 1}</div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {/* audio lanes */}
          {audioTracks.map((t, i) => {
            const laneClips = clips.filter((c) => c.track_id === t.id);
            const dialogue = i === 0;
            const armed = autoLanes.has(t.id);
            // A lane out of the mix (muted, or not soloed while something is)
            // reads as one — the fader is not the only thing that silences it.
            const silenced = t.muted || (anySolo && !t.solo);
            return (
              <div className={"ws-lane aud" + (i === 0 ? " first-audio" : "") + (dropLane === t.id ? " drop" : "")
                    + (silenced ? " silenced" : "") + (t.solo ? " soloed" : "")} key={t.id}
                   data-track-id={t.id} style={{ height: mixer ? 28 : 38 }}
                   {...laneDrop(t)}>
                <LaneLabel track={t} audio mixer={mixer} phone={phone} />
                <div className="ws-track" onPointerDown={onLaneDown}
                     style={{ ["--div" as string]: `${divisorPct}%` }}>
                  {laneClips.map((c) => {
                    const a = assets.get(c.asset_id);
                    return (
                      <div key={c.id}
                           className={"ws-aclip" + (dialogue ? " dlg" : "")
                             + (selSet.has(c.id) ? " on" : "")
                             + (selSet.size > 1 && selectedClipId === c.id ? " pri" : "")
                             + (c.linked_clip_id ? " linked" : "")
                             + (c.disabled ? " off" : "")}
                           data-group={c.link_group_id ? "1" : undefined}
                           title={c.disabled ? "Off — stays on the cut and does not play (shift-E turns it on)" : undefined}
                           style={{ left: `${pct(c.t_start_ms)}%`, width: `${pct(c.duration_ms)}%` }}
                           onPointerDown={(e) => onClipDown(e, c)}
                           onContextMenu={(e) => {
                             e.preventDefault();
                             e.stopPropagation();
                             select(c.id);
                             setAudioMenu({ clip: c, x: e.clientX, y: e.clientY });
                           }}>
                        {/* The window of the file THIS clip plays, not the
                            head of the file (lib/waveform.ts). */}
                        <ClipWave peaks={a?.meta?.peaks} peaksMs={a?.meta?.peaks_ms}
                                  assetMs={a?.duration_ms} inMs={c.in_ms} durationMs={c.duration_ms}
                                  ops={c.ops} px={(trackPx * c.duration_ms) / total}
                                  color={dialogue ? "#7FD1A0" : "#9A9EA7"} opacity={dialogue ? 0.75 : 0.6} />
                        <span className="lbl">{c.label ?? a?.b2_key.split("/").pop()}</span>
                        {/* An effect chain is otherwise invisible unless the
                            clip happens to be selected. */}
                        {(() => {
                          const fx = activeFx(normalizeFx(c.audio_fx));
                          return fx.length ? (
                            <span className="ws-afx" title={fx.map(describeFx).join(" → ")}>
                              {fx.map(describeFx).join(" · ")}
                            </span>
                          ) : null;
                        })()}
                        {!!c.linked_clip_id && (
                          <span className="ws-alink" title="Linked to its video clip — they move and trim together">
                            <Link2 size={9} />
                          </span>
                        )}
                        {fadeHandles(c)}
                        {trimHandles(c)}
                      </div>
                    );
                  })}
                  <AutomationLane track={t} total={total} armed={armed} />
                  {ws.autoAlign && assemblyIndicator?.trackId === t.id && (
                    <div className="ws-assembly-indicator" style={{ left: `${pct(assemblyIndicator.insertMs)}%` }}>
                      <div className="ws-assembly-badge">INSERT #{assemblyIndicator.insertIndex + 1}</div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {phone && (
            <div className="qs-addsoundrow">
              <button type="button" className="qs-dashbtn"
                      onClick={() => useEditUi.getState().openAddSound(usePlaybackStore.getState().nowMs())}>
                <Plus size={14} aria-hidden /> Add sound
              </button>
            </div>
          )}

          {/* playhead + beat grid */}
          <div className="ws-playhead-wrap" ref={headWrapRef}>
            {beatsMs.filter((_, i) => i % 8 === 0).map((b) => (
              <span key={b} className="ws-beatline" style={{ left: `${pct(b)}%`, opacity: 0.25 }} />
            ))}
            <MarkerLines pct={pct} />
            <div className={"ws-playhead qs-head" + (scrubbing ? " grabbing" : "")} ref={headRef} style={{ left: 0 }}>
              <i />
              <b title="Drag to scrub" onPointerDown={startScrub} />
            </div>
          </div>

          {/* The rubber band. Last child of `.ws-tinner` and positioned in its
              coordinates, so it scrolls with the lanes; the sticky lane labels
              carry z-index 5 and the ruler 8, so both stay on top of it rather
              than being painted over. */}
          {marquee && (
            <div className="ws-marquee" style={{
              left: marquee.x0, top: marquee.y0,
              width: marquee.x1 - marquee.x0, height: marquee.y1 - marquee.y0,
            }}>
              {!!marquee.n && (
                <b className="mono">{marquee.n} clip{marquee.n === 1 ? "" : "s"}</b>
              )}
            </div>
          )}
        </div>
      </div>

      {contextMenu && (() => {
        const c = contextMenu.clip;
        const a = assets.get(c.asset_id);
        const url = assetUrl(a);
        const b = c.block_id ? editData?.shots?.blocks.find((x) => x.id === c.block_id) ?? null : null;
        const sid = b?.scene_ids?.[0] ?? null;
        const sc = sid ? editData?.plan?.sceneById.get(sid) ?? null : null;
        const shotN = b && editData?.shots
          ? editData.shots.blocks.filter((x) => (x.scene_ids?.[0] ?? null) === sid && x.idx <= b.idx).length : 0;
        const heading = b ? (sc ? `${sceneTitle(sc)}, shot ${shotN}` : blockLabel(blockKind(b), b.idx)) : (c.label ?? "Clip");
        const at = usePlaybackStore.getState().nowMs();
        const inside = at > c.t_start_ms + 40 && at < c.t_start_ms + c.duration_ms - 40;
        return (
        <BlockContextMenu
          clip={contextMenu.clip}
          x={contextMenu.x}
          y={contextMenu.y}
          hasNextClip={contextMenu.hasNext}
          heading={heading}
          thumbUrl={url ? (isMovingImage(a) ? earlyFrameUrl(url) : url) : null}
          thumbIsVideo={isMovingImage(a)}
          onSplit={inside ? () => void useTimelineStore.getState().splitAt(c.id, usePlaybackStore.getState().nowMs()) : null}
          onRemove={() => {
            const st = useTimelineStore.getState();
            const ids = st.selectedClipIds.includes(c.id) && st.selectedClipIds.length > 1 ? st.selectedClipIds : [c.id];
            void st.removeClips(ids, false);
          }}
          onClose={() => setContextMenu(null)}
          onAssemble={() => {
            if (contextMenu.clip.block_id) {
              ws.openModal({ kind: "takes", blockId: contextMenu.clip.block_id });
            }
          }}
          onRetake={() => {
            if (contextMenu.clip.block_id) {
              ws.openModal({ kind: "prompt", blockId: contextMenu.clip.block_id });
            }
          }}
          onCompareTakes={() => {
            if (contextMenu.clip.block_id) {
              ws.openModal({ kind: "takes", blockId: contextMenu.clip.block_id });
            }
          }}
          onPickTakeFromLibrary={() => {
            if (contextMenu.clip.block_id) {
              ws.openModal({ kind: "pickTake", blockId: contextMenu.clip.block_id, clipId: contextMenu.clip.id });
            }
          }}
          onChangeAudio={() => {
            if (contextMenu.clip.block_id) {
              ws.openModal({ kind: "blockAudio", blockId: contextMenu.clip.block_id,
                             clipId: contextMenu.clip.id });
            }
          }}
          onSaveLastFrame={async () => {
            try {
              const a = assets.get(contextMenu.clip.asset_id);
              const saved = await extractAndSaveClipFrame(contextMenu.clip, a, "last");
              setDropNote(`Last frame saved to library (${saved.b2_key.split("/").pop()})`);
            } catch (err) {
              console.error("Save last frame failed", err);
              setDropNote("Failed to extract & save last frame");
            }
          }}
          saveAsNewBlockBlocker={
            blockFromClipBlocker(contextMenu.clip, assets.get(contextMenu.clip.asset_id))}
          onSaveAsNewBlock={() => saveAsNewBlock(contextMenu.clip)}
          onDuplicate={() => clipDuplicate(contextMenu.clip)}
          onCopy={() => clipCopy(contextMenu.clip)}
          onPaste={() => clipPaste(contextMenu.clip)}
          pasteBlocker={pasteBlockerFor(contextMenu.clip)}
          onAddBlockAfter={() => setBlockModal({ mode: "add_after", clip: contextMenu.clip })}
          onExtendBlock={() => setBlockModal({ mode: "extend", clip: contextMenu.clip })}
          onChainWithNext={() =>
            setBlockModal({ mode: "chain", clip: contextMenu.clip, nextClip: contextMenu.nextClip })
          }
          onDetachAudio={() => {
            useTimelineStore.getState().detachAudio(contextMenu.clip.id).then(
              (made) => setDropNote(made
                ? `Audio moved to ${useTimelineStore.getState().tracks
                    .find((t) => t.id === made.track_id)?.name ?? "an audio lane"} — `
                  + "linked to the picture until you unlink it."
                : "Couldn't detach that clip's audio."),
              (err) => {
                console.error("detach audio failed", err);
                setDropNote(`Couldn't detach that clip's audio: ${(err as Error)?.message ?? err}`);
              });
          }}
          onReattachAudio={() => void useTimelineStore.getState().reattachAudio(contextMenu.clip.id)}
          onUnlinkAudio={() => useTimelineStore.getState().unlinkAudio(contextMenu.clip.id)}
        />
        );
      })()}

      {audioMenu && (() => {
        // The block is made from the PICTURE, and a detached pair mirrors its
        // geometry — so the window on screen here is the same window as on the
        // video half, and the action is the same action from either menu.
        const pic = audioMenu.clip.linked_clip_id
          ? clips.find((c) => c.id === audioMenu.clip.linked_clip_id) ?? null : null;
        return (
          <AudioClipMenu clip={audioMenu.clip} x={audioMenu.x} y={audioMenu.y}
                         onClose={() => setAudioMenu(null)}
                         onSaveAsNewBlock={() => pic && saveAsNewBlock(pic)}
                         saveAsNewBlockBlocker={pic
                           ? blockFromClipBlocker(pic, assets.get(pic.asset_id))
                           : "This sound is not linked to a picture, so there is no shot to "
                             + "save. A block is made from its video — detach a block's audio "
                             + "and the two halves stay linked."}
                         onDuplicate={() => clipDuplicate(audioMenu.clip)}
                         onCopy={() => clipCopy(audioMenu.clip)}
                         onPaste={() => clipPaste(audioMenu.clip)}
                         pasteBlocker={pasteBlockerFor(audioMenu.clip)} />
        );
      })()}

      {trimCard}

      {blockModal && (
        <BlockActionModal
          mode={blockModal.mode}
          clip={blockModal.clip}
          nextClip={blockModal.nextClip}
          onClose={() => setBlockModal(null)}
        />
      )}

      {markerEdit && (
        <MarkerEditor key={markerEdit.marker.id} marker={markerEdit.marker} anchor={markerEdit.anchor}
                      fps={tlFps} onClose={() => setMarkerEdit(null)} />
      )}

      {saveBlock && (
        <SaveAsBlockModal
          windowMs={saveBlock.duration_ms ?? 0}
          // The clip's own label is the anchor's name as the user sees it on
          // the lane. Null for a blockless clip — that one has nothing to
          // insert after, so the dialog offers no choice.
          sourceLabel={saveBlock.block_id ? (saveBlock.label ?? "this block") : null}
          onSave={(placement) => doSaveAsNewBlock(saveBlock, placement)}
          onClose={() => setSaveBlock(null)}
        />
      )}
    </div>
  );
}
