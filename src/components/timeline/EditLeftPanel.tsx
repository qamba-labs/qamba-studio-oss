// Edit mode's left panel: Storyboard | Library | Workflows.
//
// It replaces the old icon rail and its six-panel ContextPanel inside the
// editor. Where the other four went: the render queue is the top bar's Studio
// Cloud chip, project settings are in the project menu, cast and references
// are Chat mode's Cast tab, and the audio & voice studio is the timeline's
// "Add sound". The Shots rail's behaviour came across whole — drag a shot onto
// a lane, hover to scrub its take, ↑/↓ between rows, two-press retry of a
// failed render, pick a take from the library, open prompt & references, add
// a block by hand — only its look changed, to the storyboard the design draws:
// scenes in serif with their length, a row per block under the scene it opens.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import {
  AlertTriangle, Boxes, ExternalLink, FolderOpen, Import, Loader2, MoreHorizontal, Plus,
  RefreshCw, Wand2, Workflow,
} from "lucide-react";
import Dropdown from "../ui/Dropdown";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { usePlaybackStore } from "../../stores/usePlaybackStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { assetUrl, loadAssets } from "../../lib/db/assets";
import { queueBlockRender } from "../../lib/db/jobs";
import { createManualBlock } from "../../lib/db/director";
import { clipOf, shotTakeOf } from "../../lib/shotsRail";
import { displayBlockStatus, planBlockStatus, STALE_UI } from "../../lib/staleBlocks";
import { blockKind, blockLabel } from "../../lib/blockKind";
import { earlyFrameUrl, isMovingImage } from "../../lib/assetThumb";
import { isDesktop } from "../../lib/desktop";
import { openComfy } from "../../lib/comfyLocal";
import { loadWorkflows, type CustomWorkflow } from "../../lib/db/customWorkflows";
import { MediaBin, STATUS_WORD, dragData, useAudioPreview } from "../shell/ContextPanel";
import { useEditUi, type LeftTab } from "./editUiStore";
import {
  beatTitle, fmtLen, sceneTitle, useEditDataCtx, type EditBlock, type EditScene,
} from "./editShots";
import type { Asset, Episode } from "../../lib/db/types";
import { blockRef } from "../../../director/refs.js";

const TABS: { id: LeftTab; label: string }[] = [
  { id: "storyboard", label: "Storyboard" },
  { id: "library", label: "Library" },
  { id: "workflows", label: "Workflows" },
];

export default function EditLeftPanel({ episode, projectId }: { episode: Episode; projectId: string }) {
  const tab = useEditUi((s) => s.leftTab);
  const setUi = useEditUi((s) => s.set);
  return (
    <nav className="qs-eleft" aria-label="Episode">
      <div className="qs-tabs3" role="tablist" aria-label="Left panel">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id}
                  className={tab === t.id ? "on" : ""}
                  onClick={() => setUi("leftTab", t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="qs-eleft-body ns-scroll">
        {tab === "storyboard" && <StoryboardTab episode={episode} projectId={projectId} />}
        {tab === "library" && <LibraryTab episode={episode} projectId={projectId} />}
        {tab === "workflows" && <WorkflowsTab projectId={projectId} />}
      </div>
    </nav>
  );
}

/* ───────────────────────────────────────────────────────── storyboard ── */

interface Hover { blockId: string; rect: DOMRect; asset: Asset; label: string }

function Thumb({ asset }: { asset: Asset | null }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [asset?.id]);
  if (!asset || failed) return <span className="th" aria-hidden="true" />;
  const url = assetUrl(asset);
  return (
    <span className="th" aria-hidden="true">
      {isMovingImage(asset)
        ? <video src={earlyFrameUrl(url)} muted preload="metadata" playsInline
                 onError={() => setFailed(true)}
                 onLoadedMetadata={(e) => {
                   const v = e.currentTarget;
                   if (v.duration && v.currentTime < 0.05) v.currentTime = Math.min(v.duration * 0.35, 1);
                 }} />
        : <img src={url ?? undefined} alt="" loading="lazy" onError={() => setFailed(true)} />}
    </span>
  );
}

