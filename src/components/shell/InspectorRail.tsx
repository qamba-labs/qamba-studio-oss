// The right rail. In Edit mode it is three tabs for a selected shot —
// Shot (what the plan says happens, who is in it, what the reviewer made of
// the take), Adjust (speed, crop, flip, direction, fades, position, trim,
// volume and the finishing passes) and Advanced (what it renders on, the
// references and prompt it was sent, the block's numbers, its job history) —
// and Mix / Effects rack for a selected sound lane. A box at the foot hands a
// sentence to the director. Everything below was the old Inspector / Takes /
// History rail's, regrouped; the takes themselves live in the takes bar under
// the stage.
//
// (Old notes:) The Inspector tab leads with an effects toolbar — Cut, Trim,
// Transform, Crop, Retime, Slice — that writes real ClipOps the worker
// renders (mirror src/lib/db/types.ts ClipOp). Below it, Block info is a
// collapsed one-liner (expand for the full readout: mode, frames, trim,
// audio lock, refs), then the regenerate actions, the post chain, and clip
// settings. Every number is read from the row the worker wrote — nothing here
// is decorative.
//
// The post chain is stored INTENT, not a button. Its toggles used to enqueue a
// GPU job the instant you flipped one — see lib/postChain.ts for why that was
// wrong and what replaced it. Here it is a two-option picker (inherit the
// project's chain, or override it for this clip) whose writes land on
// `clips.post` and are cashed in by tl_render.
import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle, AlignLeft, ArrowUp, AudioLines, Blend, Check, ChevronDown, ChevronRight, Clock, Crop, Dices,
  ExternalLink, Eye, Film, FlipHorizontal2, Frame, Gauge, Headphones, Images, Layers, Lock, Maximize,
  MoveHorizontal, Plus, Rewind, RotateCw, Ruler, Scissors, Slice, SlidersHorizontal, Snowflake, Sparkles,
  Trash2, Unlock, Users, Video, Volume2, VolumeX, Workflow, X,
} from "lucide-react";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { usePlaybackStore } from "../../stores/usePlaybackStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { supabase } from "../../lib/supabase";
import { displayBlockStatus } from "../../lib/staleBlocks";
import { sourceBox } from "../../lib/clipCrop";
import { fadeOf, withFade, type Fade } from "../../lib/layerLook";
import {
  clipRate, freezeSourceMs, maxClipMs, retimeGeometry, MIN_CLIP_MS, SPLIT_EDGE_MS,
} from "../../lib/clipFrames";
import { assetUrl } from "../../lib/db/assets";
import { updateTrack } from "../../lib/db/timeline";
import PatchRangeModal from "../timeline/PatchRangeModal";
import AudioFxPanel from "../timeline/AudioFxPanel";
import Dropdown from "../ui/Dropdown";
import PostChainToggles from "../ui/PostChainToggles";
import { describeChain, resolvePost, type PostChain } from "../../lib/postChain";
import { resolveDefaults, type ProjectSettings } from "../../lib/projectSettings";
import { activeFx, defaultFx, describeFx, FX_CATALOG, normalizeFx } from "../../lib/audioFx";
import { AUTO_MAX_DB, AUTO_MIN_DB } from "../../lib/mix";
import { jobLabel } from "../../lib/jobMeta";
import { isDesktop } from "../../lib/desktop";
import { openComfy } from "../../lib/comfyLocal";
import { ST, loadCast } from "./ContextPanel";
import { useEditUi } from "../timeline/editUiStore";
import { beatTitle, cameraChips, sceneTitle, useEditDataCtx, type EditBeat } from "../timeline/editShots";
import type {
  Asset, BlockTake, Clip, ClipOp, GenerationBlock, Job, RefSlot, Track,
} from "../../lib/db/types";
import { asArray } from "../../lib/jsonb";
import { blockKind, blockLabel } from "../../lib/blockKind";

const fmtClock = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="ws-inforow">
      <span className="k">{k}</span>
      <span className="v">{children}</span>
    </div>
  );
}

/* ── effects toolbar ─────────────────────────────────────────────────────── */
type EffectTool = "cut" | "trim" | "transform" | "crop" | "retime" | "slice" | "fade";

const TOOLS: { id: EffectTool; icon: React.ReactNode; label: string; title: string }[] = [
  { id: "cut", icon: <Scissors size={15} />, label: "Cut", title: "Split the clip at the playhead" },
  { id: "trim", icon: <Ruler size={15} />, label: "Trim", title: "Adjust the in/out source range" },
  { id: "transform", icon: <Frame size={15} />, label: "Transform", title: "Scale, rotate and flip" },
  { id: "crop", icon: <Crop size={15} />, label: "Crop", title: "Re-frame the shot" },
  { id: "retime", icon: <Gauge size={15} />, label: "Retime", title: "Speed, reverse and freeze" },
  { id: "slice", icon: <Slice size={15} />, label: "Slice", title: "Split the clip into equal segments" },
  { id: "fade", icon: <Blend size={15} />, label: "Fade", title: "Fade the clip in and out" },
];

/** What an AUDIO clip is offered. The three that are missing are not hidden
 *  for tidiness: transform and crop are picture-only, and `retime` writes a
 *  speed op that the audio mixing path in worker/handlers/render.py does not
 *  read — a control that cannot reach the render is worse than no control. */
const AUDIO_TOOLS = new Set<EffectTool>(["cut", "trim", "slice", "fade"]);

type TransformOp = Extract<ClipOp, { op: "transform" }>;
type CropOp = Extract<ClipOp, { op: "crop" }>;
type SpeedOp = Extract<ClipOp, { op: "speed" }>;
type FlipOp = Extract<ClipOp, { op: "flip" }>;

const isTf = (o: ClipOp): o is TransformOp => o.op === "transform";
const isCrop = (o: ClipOp): o is CropOp => o.op === "crop";
const isFlip = (o: ClipOp): o is FlipOp => o.op === "flip";

const fitAspect = (sw: number, sh: number, aspect: number) => {
  let w = sw, h = sh;
  if (sw / sh > aspect) w = Math.round(sh * aspect);
  else h = Math.round(sw / aspect);
  return { x: Math.round((sw - w) / 2), y: Math.round((sh - h) / 2), w, h };
};

const CROP_PRESETS: { label: string; rect: (w: number, h: number) => { x: number; y: number; w: number; h: number } | null }[] = [
  { label: "None", rect: () => null },
  { label: "16:9", rect: (w, h) => fitAspect(w, h, 16 / 9) },
  { label: "4:3", rect: (w, h) => fitAspect(w, h, 4 / 3) },
  { label: "1:1", rect: (w, h) => fitAspect(w, h, 1) },
  { label: "9:16", rect: (w, h) => fitAspect(w, h, 9 / 16) },
  { label: "80%", rect: (w, h) => ({ x: Math.round(w * 0.1), y: Math.round(h * 0.1), w: Math.round(w * 0.8), h: Math.round(h * 0.8) }) },
];

const RETIME_PRESETS = [0.25, 0.5, 1, 1.5, 2, 4] as const;