function StoryboardTab({ episode, projectId }: { episode: Episode; projectId: string }) {
  const ws = useWorkspaceStore();
  const data = useEditDataCtx();
  const select = useTimelineStore((s) => s.select);
  const selectedClipId = useTimelineStore((s) => s.selectedClipId);
  const clips = useTimelineStore((s) => s.clips);
  const tlAssets = useTimelineStore((s) => s.assets);
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState<{ msg: string; bad: boolean } | null>(null);
  // Retry is a paid render one click from a row you navigate with: the first
  // press arms it, a deliberate second press queues (COSTU-53), and a press
  // landing this soon after arming is the same double-click and is swallowed.
  const [armed, setArmed] = useState<string | null>(null);
  const armedAt = useRef(0);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(null), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 5000);
    return () => clearTimeout(t);
  }, [note]);

  const [hover, setHover] = useState<Hover | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openHover = (h: Omit<Hover, "rect">, el: HTMLElement) => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    const rect = el.getBoundingClientRect();
    hoverTimer.current = setTimeout(() => setHover({ ...h, rect }), 260);
  };
  const closeHover = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHover(null), 140);
  };
  const holdHover = () => { if (hoverTimer.current) clearTimeout(hoverTimer.current); };

  // Running/queued marks, from the editor's one throttled jobs read.
  const jobs = data?.jobs ?? [];
  const jobFor = (id: string) => jobs.find((j) => (j.payload as { block_id?: string })?.block_id === id);

  const shots = data?.shots ?? null;
  const plan = data?.plan ?? null;
  const blocks = shots?.blocks ?? [];

  /** Blocks grouped under the scene each one OPENS on, in plan order. A block
   *  spanning two scenes of one location sits under the first — the row is
   *  where you find it, not a claim it belongs to one scene only. */
  const groups = useMemo(() => {
    const out: { scene: EditScene | null; blocks: EditBlock[] }[] = [];
    for (const b of blocks) {
      const sc = plan?.sceneById.get(b.scene_ids?.[0] ?? "") ?? null;
      const last = out[out.length - 1];
      if (last && (last.scene?.id ?? null) === (sc?.id ?? null)) last.blocks.push(b);
      else out.push({ scene: sc, blocks: [b] });
    }
    return out;
  }, [blocks, plan]);

  const say = (msg: string, bad = true) => setNote({ msg, bad });

  if (!shots) {
    return data?.shotsError ? (
      <div className="qs-eleft-empty" role="alert">
        <span>Couldn't load this episode's shots — {String(data.shotsError.message).slice(0, 120)}</span>
        <button type="button" className="ws-ghost" onClick={data.reloadShots}>
          <RefreshCw size={13} aria-hidden /> Try again
        </button>
      </div>
    ) : (
      <div className="qs-eleft-empty"><Loader2 size={14} className="ns-spin" /> Loading shots…</div>
    );
  }

  const addBlock = async (then: "prompt" | "pickTake") => {
    setAdding(true);
    try {
      const { blockId } = await createManualBlock({ episodeId: episode.id });
      ws.openModal(then === "prompt" ? { kind: "prompt", blockId } : { kind: "pickTake", blockId });
    } catch (e) {
      say(String((e as Error).message || e).slice(0, 140));
    } finally { setAdding(false); }
  };

  return (
    <>
      {note && (
        <div className={"qs-eleft-note" + (note.bad ? " bad" : "")} role="status" onClick={() => setNote(null)}>
          {note.msg}
        </div>
      )}
      <div className="qs-shotlist" role="list" aria-label="Shots in this episode">
        {groups.map((g, gi) => {
          const sceneMs = g.scene?.duration_ms
            ?? g.blocks.reduce((m, b) => m + (b.t_end_ms - b.t_start_ms), 0);
          return (
            <React.Fragment key={(g.scene?.id ?? "none") + gi}>
              <div className="qs-scenehead" role="presentation">
                <span className="nm">{g.scene ? sceneTitle(g.scene) : "Shots"}</span>
                <span className="len">{fmtLen(sceneMs)}</span>
              </div>
              {g.blocks.map((b, bi) => {
                const clip = clipOf(clips, b.id);
                const take = shotTakeOf(b, clip, shots.takeById, shots.takeByBlockId);
                const asset = (take ? shots.assetById.get(take.asset_id) ?? tlAssets.get(take.asset_id) : null)
                  ?? (clip?.asset_id ? tlAssets.get(clip.asset_id) ?? shots.assetById.get(clip.asset_id) : null)
                  ?? null;
                const job = jobFor(b.id);
                const st = job?.status === "running" ? "generating"
                  : job?.status === "queued" && b.status !== "generating" ? "queued"
                  : displayBlockStatus(b.status, !!b.active_take_id);
                // Out of date is the PLAN's word, and it only shows where the
                // product says stale is shown (lib/staleBlocks STALE_UI).
                const stale = STALE_UI && planBlockStatus(b.status, !!b.active_take_id) === "stale";
                const label = blockLabel(blockKind(b), b.idx);
                const title = beatTitle(plan?.beatById.get(b.beat_ids?.[0] ?? "")) ?? label;
                const on = !!clip && clip.id === selectedClipId;
                const dur = ((b.t_end_ms - b.t_start_ms) / 1000).toFixed(1);
                const stWord = STATUS_WORD[st] ?? st;
                const openMain = () => {
                  if (clip) {
                    select(clip.id);
                    if (!ws.inspOpen) ws.set("inspOpen", true);
                    // Put the viewer on the shot, unless it is already there.
                    const now = usePlaybackStore.getState().nowMs();
                    if (now < clip.t_start_ms || now >= clip.t_start_ms + clip.duration_ms) {
                      usePlaybackStore.getState().seek(clip.t_start_ms);
                    }
                    return;
                  }
                  ws.openModal(b.active_take_id ? { kind: "takes", blockId: b.id } : { kind: "prompt", blockId: b.id });
                };
                const retry = () => queueBlockRender(b.id, {
                  project_id: projectId, episode_id: episode.id, model_id: "h3-local",
                  payload: { auto_activate: true },
                }).then(() => say(`${blockRef(b.idx)} queued for a new render.`, false))
                  .catch((e) => say(`Could not queue ${blockRef(b.idx)}: ${String((e as Error).message).slice(0, 90)}`));
                return (
                  <div key={b.id} role="listitem"
                       className={"qs-shot" + (on ? " on" : "") + (st === "planned" ? " planned" : "")}
                       data-block-id={b.id}
                       draggable={!!b.active_take_id}
                       onDragStart={(e) => {
                         e.dataTransfer.setData("application/x-qamba-block", b.id);
                         e.dataTransfer.effectAllowed = "copy";
                       }}
                       onPointerEnter={(e) => asset && openHover({ blockId: b.id, asset, label }, e.currentTarget)}
                       onPointerLeave={closeHover}>
                    <button type="button" className="main" data-shot-row
                            aria-current={on ? "true" : undefined}
                            aria-label={`${title}, ${label}, ${dur} seconds, ${stWord}`}
                            title={`${label} · ${dur}s · ${stWord}. `
                              + (b.active_take_id
                                ? (clip ? "Click to select it on the timeline. Drag onto a lane to place another copy."
                                        : "Click to open its takes. Drag onto a timeline lane.")
                                : "Click to open prompt & references.")}
                            onKeyDown={(e) => {
                              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
                              e.preventDefault();
                              const rows = [...(e.currentTarget.closest(".qs-shotlist")
                                ?.querySelectorAll<HTMLButtonElement>("[data-shot-row]") ?? [])];
                              const i = rows.indexOf(e.currentTarget);
                              const to = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1
                                : Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
                              rows[to]?.focus();
                            }}
                            onClick={openMain}>
                      <Thumb asset={asset} />
                      <span className="n">{bi + 1}</span>
                      <span className="t">{title}</span>
                      {st === "generating" && <Loader2 size={13} className="ns-spin st gen" aria-hidden />}
                      {st === "queued" && <span className="st q" aria-hidden title="Queued">•</span>}
                      {st === "failed" && <AlertTriangle size={13} className="st bad" aria-hidden />}
                      {stale && st !== "generating" && (
                        <RefreshCw size={13} className="st" aria-hidden />
                      )}
                    </button>
                    <span className="acts">
                      {b.status === "failed" && (armed === b.id ? (
                        <button type="button" className="act bad armed" autoFocus
                                title="Queues a new render of this block on the GPU"
                                aria-label={`Confirm: render ${label} again`}
                                onKeyDown={(e) => {
                                  if (e.key === "Escape") { e.stopPropagation(); setArmed(null); }
                                  else if (e.repeat) e.preventDefault();
                                }}
                                onBlur={() => setArmed(null)}
                                onClick={() => {
                                  if (performance.now() - armedAt.current < 500) return;
                                  setArmed(null);
                                  void retry();
                                }}>
                          Render again?
                        </button>
                      ) : (
                        <button type="button" className="act bad" title="Retry this render (asks before queueing)"
                                aria-label={`Retry the render of ${label}`}
                                onClick={() => { armedAt.current = performance.now(); setArmed(b.id); }}>
                          <RefreshCw size={13} aria-hidden />
                        </button>
                      ))}
                      {armed !== b.id && (
                        <Dropdown width={240} align="right"
                          trigger={({ open, toggle }) => (
                            <button type="button" className="act" onClick={toggle}
                                    aria-haspopup="menu" aria-expanded={open}
                                    aria-label={`More for ${label}`} title="More">
                              <MoreHorizontal size={14} aria-hidden />
                            </button>
                          )}>
                          {(close) => (
                            <div role="menu" aria-label={`Actions for ${label}`}>
                              <button type="button" role="menuitem" className="ws-menu-row"
                                      onClick={() => { close(); ws.openModal({ kind: "prompt", blockId: b.id }); }}>
                                <Wand2 size={14} aria-hidden /> <span>Prompt &amp; references</span>
                              </button>
                              {b.active_take_id && (
                                <button type="button" role="menuitem" className="ws-menu-row"
                                        onClick={() => { close(); ws.openModal({ kind: "takes", blockId: b.id }); }}>
                                  <Boxes size={14} aria-hidden /> <span>Compare takes</span>
                                </button>
                              )}
                              <button type="button" role="menuitem" className="ws-menu-row"
                                      onClick={() => {
                                        close();
                                        ws.openModal({ kind: "pickTake", blockId: b.id, clipId: clip?.id });
                                      }}>
                                <FolderOpen size={14} aria-hidden /> <span>Choose a take from the library</span>
                              </button>
                            </div>
                          )}
                        </Dropdown>
                      )}
                    </span>
                  </div>
                );
              })}
            </React.Fragment>
          );
        })}
        {!blocks.length && (
          data?.shotsLoading
            ? <div className="qs-eleft-empty"><Loader2 size={14} className="ns-spin" /> Loading shots…</div>
            : <div className="qs-eleft-empty">No shots yet. Plan a storyboard in Chat, or add one by hand below.</div>
        )}
      </div>
      <div className="qs-eleft-add">
        <button type="button" className="qs-dashbtn" disabled={adding}
                title="Adds an 8-second shot at the end and opens its prompt & references"
                onClick={() => void addBlock("prompt")}>
          {adding ? <Loader2 size={13} className="ns-spin" /> : <Plus size={13} />} New shot
        </button>
        <button type="button" className="qs-dashbtn" disabled={adding}
                title="Adds a shot and lets you pick its take from the library"
                onClick={() => void addBlock("pickTake")}>
          <FolderOpen size={13} /> From library
        </button>
      </div>

      {hover && createPortal(
        <ShotHoverCard hover={hover} onHold={holdHover} onLeave={closeHover}
                       onTakes={() => { setHover(null); ws.openModal({ kind: "takes", blockId: hover.blockId }); }}
                       onPrompt={() => { setHover(null); ws.openModal({ kind: "prompt", blockId: hover.blockId }); }} />,
        document.body)}
    </>
  );
}

/** The scrub-to-preview card a shot row raises — the same affordance the old
 *  Shots rail had, in the design's glass. */
function ShotHoverCard({ hover, onHold, onLeave, onTakes, onPrompt }: {
  hover: Hover; onHold: () => void; onLeave: () => void; onTakes: () => void; onPrompt: () => void;
}) {
  const W = 300;
  const a = hover.asset;
  const vid = isMovingImage(a);
  let left = hover.rect.right + 10;
  if (left + W > window.innerWidth - 10) left = Math.max(10, hover.rect.left - W - 10);
  const top = Math.max(10, Math.min(window.innerHeight - 240, hover.rect.top + hover.rect.height / 2 - 110));
  return (
    <div className="qs-hovercard qs-pop" style={{ left, top, width: W }}
         onPointerEnter={onHold} onPointerLeave={onLeave}>
      <div className="pic"
           onPointerMove={(e) => {
             if (!vid) return;
             const v = e.currentTarget.querySelector("video");
             const bar = e.currentTarget.querySelector<HTMLElement>("[data-bar]");
             if (!v?.duration) return;
             const r = e.currentTarget.getBoundingClientRect();
             const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
             v.currentTime = f * v.duration;
             if (bar) bar.style.transform = `scaleX(${f})`;
           }}>
        {vid
          ? <video src={assetUrl(a) ?? undefined} muted preload="metadata" playsInline
                   onLoadedMetadata={(e) => {
                     const v = e.currentTarget;
                     if (v.duration) v.currentTime = v.duration * 0.35;
                   }} />
          : <img src={assetUrl(a) ?? undefined} alt="" />}
        {vid && <span className="bar"><i data-bar /></span>}
        <span className="tag">{hover.label}{vid ? ", move to scrub" : ""}</span>
      </div>
      <div className="row">
        <button type="button" className="ws-ghost" onClick={onTakes}>Open takes</button>
        <button type="button" className="ws-ghost" onClick={onPrompt}>
          <Wand2 size={14} aria-hidden /> Prompt
        </button>
      </div>
    </div>
  );
}