/** Small numeric field committed on blur / Enter. */
function NumField({ label, value, step, min, max, suffix, onCommit }: {
  label: string; value: number; step: number; min: number; max: number;
  suffix?: string; onCommit: (v: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => {
    setDraft(null);
  }, [value]);
  return (
    <label className="ws-fxnum">
      <span>{label}</span>
      <input
        type="number" step={step} min={min} max={max}
        value={draft ?? Number(value.toFixed(2))}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== null) { onCommit(parseFloat(draft) || 0); setDraft(null); }
        }}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {suffix && <span className="u">{suffix}</span>}
    </label>
  );
}

/** A live playhead readout, isolated so the 10Hz tick re-renders only this
 *  leaf. Subscribing at the rail level — even 100ms-quantised — re-rendered
 *  the whole ~900-line rail (toolbar, takes <video> thumbs, the FX rack) ten
 *  times a second for the length of every playback, for the benefit of a
 *  couple of mono spans that are usually not even on screen. The 100ms
 *  quantisation keeps the leaf's own set bailing out between steps; ACTIONS
 *  still read the exact clock at click time (nowMs()), never this. */
function PlayheadReadout({ render }: { render: (playheadMs: number) => React.ReactNode }) {
  const [ms, setMs] = useState(() => Math.round(usePlaybackStore.getState().nowMs()));
  useEffect(() => usePlaybackStore.getState().onTick((t) => {
    const q = Math.round(t / 100) * 100;
    setMs((p) => (p === q ? p : q));
  }), []);
  return <>{render(ms)}</>;
}

/* ── edit mode helpers ───────────────────────────────────────────────────── */

/** A labelled slider row: icon + name, the track, the value. */
function SliderRow({ icon, label, value, min, max, step, shown, onInput, onCommit, disabled, title }: {
  icon: React.ReactNode; label: string; value: number; min: number; max: number; step: number;
  shown: string; onInput: (v: number) => void; onCommit?: () => void; disabled?: boolean; title?: string;
}) {
  const pct = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
  return (
    <label className="qs-srow" title={title}>
      <span className="k">{icon}{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} disabled={disabled}
             style={{ ["--p" as string]: `${pct}%` }}
             onChange={(e) => onInput(+e.target.value)}
             onPointerUp={onCommit} onKeyUp={onCommit} onBlur={onCommit} />
      <span className="v num">{shown}</span>
    </label>
  );
}

function Seg<T extends string | number>({ value, options, onPick }: {
  value: T | null; options: { v: T; label: string; title?: string }[]; onPick: (v: T) => void;
}) {
  return (
    <span className="qs-chips">
      {options.map((o) => (
        <button key={String(o.v)} type="button" className={value === o.v ? "on" : ""}
                aria-pressed={value === o.v} title={o.title} onClick={() => onPick(o.v)}>
          {o.label}
        </button>
      ))}
    </span>
  );
}

function Switch({ on, onChange, label, disabled }: {
  on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean;
}) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
            className={"qs-switch" + (on ? " on" : "")} onClick={() => onChange(!on)}>
      <i />
    </button>
  );
}

/** "Tell the director what to change" — prefills the director drawer's
 *  composer and opens it. The director already knows which shot is selected
 *  (lib/directorContext), so the sentence goes as typed. */
export function DirectorBox({ placeholder }: { placeholder: string }) {
  const [text, setText] = useState("");
  const send = () => {
    const t = text.trim();
    if (!t) return;
    const ws = useWorkspaceStore.getState();
    ws.askDirector(t);
    // askDirector lifts the dock over a modal scrim; there is no modal here,
    // and a lift left set would outlive this handoff.
    ws.set("dockLifted", false);
    setText("");
  };
  return (
    <div className="qs-dirbox">
      <div className="box">
        <input value={text} placeholder={placeholder} aria-label={placeholder}
               onChange={(e) => setText(e.target.value)}
               onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); send(); } }} />
        <button type="button" aria-label="Send to the director" title="Opens the director with this message"
                disabled={!text.trim()} onClick={send}>
          <ArrowUp size={16} />
        </button>
      </div>
    </div>
  );
}

const MODE_WORD: Record<string, string> = {
  r2v: "Reference to video", i2v: "Picture to video", t2v: "Text to video", flf: "First and last frame",
};

const LANE_WORD: Record<string, string> = {
  A1: "Music", A2: "Effects", A3: "Voices", V1: "Picture", V2: "Overlay", V3: "Titles",
};
export function laneName(t: Pick<Track, "name" | "kind">): string {
  const n = t.name ?? "";
  return LANE_WORD[n] ?? (n || (t.kind === "audio" ? "Sound" : "Picture"));
}

/* ── the inspector ───────────────────────────────────────────────────────── */

export default function InspectorRail({ clip, track, projectId }: {
  clip: Clip | null;
  /** A LANE's mix and rack, when a lane is what is selected. Mutually exclusive
   *  with `clip` — the store keeps the two selections apart. */
  track?: Track | null;
  projectId?: string;
}) {
  if (!clip && track) {
    return (
      <aside className="qs-insp" aria-label="Selected lane">
        <LaneInspector track={track} />
      </aside>
    );
  }
  if (!clip) {
    return (
      <aside className="qs-insp" aria-label="Inspector">
        <div className="qs-insp-empty">
          <p>Nothing selected</p>
          <span>
            Click a shot on the timeline or in the storyboard to see what happens in it,
            adjust it, or retake it. Drag across empty lane to select several. Click a
            lane's name to mix it.
          </span>
        </div>
        <DirectorBox placeholder="Tell the director what to change" />
      </aside>
    );
  }
  return <ClipInspector clip={clip} projectId={projectId} />;
}