/* ──────────────────────────────────────────────────────────── library ── */

function LibraryTab({ episode, projectId }: { episode: Episode; projectId: string }) {
  const ws = useWorkspaceStore();
  const { playingId, toggle } = useAudioPreview();
  const { data } = useLiveQuery(
    () => loadAssets({ projectId, limit: 40 }), ["assets"], [projectId], 400, 0, { minIntervalMs: 2000 });
  return (
    <div className="qs-elib">
      <MediaBin assets={(data ?? []) as Asset[]}
                libraryHref={`/project/${projectId}/ep/${episode.id}/library`}
                playingId={playingId} toggle={toggle}
                onDrag={dragData} onOpen={(id) => ws.openModal({ kind: "asset", assetId: id })} />
    </div>
  );
}

/* ────────────────────────────────────────────────────────── workflows ── */

type MapJson = Record<string, { models?: Record<string, { modes?: Record<string, { workflow?: string }> }> }>;

/** "minimax_h3_r2v.json" -> "Minimax h3 r2v". A template's filename is all the
 *  name it has; this is a readable version of it, not a new one. */
function templateName(file: string): string {
  const t = file.replace(/\.json$/, "").replace(/[_-]+/g, " ").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : file;
}

const MODE_WORD: Record<string, string> = {
  r2v: "reference to video", i2v: "picture to video", t2v: "text to video", flf: "first and last frame",
};

function WorkflowsTab({ projectId }: { projectId: string }) {
  const ws = useWorkspaceStore();
  const nav = useNavigate();
  const data = useEditDataCtx();
  const [map, setMap] = useState<MapJson | null>(null);
  const [comfyNote, setComfyNote] = useState<string | null>(null);
  // The map is 60KB of JSON nobody else in the editor reads — fetched when
  // this tab is first opened, not bundled into the editor's own chunk.
  useEffect(() => {
    let alive = true;
    void import("../../../infra/model_map.desktop.json").then((m) => {
      if (alive) setMap((m as unknown as { default: MapJson }).default);
    }).catch(() => { /* the tab still lists your own */ });
    return () => { alive = false; };
  }, []);
  const { data: mine } = useLiveQuery(
    () => loadWorkflows(projectId), ["custom_workflows"], [projectId]);

  // Which templates this episode's shots render on: each block's model and
  // mode, looked up in the model map this computer renders from.
  const used = useMemo(() => {
    const out = new Map<string, { model: string; mode: string }>();
    const tier = map?.desktop?.models ?? {};
    for (const b of data?.shots?.blocks ?? []) {
      const key = String((b.params as { model_key?: string })?.model_key ?? "minimax-h3");
      const wf = tier[key]?.modes?.[b.mode]?.workflow;
      if (wf && !out.has(wf)) out.set(wf, { model: key, mode: b.mode });
    }
    return out;
  }, [map, data?.shots]);
  const builtIn = useMemo(() => {
    const all = new Map<string, { model: string; mode: string }>();
    for (const [model, e] of Object.entries(map?.desktop?.models ?? {})) {
      for (const [mode, spec] of Object.entries(e.modes ?? {})) {
        if (spec.workflow && !used.has(spec.workflow) && !all.has(spec.workflow)) {
          all.set(spec.workflow, { model, mode });
        }
      }
    }
    return [...all.entries()].slice(0, 12);
  }, [map, used]);

  const openComfyUi = async () => {
    if (!isDesktop()) { nav("/workflows"); return; }
    try {
      const how = await openComfy();
      setComfyNote(how === "window" ? null : "Opened ComfyUI in your browser.");
    } catch (e) {
      setComfyNote(`Couldn't open ComfyUI: ${String((e as Error).message ?? e).slice(0, 100)}`);
    }
  };

  // A failed last render is the one state with a repair flow behind it (the
  // Workflows page's auto-fix), so it is the one that earns the Fix chip.
  const needsFix = (w: CustomWorkflow) => w.status === "error";

  return (
    <div className="qs-ewf">
      <div className="btns">
        <button type="button" className="ws-ghost" onClick={() => ws.openModal({ kind: "civitai", projectId })}
                title="Find a ComfyUI workflow on Civitai and import it">
          <Import size={14} aria-hidden /> Import
        </button>
        <button type="button" className="ws-ghost" onClick={() => void openComfyUi()}
                title={isDesktop() ? "Open ComfyUI on this computer" : "Open the Workflows page"}>
          <ExternalLink size={14} aria-hidden /> Open ComfyUI
        </button>
      </div>
      {comfyNote && <div className="qs-eleft-note" role="status">{comfyNote}</div>}

      <div className="qs-ewf-h">Used by this episode</div>
      {[...used.entries()].map(([file, u]) => (
        <button key={file} type="button" className="qs-wfrow on" onClick={() => nav("/workflows")}
                title="Open it on the Workflows page">
          <Workflow size={16} aria-hidden />
          <span className="tx">
            <span className="nm">{templateName(file)}</span>
            <span className="sub">Built-in, {MODE_WORD[u.mode] ?? u.mode}</span>
          </span>
        </button>
      ))}
      {!used.size && <div className="qs-ewf-empty">{map ? "No rendered shots yet." : "Loading…"}</div>}

      <div className="qs-ewf-h">Yours</div>
      {(mine ?? []).map((w) => (
        <button key={w.id} type="button" className="qs-wfrow" onClick={() => nav("/workflows")}
                title={needsFix(w) ? "Open the Workflows page to repair it" : "Open it on the Workflows page"}>
          <Workflow size={16} aria-hidden />
          <span className="tx">
            <span className="nm">{w.name}</span>
            <span className="sub">
              {w.source === "civitai" ? "Imported from Civitai" : w.source === "comfyui" ? "Saved from ComfyUI" : "Imported"}
              {w.status === "ready" ? ", ready" : w.status === "error" ? ", failed its last render" : ", not tried yet"}
            </span>
          </span>
          {needsFix(w) && <span className="fix">Fix</span>}
        </button>
      ))}
      {!(mine ?? []).length && <div className="qs-ewf-empty">Nothing imported yet.</div>}

      <div className="qs-ewf-h">Built-in</div>
      {builtIn.map(([file, u]) => (
        <button key={file} type="button" className="qs-wfrow" onClick={() => nav("/workflows")}>
          <Workflow size={16} aria-hidden />
          <span className="tx">
            <span className="nm">{templateName(file)}</span>
            <span className="sub">{u.model}, {MODE_WORD[u.mode] ?? u.mode}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