function ClipInspector({ clip, projectId }: { clip: Clip; projectId?: string }) {
  const ws = useWorkspaceStore();
  const tlStore = useTimelineStore();
  const edit = useEditDataCtx();
  const tab = useEditUi((s) => s.inspTab);
  const setUi = useEditUi((s) => s.set);
  /** The FLF patch's range picker is open. */
  const [patching, setPatching] = useState(false);
  const [rackOpen, setRackOpen] = useState(false);
  const [moreAdjust, setMoreAdjust] = useState<"size" | "trim" | null>(null);
  const [retimeDraft, setRetimeDraft] = useState<number | null>(null);
  const [comfyNote, setComfyNote] = useState<string | null>(null);
  useEffect(() => { setRetimeDraft(null); setRackOpen(false); }, [clip.id]);

  const { data, reload } = useLiveQuery(
    async () => {
      if (!clip.block_id) return null;
      const [{ data: block }, { data: takes }] = await Promise.all([
        supabase.from("generation_blocks").select("*").eq("id", clip.block_id).single(),
        supabase.from("block_takes").select("*").eq("block_id", clip.block_id).order("created_at"),
      ]);
      if (!block) return null;
      const b = block as GenerationBlock;
      const refIds = asArray<RefSlot>(b.ref_plan).map((r) => r.asset_id).filter((id) => id && id !== "prev_last_frame");
      const [{ data: jobs }, { data: refAssets }] = await Promise.all([
        supabase.from("jobs").select("*")
          .or(`payload->>block_id.eq.${b.id},payload->>clip_id.eq.${clip.id},payload->>asset_id.eq.${clip.asset_id}`)
          .order("created_at", { ascending: false }).limit(30),
        refIds.length ? supabase.from("assets").select("*").in("id", refIds) : Promise.resolve({ data: [] }),
      ]);
      return {
        block: b,
        takes: (takes ?? []) as BlockTake[],
        jobs: (jobs ?? []) as Job[],
        refAssets: new Map(((refAssets ?? []) as Asset[]).map((a) => [a.id, a])),
      };
    },
    ["generation_blocks", "block_takes", "jobs"], [clip.block_id, clip.id]
  );

  // Separate from the block query above, which returns null for a clip with no
  // block: the post chain applies to every clip on the timeline.
  const { data: projectPost } = useLiveQuery(
    async () => {
      if (!projectId) return {} as PostChain;
      const { data: row } = await supabase.from("projects").select("settings").eq("id", projectId).single();
      return resolveDefaults((row?.settings ?? null) as ProjectSettings | null).post;
    },
    ["projects"], [projectId]
  );
  // The cast, for "In this shot" — only while the Shot tab is showing.
  const { data: cast } = useLiveQuery(
    () => (projectId ? loadCast(projectId) : Promise.resolve(null)),
    ["bible_entries", "bible_assets"], [projectId], 400, 0,
    { enabled: tab === "shot" && !!clip.block_id, minIntervalMs: 2000 });

  const ops = useMemo(() => clip.ops ?? [], [clip.ops]);
  const block = data?.block;
  const asset = tlStore.assets.get(clip.asset_id);
  const isAudio = tlStore.tracks.find((t) => t.id === clip.track_id)?.kind === "audio";
  const refs = asArray<RefSlot>(block?.ref_plan);
  const refImgs = refs.filter((r) => (r.purpose ?? "").includes("audio") === false && (r.purpose ?? "") !== "video");
  const refAud = block?.audio_mode === "locked" ? 1 : 0;
  const scene = block ? edit?.plan?.sceneById.get(block.scene_ids?.[0] ?? "") ?? null : null;
  const beats = (block?.beat_ids ?? []).map((id) => edit?.plan?.beatById.get(id)).filter(Boolean) as EditBeat[];
  const blockName = block ? blockLabel(blockKind(block), block.idx) : null;
  const where = block ? `${sceneTitle(scene)}, ${blockName!.toLowerCase()}` : isAudio ? "Sound clip" : "Clip";
  const title = beatTitle(beats[0]) ?? clip.label ?? blockName ?? asset?.b2_key.split("/").pop() ?? "Clip";
  const playingTakeId = clip.take_id ?? block?.active_take_id ?? null;
  const takeNo = data ? data.takes.findIndex((t) => t.id === playingTakeId) + 1 : 0;

  /* ── effect helpers: each writes a real ClipOp (or edits clip geometry) ── */
  const applyOp = (kind: ClipOp["op"], op: ClipOp | null, opts: { drag?: boolean } = {}) => {
    const rest = (clip.ops ?? []).filter((o) => o.op !== kind);
    tlStore.patchClip(clip.id, { ops: op ? [...rest, op] : rest },
                      opts.drag ? { coalesceKey: `op:${kind}:${clip.id}` } : {});
  };
  const tf = ops.find(isTf);
  const tfWith = (patch: Partial<TransformOp>): TransformOp =>
    ({ ...(tf ?? { op: "transform" as const }), ...patch, op: "transform" });
  const fade = fadeOf(clip.ops);
  const setFade = (patch: Partial<Fade>) =>
    tlStore.patchClip(clip.id, { ops: withFade(clip.ops, patch) }, { coalesceKey: `op:fade:${clip.id}` });
  const fadeMax = Math.max(0, Math.min(clip.duration_ms, 10000));
  const tlFrame = { w: tlStore.timeline?.width || 1920, h: tlStore.timeline?.height || 1080 };
  const crop = ops.find(isCrop);
  const rate = clipRate(clip);
  const capMs = maxClipMs(clip, asset, rate);
  const reversed = ops.some((o) => o.op === "reverse");
  const frozen = ops.some((o) => o.op === "freeze");
  const relNow = () => {
    const at = usePlaybackStore.getState().nowMs() - clip.t_start_ms;
    return Math.max(0, Math.min(at, clip.duration_ms));
  };
  const { w: srcW, h: srcH } = sourceBox(asset);
  const cropActive = CROP_PRESETS.findIndex((p) => {
    if (!crop) return p.rect(srcW, srcH) === null;
    const r = p.rect(srcW, srcH);
    return !!r && Math.abs(r.x - crop.x) <= 2 && Math.abs(r.y - crop.y) <= 2
      && Math.abs(r.w - crop.w) <= 2 && Math.abs(r.h - crop.h) <= 2;
  });
  const cut = async () => {
    const at = usePlaybackStore.getState().nowMs();
    if (at <= clip.t_start_ms + SPLIT_EDGE_MS
        || at >= clip.t_start_ms + clip.duration_ms - SPLIT_EDGE_MS) return;
    await tlStore.splitAt(clip.id, at);
  };
  const sliceInto = async (n: number) => {
    const seg = clip.duration_ms / n;
    let left = clip.id;
    for (let k = 1; k < n; k++) {
      const at = clip.t_start_ms + seg * k;
      await useTimelineStore.getState().splitAt(left, at);
      const next = useTimelineStore.getState().clips.find(
        (c) => c.track_id === clip.track_id && c.id !== left && Math.abs(c.t_start_ms - at) < 2);
      if (!next) return;
      left = next.id;
    }
  };
  /* In/out are SOURCE ms and the lane is TIMELINE ms — every conversion
     carries the rate (see clipFrames). */
  const trimIn = (ms: number) => {
    const inMs = Math.max(0, Math.min(Math.round(ms),
                                      clip.in_ms + (clip.duration_ms - MIN_CLIP_MS) * rate));
    const shift = (inMs - clip.in_ms) / rate;
    tlStore.patchClip(clip.id, {
      in_ms: inMs,
      t_start_ms: Math.round(clip.t_start_ms + shift),
      duration_ms: Math.round(clip.duration_ms - shift),
    });
  };
  const trimOut = (ms: number) => {
    const srcMax = asset?.duration_ms ?? Infinity;
    const outMs = Math.min(srcMax, Math.max(ms, clip.in_ms + MIN_CLIP_MS * rate));
    tlStore.patchClip(clip.id, {
      out_ms: Math.round(outMs),
      duration_ms: Math.round((outMs - clip.in_ms) / rate),
    });
  };
  /** Speed — `retimeGeometry` contracts the clip to what the media can fill
   *  and never grows it. `linked: false`: a detached audio half reads no
   *  speed op in the render, so its length really is unchanged. */
  const retime = (r: number) => {
    const rest = ops.filter((o) => o.op !== "speed");
    tlStore.patchClip(clip.id, {
      ops: r === 1 ? rest : [...rest, { op: "speed", rate: r }],
      ...retimeGeometry(clip, r, asset),
    }, { linked: false });
  };
  const toggleReverse = (want: boolean) => {
    if (want === reversed) return;
    const rest = ops.filter((o) => o.op !== "reverse");
    tlStore.patchClip(clip.id, { ops: want ? [...rest, { op: "reverse" }] : rest });
  };
  const freeze = () => applyOp("freeze", { op: "freeze", at_ms: freezeSourceMs(clip, relNow()), dur_ms: 1000 });
  const toggleFlip = (dir: "h" | "v") => {
    const has = ops.some((o) => isFlip(o) && o.dir === dir);
    const rest = ops.filter((o) => !(isFlip(o) && o.dir === dir));
    tlStore.patchClip(clip.id, { ops: has ? rest : [...rest, { op: "flip", dir }] });
  };
  /** Speed on a log scale: 0.25x..4x, 1x in the middle of the track. */
  const toLog = (r: number) => Math.log2(r);
  const fromLog = (v: number) => Math.round(2 ** v * 100) / 100;
  const shownRate = retimeDraft ?? rate;

  const { mode: postMode, chain: postChain } = resolvePost(clip.post, projectPost ?? {});
  const inherit = postMode === "inherit";
  const clipFx = activeFx(normalizeFx(clip.audio_fx));

  /* ── in this shot ── */
  const inShot = useMemo(() => {
    if (!cast) return [] as { id: string; name: string; face: Asset | null }[];
    const names = new Set<string>();
    for (const b of beats) for (const n of asArray<string>((b.meta as { cast?: unknown })?.cast)) names.add(n.toLowerCase());
    const ids = new Set<string>(scene?.cast_ids ?? []);
    if (scene?.environment_id) ids.add(scene.environment_id);
    const faceOf = (entryId: string, kind: string) => {
      const links = cast.links.filter((l) => l.entry_id === entryId);
      const pick = links.find((l) => l.role === (kind === "character" ? "face" : "master")) ?? links[0];
      return pick ? cast.assetById.get(pick.asset_id) ?? null : null;
    };
    return cast.entries
      .filter((e) => (names.size ? names.has(e.name.toLowerCase()) : ids.has(e.id))
        || (e.kind === "environment" && e.id === scene?.environment_id))
      .slice(0, 8)
      .map((e) => ({ id: e.id, name: e.name, face: faceOf(e.id, e.kind) }));
  }, [cast, beats, scene]);

  const multi = tlStore.selectedClipIds.length > 1;

  return (
    <aside className="qs-insp" aria-label="Selected shot">
      <div className="qs-tabs3" role="tablist" aria-label="Inspector">
        {(["shot", "adjust", "advanced"] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""}
                  onClick={() => setUi("inspTab", t)}>
            {t === "shot" ? (isAudio ? "Clip" : "Shot") : t === "adjust" ? "Adjust" : "Advanced"}
          </button>
        ))}
      </div>
      {multi && (
        <div className="qs-selbanner" role="status">
          <b>{tlStore.selectedClipIds.length} clips selected.</b> This panel edits “{clip.label ?? title}”.
          Move, nudge and delete take all of them.
        </div>
      )}

      <div className="qs-insp-body ns-scroll">
        {/* ══════════════════════════════════════════════════════ SHOT ══ */}
        {tab === "shot" && (
          <>
            <div className="qs-ihead">
              <span className="where">{where}</span>
              <h2>{title}</h2>
            </div>
            {!block && (
              <p className="qs-ip">
                {isAudio
                  ? "A sound clip. Its volume, fades and effects are under Adjust; click the lane's name to mix the whole lane."
                  : "Media you placed rather than a planned shot, so there is no plan to show. Right-click it on the timeline and choose Save as its own shot to give it takes."}
              </p>
            )}
            {!!beats.length && (
              <div className="qs-isec">
                <span className="h"><AlignLeft size={14} aria-hidden /> What happens</span>
                {beats.slice(0, 4).map((b) => (
                  <p key={b.id} className="qs-ip">{b.action}</p>
                ))}
                {beats.length > 4 && <span className="qs-imore">and {beats.length - 4} more shots in this block</span>}
                {beats.flatMap((b) => b.dialogue ?? []).slice(0, 4).map((d, i) => (
                  <p key={i} className="qs-line"><span>{d.speaker ?? ""}</span> <q>{d.line}</q></p>
                ))}
              </div>
            )}
            {!!cameraChips(beats[0]?.camera).length && (
              <div className="qs-isec">
                <span className="h"><Video size={14} aria-hidden /> Camera</span>
                <span className="qs-tags">
                  {cameraChips(beats[0]?.camera).map((c) => <span key={c}>{c}</span>)}
                </span>
              </div>
            )}
            {!!inShot.length && (
              <div className="qs-isec">
                <span className="h"><Users size={14} aria-hidden /> In this shot</span>
                <span className="qs-tags">
                  {inShot.map((e) => (
                    <button key={e.id} type="button" className="face" title={`${e.name} — open in the bible`}
                            onClick={() => ws.openModal({ kind: "entry", entryId: e.id })}>
                      {e.face ? <img src={assetUrl(e.face) ?? undefined} alt="" /> : <i />}
                      {e.name}
                    </button>
                  ))}
                </span>
              </div>
            )}
          </>
        )}

        {/* ════════════════════════════════════════════════════ ADJUST ══ */}
        {tab === "adjust" && (
          <>
            {!isAudio && (
              <div className="qs-isec">
                <span className="h">Picture</span>
                <SliderRow icon={<Gauge size={14} aria-hidden />} label="Speed"
                           value={toLog(shownRate)} min={-2} max={2} step={0.05}
                           shown={`${shownRate.toFixed(shownRate < 1 ? 2 : 1)}x`}
                           title={Number.isFinite(capMs) && clip.duration_ms >= capMs - 1
                             ? "At the end of the media — a faster speed shortens the clip"
                             : "Drag for speed. A slower clip uses less of its media; it never grows past it."}
                           onInput={(v) => setRetimeDraft(fromLog(v))}
                           onCommit={() => {
                             if (retimeDraft != null && retimeDraft !== rate) retime(retimeDraft);
                             setRetimeDraft(null);
                           }} />
                <div className="qs-krow">
                  <span className="k"><Crop size={14} aria-hidden />Crop</span>
                  <Seg value={cropActive} onPick={(i) => {
                    const r = CROP_PRESETS[i].rect(srcW, srcH);
                    applyOp("crop", r ? { op: "crop", ...r } : null);
                  }} options={CROP_PRESETS.map((p, i) => ({
                    v: i, label: CROP_WORD[p.label] ?? p.label,
                    title: p.label === "None" ? "The whole frame" : `Crop to ${p.label}`,
                  }))} />
                </div>
                <div className="qs-krow">
                  <span className="k"><FlipHorizontal2 size={14} aria-hidden />Flip</span>
                  <span className="qs-chips">
                    <button type="button" className={ops.some((o) => isFlip(o) && o.dir === "h") ? "on" : ""}
                            aria-pressed={ops.some((o) => isFlip(o) && o.dir === "h")}
                            onClick={() => toggleFlip("h")}>Mirror</button>
                    <button type="button" className={ops.some((o) => isFlip(o) && o.dir === "v") ? "on" : ""}
                            aria-pressed={ops.some((o) => isFlip(o) && o.dir === "v")}
                            onClick={() => toggleFlip("v")}>Upside down</button>
                  </span>
                </div>
                <div className="qs-krow">
                  <span className="k"><Rewind size={14} aria-hidden />Play</span>
                  <Seg value={reversed ? "back" : "fwd"} onPick={(v) => toggleReverse(v === "back")}
                       options={[{ v: "fwd", label: "Forwards" },
                                 { v: "back", label: "Backwards",
                                   title: "The viewer scrubs a backwards clip silently; the render plays it smoothly" }]} />
                </div>
              </div>
            )}
            <div className="qs-isec">
              {isAudio && <span className="h">Sound</span>}
              <SliderRow icon={<Blend size={14} aria-hidden />} label="Fade in"
                         value={Math.min(fade.in_ms, fadeMax)} min={0} max={fadeMax || 1} step={50}
                         shown={`${(fade.in_ms / 1000).toFixed(1)}s`}
                         onInput={(v) => setFade({ in_ms: Math.min(v, Math.max(0, clip.duration_ms - fade.out_ms)) })} />
              <SliderRow icon={<Blend size={14} aria-hidden style={{ transform: "scaleX(-1)" }} />} label="Fade out"
                         value={Math.min(fade.out_ms, fadeMax)} min={0} max={fadeMax || 1} step={50}
                         shown={`${(fade.out_ms / 1000).toFixed(1)}s`}
                         onInput={(v) => setFade({ out_ms: Math.min(v, Math.max(0, clip.duration_ms - fade.in_ms)) })} />
              {!isAudio && (fade.in_ms > 0 || fade.out_ms > 0) && (
                <div className="qs-krow">
                  <span className="k">Fades to</span>
                  <Seg value={fade.kind} onPick={(k) => setFade({ kind: k })}
                       options={[{ v: "black", label: "Black", title: "Fade the picture to black on any lane" },
                                 { v: "alpha", label: "Lane below", title: "Reveal the lane below — black on the lowest lane" }]} />
                </div>
              )}
            </div>

            <div className="qs-isec">
              <div className="qs-hrow">
                <span className="h">{isAudio ? "Level" : "Sound"}</span>
                {isAudio && (
                  <button type="button" className="qs-link" onClick={() => setRackOpen((o) => !o)}>
                    {rackOpen ? "Close the effects rack" : "Open the effects rack"}
                  </button>
                )}
              </div>
              <SliderRow icon={<Volume2 size={14} aria-hidden />} label="Volume"
                         value={clip.gain_db ?? 0} min={-24} max={12} step={0.5}
                         shown={`${(clip.gain_db ?? 0) > 0 ? "+" : ""}${(clip.gain_db ?? 0).toFixed(1)} dB`}
                         onInput={(v) => tlStore.patchClip(clip.id, { gain_db: v }, { coalesceKey: `gain:${clip.id}` })} />
              {isAudio ? (
                <div className="qs-krow">
                  <span className="k"><Layers size={14} aria-hidden />Effects</span>
                  <span className="qs-chips">
                    {clipFx.map((f) => (
                      <span key={f.id} className="qs-fxchip" title={describeFx(f)}>{fxLabel(f.id)}</span>
                    ))}
                    <button type="button" className="add" onClick={() => setRackOpen(true)}>
                      <Plus size={13} aria-hidden /> Add
                    </button>
                  </span>
                </div>
              ) : (
                <p className="qs-ip dim">
                  This shot's sound is part of the picture. Right-click it and choose
                  Move sound to its own lane to give it a fader and effects.
                </p>
              )}
              {isAudio && rackOpen && <AudioFxPanel target={{ kind: "clip", clip }} />}
            </div>

            {!isAudio && (
              <div className="qs-isec">
                <span className="h">Finishing for this shot</span>
                <div className="qs-swrow">
                  <span>Same as the rest of the episode
                    <small>{inherit ? describeChain(postChain) : "This shot has its own passes"}</small>
                  </span>
                  <Switch on={inherit} label="Same finishing as the rest of the episode"
                          onChange={(v) => tlStore.patchClip(clip.id, { post: v ? null : { ...postChain } })} />
                </div>
                {!inherit && (
                  <PostChainToggles chain={postChain} onChange={(next) => tlStore.patchClip(clip.id, { post: next })} />
                )}
                <p className="qs-ip dim">
                  {inherit
                    ? "Set for the whole episode in Project settings. Nothing runs now: passes apply when you export."
                    : "This shot only. Nothing runs now: passes apply when you export."}
                </p>
              </div>
            )}

            <div className="qs-isec">
              <span className="h">More</span>
              <div className="qs-btnrow">
                <button type="button" className="ws-ghost" onClick={() => void cut()}
                        title="Split this clip at the playhead (S)">
                  <Scissors size={14} aria-hidden /> Split here
                </button>
                {!isAudio && (
                  <button type="button" className={"ws-ghost" + (frozen ? " on" : "")} onClick={freeze}
                          title="Hold the frame at the playhead for a second">
                    <Snowflake size={14} aria-hidden /> Freeze 1s
                  </button>
                )}
                <Dropdown width={200} align="left" trigger={({ toggle }) => (
                  <button type="button" className="ws-ghost" onClick={toggle} title="Cut into equal parts">
                    <Slice size={14} aria-hidden /> Slice
                  </button>
                )}>
                  {(close) => (
                    <div role="menu" aria-label="Slice into">
                      {[2, 3, 4].map((n) => (
                        <button key={n} role="menuitem" className="ws-menu-row"
                                onClick={() => { close(); void sliceInto(n); }}>
                          {n} equal parts
                        </button>
                      ))}
                    </div>
                  )}
                </Dropdown>
              </div>
              {!isAudio && (
                <button type="button" className="qs-disc" aria-expanded={moreAdjust === "size"}
                        onClick={() => setMoreAdjust(moreAdjust === "size" ? null : "size")}>
                  {moreAdjust === "size" ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  Position and size
                </button>
              )}
              {!isAudio && moreAdjust === "size" && (
                <div className="qs-subsec">
                  <SliderRow icon={<Frame size={14} aria-hidden />} label="Scale" value={tf?.scale ?? 1}
                             min={0.25} max={2} step={0.05} shown={`${Math.round((tf?.scale ?? 1) * 100)}%`}
                             onInput={(v) => applyOp("transform", tfWith({ scale: v }), { drag: true })} />
                  <SliderRow icon={<RotateCw size={14} aria-hidden />} label="Rotate" value={tf?.rotate ?? 0}
                             min={-180} max={180} step={1} shown={`${Math.round(tf?.rotate ?? 0)}°`}
                             onInput={(v) => applyOp("transform", tfWith({ rotate: v }), { drag: true })} />
                  <SliderRow icon={<Eye size={14} aria-hidden />} label="Opacity" value={tf?.opacity ?? 1}
                             min={0} max={1} step={0.01} shown={`${Math.round((tf?.opacity ?? 1) * 100)}%`}
                             onInput={(v) => applyOp("transform", tfWith({ opacity: v }), { drag: true })} />
                  <div style={{ display: "flex", gap: 8 }}>
                    <NumField label="X" value={tf?.tx ?? 0} step={1} min={-(tlFrame.w)} max={tlFrame.w} suffix="px"
                              onCommit={(v) => applyOp("transform", tfWith({ tx: Math.round(v) }))} />
                    <NumField label="Y" value={tf?.ty ?? 0} step={1} min={-(tlFrame.h)} max={tlFrame.h} suffix="px"
                              onCommit={(v) => applyOp("transform", tfWith({ ty: Math.round(v) }))} />
                  </div>
                  {((tf?.scale && tf.scale !== 1) || tf?.rotate || tf?.tx || tf?.ty
                    || (tf?.opacity != null && tf.opacity < 1)) ? (
                    <button type="button" className="qs-link" onClick={() => applyOp("transform", null)}>
                      Reset position and size
                    </button>
                  ) : null}
                </div>
              )}
              <button type="button" className="qs-disc" aria-expanded={moreAdjust === "trim"}
                      onClick={() => setMoreAdjust(moreAdjust === "trim" ? null : "trim")}>
                {moreAdjust === "trim" ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                Trim by numbers
              </button>
              {moreAdjust === "trim" && (
                <div className="qs-subsec">
                  <div style={{ display: "flex", gap: 8 }}>
                    <NumField label="In" value={(clip.in_ms ?? 0) / 1000} step={0.1} min={0}
                              max={(clip.in_ms + (clip.duration_ms - MIN_CLIP_MS) * rate) / 1000} suffix="s"
                              onCommit={(v) => trimIn(v * 1000)} />
                    <NumField label="Out" value={(clip.in_ms + clip.duration_ms * rate) / 1000} step={0.1}
                              min={(clip.in_ms + MIN_CLIP_MS * rate) / 1000}
                              max={(asset?.duration_ms ?? clip.in_ms + clip.duration_ms * rate) / 1000} suffix="s"
                              onCommit={(v) => trimOut(v * 1000)} />
                  </div>
                  {reversed && (
                    <span className="qs-ip dim">
                      Backwards: Out is the frame this clip opens on, In the one it ends on.
                    </span>
                  )}
                  <div className="qs-btnrow">
                    <button type="button" className="ws-ghost" onClick={() => trimIn(clip.in_ms + relNow())}>
                      <Ruler size={14} aria-hidden /> Start at playhead
                    </button>
                    <button type="button" className="ws-ghost" onClick={() => trimOut(clip.in_ms + relNow())}>
                      <Ruler size={14} aria-hidden /> End at playhead
                    </button>
                  </div>
                  <span className="qs-ip dim mono">
                    Playhead <PlayheadReadout render={(ph) => {
                      const rr = ph - clip.t_start_ms;
                      return rr >= 0 && rr <= clip.duration_ms ? `${(rr / 1000).toFixed(1)}s into this clip` : "is outside this clip";
                    }} />
                  </span>
                </div>
              )}
            </div>
          </>
        )}

        {/* ══════════════════════════════════════════════════ ADVANCED ══ */}
        {tab === "advanced" && (
          <>
            {block && (
              <>
                <button type="button" className="qs-modelcard"
                        onClick={() => ws.openModal({ kind: "prompt", blockId: block.id })}
                        title="Change it from Retake">
                  <span className="ico"><Film size={16} aria-hidden /></span>
                  <span className="tx">
                    <span className="k">Video model</span>
                    <span className="v">
                      {String((block.params as { model_key?: string })?.model_key ?? "minimax-h3")}
                      {(block.params as { model_key?: string })?.model_key ? "" : ", the studio default"}
                    </span>
                  </span>
                  <ChevronRight size={15} aria-hidden />
                </button>
                {!!asArray<{ key: string; strength?: number }>((block.params as { loras?: unknown })?.loras).length && (
                  <div className="qs-isec">
                    <span className="h"><Sparkles size={14} aria-hidden /> Style and motion add-ons</span>
                    {asArray<{ key: string; strength?: number }>((block.params as { loras?: unknown })?.loras).map((l) => (
                      <div key={l.key} className="qs-kv"><span>{l.key}</span><b className="num">{(l.strength ?? 1).toFixed(2)}</b></div>
                    ))}
                  </div>
                )}
                <div className="qs-wfcard">
                  <span className="tx">
                    <span className="k"><Workflow size={14} aria-hidden /> Workflow</span>
                    <span className="v">{MODE_WORD[block.mode] ?? block.mode}{block.chain_from_block_id ? ", chained" : ""}</span>
                  </span>
                  {isDesktop() && (
                    <button type="button" className="ws-ghost"
                            onClick={() => void openComfy().then(
                              (how) => setComfyNote(how === "window" ? null : "Opened ComfyUI in your browser."),
                              (e) => setComfyNote(String((e as Error).message ?? e).slice(0, 100)))}>
                      <ExternalLink size={14} aria-hidden /> Open in ComfyUI
                    </button>
                  )}
                </div>
                {comfyNote && <p className="qs-ip dim">{comfyNote}</p>}
              </>
            )}
            <div className="qs-grid3 num">
              <div><span className="k"><Maximize size={14} aria-hidden />Size</span>
                <span className="v">{asset?.width && asset?.height ? `${asset.width} by ${asset.height}` : "Not known"}</span></div>
              <div><span className="k"><Clock size={14} aria-hidden />Length</span>
                <span className="v">{(clip.duration_ms / 1000).toFixed(1)} seconds</span></div>
              <div><span className="k"><Dices size={14} aria-hidden />Seed</span>
                <span className="v">{block?.seed != null ? block.seed : "Random"}</span></div>
            </div>
            {block && (
              <div className="qs-isec">
                <div className="qs-hrow">
                  <span className="h"><Images size={14} aria-hidden /> References sent with this shot</span>
                  <span className="num dim">{refImgs.length} of 9</span>
                </div>
                <span className="qs-refs">
                  {refImgs.slice(0, 8).map((r) => {
                    const a = data?.refAssets.get(r.asset_id);
                    return a
                      ? <img key={r.slot} src={assetUrl(a) ?? undefined} alt={r.label} title={`${r.label} (${r.purpose})`} />
                      : <span key={r.slot} className="ph" title={`${r.label} (${r.purpose})`}>{r.slot}</span>;
                  })}
                  <button type="button" className="add" aria-label="Add a reference"
                          title="Add or change references in Retake"
                          onClick={() => ws.openModal({ kind: "prompt", blockId: block.id })}>
                    <Plus size={15} />
                  </button>
                </span>
                <button type="button" className="qs-link" onClick={() => ws.openModal({ kind: "prompt", blockId: block.id })}>
                  Show the prompt that was sent
                </button>
              </div>
            )}
            {block && (
              <div className="qs-isec">
                <span className="h">Fix part of this take</span>
                <div className="qs-btnrow">
                  <button type="button" className="ws-ghost" disabled={!block.active_take_id}
                          title="Bracket a moment of the take and regenerate just that span"
                          onClick={() => setPatching(true)}>
                    <Scissors size={14} aria-hidden /> Redo a moment
                  </button>
                  <button type="button" className="ws-ghost"
                          title="Write new sound for this shot from its picture"
                          onClick={() => ws.openModal({ kind: "blockAudio", blockId: block.id, clipId: clip.id })}>
                    <AudioLines size={14} aria-hidden /> Change the sound
                  </button>
                </div>
              </div>
            )}
            <div className="qs-isec">
              <span className="h">Details</span>
              <div className="qs-kv"><span>{blockName ?? "Clip"}</span><b>{clip.label ?? asset?.b2_key.split("/").pop()}</b></div>
              <div className="qs-kv"><span>On the cut</span>
                <b className="num">{fmtClock(clip.t_start_ms)} to {fmtClock(clip.t_start_ms + clip.duration_ms)}</b></div>
              {block && (
                <>
                  {!!block.frames && <div className="qs-kv"><span>Frames rendered</span><b className="num">{block.frames}</b></div>}
                  {block.trim && <div className="qs-kv"><span>Trimmed off</span>
                    <b className="num">{block.trim.warmup_f} lead-in, {block.trim.cooldown_f} tail frames</b></div>}
                  <div className="qs-kv"><span>Sound</span>
                    <b>{block.audio_mode === "locked" && block.audio_slice
                      ? `Locked to the track (${(block.audio_slice.offset_ms / 1000).toFixed(1)}s for ${(block.audio_slice.duration_ms / 1000).toFixed(1)}s)`
                      : "Made with the picture"}</b></div>
                  <div className="qs-kv"><span>References</span><b>{refImgs.length} pictures, {refAud} sound</b></div>
                  <div className="qs-kv"><span>Status</span>
                    <b style={{ color: ST[displayBlockStatus(block.status, !!block.active_take_id)] }}>
                      {(() => {
                        const st = displayBlockStatus(block.status, !!block.active_take_id);
                        return st === "generated" ? "Kept" : st[0].toUpperCase() + st.slice(1);
                      })()}
                    </b></div>
                </>
              )}
              {asset?.fps ? <div className="qs-kv"><span>Source</span><b className="num">{asset.fps} fps</b></div> : null}
              <label className="qs-kv edit">
                <span>Name on the lane</span>
                <input className="ws-input" defaultValue={clip.label ?? ""} key={clip.id}
                       onBlur={(e) => e.target.value !== (clip.label ?? "")
                         && tlStore.patchClip(clip.id, { label: e.target.value })} />
              </label>
              {!!ops.length && (
                <span className="qs-chips wrap" aria-label="Changes on this clip">
                  {ops.map((o, i) => (
                    <button key={i} type="button" className="x" title="Remove this change"
                            onClick={() => tlStore.removeOp(clip.id, i)}>
                      {OP_WORD[o.op] ?? o.op}<X size={12} aria-hidden />
                    </button>
                  ))}
                </span>
              )}
            </div>
            <div className="qs-isec">
              <span className="h">History</span>
              {(data?.jobs ?? []).map((j) => (
                <div key={j.id} className="qs-hist">
                  <span className={"i " + (j.status === "error" ? "bad" : j.status === "done" ? "ok" : "acc")}>
                    {j.status === "done" ? <Check size={13} /> : j.status === "error" ? <X size={13} /> : <Clock size={13} />}
                  </span>
                  <span className="tx">
                    <span>{jobLabel(j)}</span>
                    <small>{new Date(j.created_at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                      {j.model_id ? `, ${j.model_id}` : ""}</small>
                  </span>
                </div>
              ))}
              {data && !data.jobs.length && <span className="qs-ip dim">Nothing has been run for this clip yet.</span>}
              {!data && clip.block_id && <span className="qs-ip dim">Loading…</span>}
            </div>
          </>
        )}
      </div>

      <DirectorBox placeholder={isAudio ? "Tell the director how it should sound" : "Tell the director what to change"} />

      {patching && block?.active_take_id && (
        <PatchRangeModal blockId={block.id} takeId={block.active_take_id} clip={clip} asset={asset}
                         onClose={() => setPatching(false)} onQueued={() => reload()} />
      )}
    </aside>
  );
}

const CROP_WORD: Record<string, string> = {
  None: "Original", "1:1": "Square", "9:16": "Tall", "16:9": "Wide", "4:3": "4:3", "80%": "Zoom in",
};
const OP_WORD: Record<string, string> = {
  speed: "Speed", reverse: "Backwards", freeze: "Freeze", flip: "Flip", crop: "Crop",
  transform: "Position", fade: "Fade",
};
const fxLabel = (id: string) => FX_CATALOG.find((f) => f.id === id)?.label ?? id;

/* ── a lane: mix and effects rack ────────────────────────────────────────── */

function LaneInspector({ track }: { track: Track }) {
  const store = useTimelineStore();
  const tab = useEditUi((s) => s.laneTab);
  const setUi = useEditUi((s) => s.set);
  const armed = useEditUi((s) => s.autoLanes.has(track.id));
  const toggleAuto = useEditUi((s) => s.toggleAuto);
  const [delArmed, setDelArmed] = useState(false);
  useEffect(() => {
    if (!delArmed) return;
    const t = setTimeout(() => setDelArmed(false), 3500);
    return () => clearTimeout(t);
  }, [delArmed]);
  const audio = track.kind === "audio";
  const pts = (track.automation ?? []) as { t_ms: number; gain_db: number }[];
  const chain = normalizeFx(track.audio_fx);
  const panIdx = chain.findIndex((f) => f.id === "pan");
  const pan = panIdx >= 0 ? Number(chain[panIdx].params.pan) || 0 : 0;
  const clips = store.clips.filter((c) => c.track_id === track.id).length;
  const sameKind = store.tracks.filter((t) => t.kind === track.kind).length;
  const name = laneName(track);
  const voiceTarget = useMemo(() => {
    const others = store.tracks.filter((t) => t.kind === "audio" && t.id !== track.id);
    if (!others.length) return null;
    return others.find((t) => /voice|dialogue|^a3$/i.test((t.name ?? "").trim()))
      ?? others.find((t) => /voice|dialog/i.test(laneName(t)))
      ?? others[0];
  }, [store.tracks, track.id]);
  const duckOn = !!track.duck_under_track_id;
  const setDuck = (on: boolean) => {
    const nextId = on ? (voiceTarget?.id ?? null) : null;
    if (on && !nextId) return;
    useTimelineStore.setState((st) => ({
      tracks: st.tracks.map((t) => (t.id === track.id ? { ...t, duck_under_track_id: nextId } : t)),
    }));
    void updateTrack(track.id, { duck_under_track_id: nextId });
  };

  /** Left / right is the rack's own Pan effect, so it renders: moving the
   *  slider adds one if the lane has none, and centring it leaves it in place
   *  (a pan at centre is the identity, and removing it under the cursor would
   *  make the slider jump). */
  const setPan = (v: number) => {
    const next = [...chain];
    if (panIdx >= 0) next[panIdx] = { ...next[panIdx], params: { ...next[panIdx].params, pan: v } };
    else {
      const fx = defaultFx("pan");
      if (!fx) return;
      next.push({ ...fx, params: { ...fx.params, pan: v } });
    }
    store.setTrackFx(track.id, next, { undoable: false });
  };

  return (
    <>
      <div className="qs-lanehead">
        <div className="tx">
          <span className="k">{audio ? "Sound lane" : "Picture lane"}</span>
          <h2 title={track.name ?? undefined}>{name}</h2>
        </div>
        <button type="button" className={"qs-ms" + (track.muted ? " on" : "")} aria-pressed={track.muted}
                aria-label={`Mute ${name}`} title={track.muted ? "Unmute" : "Mute"}
                onClick={() => store.setTrackMuted(track.id, !track.muted)}>
          {track.muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
        </button>
        <button type="button" className={"qs-ms" + (track.solo ? " on" : "")} aria-pressed={track.solo}
                aria-label={`Solo ${name}`} title={track.solo ? "Un-solo" : "Solo — silences every lane that isn't soloed"}
                onClick={() => store.setTrackSolo(track.id, !track.solo)}>
          <Headphones size={16} />
        </button>
        <button type="button" className="qs-ms" aria-label="Close" title="Close"
                onClick={() => store.selectTrack(null)}>
          <X size={16} />
        </button>
      </div>
      {audio && (
        <div className="qs-segtabs" role="tablist" aria-label="Lane">
          <button role="tab" aria-selected={tab === "mix"} className={tab === "mix" ? "on" : ""}
                  onClick={() => setUi("laneTab", "mix")}><SlidersHorizontal size={14} aria-hidden /> Mix</button>
          <button role="tab" aria-selected={tab === "rack"} className={tab === "rack" ? "on" : ""}
                  onClick={() => setUi("laneTab", "rack")}><AudioLines size={14} aria-hidden /> Effects rack</button>
        </div>
      )}
      <div className="qs-insp-body ns-scroll">
        {(!audio || tab === "mix") && (
          <>
            {audio && (
              <>
                <SliderRow icon={<Volume2 size={14} aria-hidden />} label="Level"
                           value={pts.length ? 0 : Number(track.gain_db) || 0}
                           min={AUTO_MIN_DB} max={AUTO_MAX_DB} step={0.5}
                           disabled={pts.length > 0}
                           title={pts.length ? "The volume curve owns this lane's level — clear it to use the slider" : "Lane level"}
                           shown={pts.length ? "Curve" : `${(Number(track.gain_db) || 0) > 0 ? "+" : ""}${(Number(track.gain_db) || 0).toFixed(1)} dB`}
                           onInput={(v) => store.setTrackGain(track.id, v)} />
                <SliderRow icon={<MoveHorizontal size={14} aria-hidden />} label="Left, right"
                           value={pan} min={-1} max={1} step={0.02}
                           shown={Math.abs(pan) < 0.01 ? "Centre" : `${pan < 0 ? "L" : "R"}${Math.round(Math.abs(pan) * 100)}`}
                           onInput={setPan}
                           onCommit={() => store.setTrackFx(track.id, normalizeFx(
                             useTimelineStore.getState().tracks.find((t) => t.id === track.id)?.audio_fx))} />
                <div className="qs-swrow">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2.5 5.5H6l1.5 5h1l1.5-5h3.5" /></svg>
                  <span>Lower under voices
                    <small>{voiceTarget
                      ? "Dips 9 dB while someone speaks"
                      : "Needs another sound lane for voices"}</small>
                  </span>
                  <Switch on={duckOn} disabled={!voiceTarget && !duckOn}
                          label="Lower under voices" onChange={setDuck} />
                </div>
                <div className="qs-swrow">
                  <AudioLines size={14} aria-hidden />
                  <span>Volume curve
                    <small>{armed ? "Click the lane to add a point, alt-click one to remove it"
                      : pts.length ? `${pts.length} point${pts.length === 1 ? "" : "s"} on the lane` : "Drag the line on the lane"}</small>
                  </span>
                  <Switch on={armed} label="Edit the volume curve" onChange={() => toggleAuto(track.id)} />
                </div>
                {!!pts.length && (
                  <button type="button" className="qs-link" onClick={() => store.setTrackAutomation(track.id, [])}>
                    Clear the curve
                  </button>
                )}
                <div className="qs-isec">
                  <span className="h">Effects on this lane</span>
                  {chain.map((f, i) => (
                    <div key={`${f.id}:${i}`} className="qs-fxline">
                      <span className="nm">{fxLabel(f.id)}</span>
                      <span className="d">{describeFx(f)}</span>
                      <Switch on={f.enabled !== false} label={`${fxLabel(f.id)} on`}
                              onChange={(v) => store.setTrackFx(track.id,
                                chain.map((x, k) => (k === i ? { ...x, enabled: v } : x)))} />
                    </div>
                  ))}
                  {!chain.length && <span className="qs-ip dim">None yet.</span>}
                  <button type="button" className="qs-link" onClick={() => setUi("laneTab", "rack")}>
                    Open the effects rack
                  </button>
                </div>
              </>
            )}
            {!audio && (
              <p className="qs-ip dim">
                A picture lane. Mute and solo here silence the sound that is part of its shots.
              </p>
            )}
            <div className="qs-isec">
              <span className="h">Lane</span>
              <div className="qs-btnrow">
                <button type="button" className={"ws-ghost" + (track.locked ? " on" : "")}
                        onClick={() => {
                          useTimelineStore.setState((st) => ({
                            tracks: st.tracks.map((t) => (t.id === track.id ? { ...t, locked: !t.locked } : t)),
                          }));
                          void updateTrack(track.id, { locked: !track.locked });
                        }}>
                  {track.locked ? <Lock size={14} aria-hidden /> : <Unlock size={14} aria-hidden />}
                  {track.locked ? "Unlock lane" : "Lock lane"}
                </button>
                <button type="button" className={"ws-ghost" + (delArmed ? " danger" : "")}
                        disabled={sameKind <= 1} onBlur={() => setDelArmed(false)}
                        title={sameKind <= 1 ? "Can't remove the last lane of this kind" : undefined}
                        onClick={() => {
                          if (clips && !delArmed) { setDelArmed(true); return; }
                          void store.removeTrack(track.id);
                        }}>
                  <Trash2 size={14} aria-hidden />
                  {delArmed ? `Delete it and its ${clips} clip${clips === 1 ? "" : "s"}?` : "Delete lane"}
                </button>
              </div>
            </div>
          </>
        )}
        {audio && tab === "rack" && <AudioFxPanel target={{ kind: "track", track }} />}
      </div>
      <DirectorBox placeholder={audio ? "Tell the director how it should sound" : "Tell the director what to change"} />
    </>
  );
}
