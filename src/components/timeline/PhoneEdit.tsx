// Edit mode on a phone (≤720px): the viewer and transport on top, scene chips,
// the timeline with an icon gutter, then a director bar tied to the selected
// shot and a row of tools — Retake, Takes, Split, Speed, Sound, Adjust,
// Export, Delete. The desktop's side panels become bottom sheets: the shot
// sheet is the inspector (Shot / Adjust / Advanced), the takes sheet is the
// takes bar, and the sound sheet is a mixer of every lane.
import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import {
  ArrowUp, AudioLines, Clapperboard, Gauge, Headphones, LayoutGrid, RefreshCw, Scissors,
  SlidersHorizontal, Trash2, Upload, Volume2, VolumeX, X,
} from "lucide-react";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { usePlaybackStore } from "../../stores/usePlaybackStore";
import { assetUrl } from "../../lib/db/assets";
import { isMovingImage, earlyFrameUrl } from "../../lib/assetThumb";
import { blockKind, blockLabel } from "../../lib/blockKind";
import { AUTO_MAX_DB, AUTO_MIN_DB } from "../../lib/mix";
import InspectorRail, { laneName } from "../shell/InspectorRail";
import TakesStrip from "../shell/TakesStrip";
import EditLeftPanel from "./EditLeftPanel";
import { useEditUi } from "./editUiStore";
import { sceneTitle, useEditDataCtx } from "./editShots";
import type { Clip, Episode } from "../../lib/db/types";

export function useIsPhone(): boolean {
  const q = "(max-width: 720px)";
  const [on, setOn] = useState(() => typeof window !== "undefined" && window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const f = () => setOn(mq.matches);
    mq.addEventListener("change", f);
    return () => mq.removeEventListener("change", f);
  }, []);
  return on;
}

type Sheet = null | "shot" | "takes" | "sound" | "board";

// One sheet at a time, shared by the chrome above the timeline and the bar
// below it — a module-level store would be the same thing with more ceremony.
let sheetListeners: ((s: Sheet) => void)[] = [];
let sheetNow: Sheet = null;
function openSheet(s: Sheet) { sheetNow = s; sheetListeners.forEach((f) => f(s)); }
function useSheet(): Sheet {
  const [s, set] = useState<Sheet>(sheetNow);
  useEffect(() => {
    sheetListeners.push(set);
    return () => { sheetListeners = sheetListeners.filter((f) => f !== set); };
  }, []);
  return s;
}

/** The transport (already built by TimelineView) and the scene chips. */
export function PhoneEditChrome({ episode, projectId, transport, selected }: {
  episode: Episode; projectId: string; transport: React.ReactNode; selected: Clip | null;
}) {
  const data = useEditDataCtx();
  const clips = useTimelineStore((s) => s.clips);
  const tracks = useTimelineStore((s) => s.tracks);
  const sheet = useSheet();

  /** Scene chips, in cut order: the first clip of each scene on the base
   *  picture lane is where a chip seeks to. */
  const scenes = useMemo(() => {
    const base = tracks.filter((t) => t.kind === "video").sort((a, b) => a.idx - b.idx)[0];
    const byId = new Map((data?.shots?.blocks ?? []).map((b) => [b.id, b]));
    const out: { id: string; n: number; name: string; at: number; end: number }[] = [];
    for (const c of clips.filter((x) => x.track_id === base?.id).sort((a, b) => a.t_start_ms - b.t_start_ms)) {
      const b = c.block_id ? byId.get(c.block_id) : null;
      const sc = b ? data?.plan?.sceneById.get(b.scene_ids?.[0] ?? "") : null;
      if (!sc) continue;
      const last = out[out.length - 1];
      if (last?.id === sc.id) { last.end = c.t_start_ms + c.duration_ms; continue; }
      out.push({ id: sc.id, n: out.length + 1, name: sceneTitle(sc), at: c.t_start_ms, end: c.t_start_ms + c.duration_ms });
    }
    return out;
  }, [clips, tracks, data]);
  const selAt = selected?.t_start_ms ?? -1;

  return (
    <>
      {transport}
      <div className="qs-pchips" role="toolbar" aria-label="Scenes">
        <button type="button" className="grid" aria-label="Show the storyboard" title="Storyboard"
                onClick={() => openSheet("board")}><LayoutGrid size={16} /></button>
        {scenes.map((s) => (
          <button key={s.id + s.n} type="button"
                  className={selAt >= s.at && selAt < s.end ? "on" : ""}
                  onClick={() => usePlaybackStore.getState().seek(s.at)}>
            <span className="n num">{s.n}</span>{s.name}
          </button>
        ))}
      </div>
      {sheet === "board" && (
        <PhoneSheet title="Storyboard" onClose={() => openSheet(null)}>
          <EditLeftPanel episode={episode} projectId={projectId} />
        </PhoneSheet>
      )}
    </>
  );
}

/** The director bar, the tool row, and the sheets they open. */
export function PhoneEditBar({ episode, projectId, selected }: {
  episode: Episode; projectId: string; selected: Clip | null;
}) {
  const nav = useNavigate();
  const ws = useWorkspaceStore();
  const store = useTimelineStore();
  const data = useEditDataCtx();
  const sheet = useSheet();
  const setUi = useEditUi((s) => s.set);
  const [text, setText] = useState("");
  const block = selected?.block_id ? data?.shots?.blocks.find((b) => b.id === selected.block_id) ?? null : null;
  const asset = selected ? store.assets.get(selected.asset_id) ?? null : null;
  const shotName = block ? blockLabel(blockKind(block), block.idx) : selected?.label ?? null;
  const takes = block ? 1 : 0;
  void takes;

  const send = () => {
    const t = text.trim();
    if (!t) return;
    const w = useWorkspaceStore.getState();
    w.askDirector(t);
    w.set("dockLifted", false);
    setText("");
    window.dispatchEvent(new CustomEvent("qamba:phone-chat"));
    nav(`/project/${projectId}/ep/${episode.id}/storyboard`);
  };
  const split = () => {
    const at = usePlaybackStore.getState().nowMs();
    const c = selected && at > selected.t_start_ms && at < selected.t_start_ms + selected.duration_ms ? selected
      : store.clips.find((x) => store.tracks.find((t) => t.id === x.track_id)?.kind === "video"
        && at > x.t_start_ms && at < x.t_start_ms + x.duration_ms);
    if (c) void store.splitAt(c.id, at);
  };
  const tool = (id: string, icon: React.ReactNode, label: string, onClick: () => void, opts: { disabled?: boolean; badge?: number } = {}) => (
    <button key={id} type="button" className="qs-ptool" disabled={opts.disabled} onClick={onClick}>
      <span className="i">{icon}{!!opts.badge && <b className="num">{opts.badge}</b>}</span>
      {label}
    </button>
  );

  return (
    <>
      <div className="qs-pdir">
        {selected && (
          <button type="button" className="shot" onClick={() => openSheet("shot")}
                  aria-label={`Open ${shotName ?? "the shot"}`}>
            {asset && (isMovingImage(asset)
              ? <video src={earlyFrameUrl(assetUrl(asset))} muted preload="metadata" playsInline />
              : <img src={assetUrl(asset) ?? undefined} alt="" />)}
            <span>{shotName}</span>
          </button>
        )}
        <input value={text} placeholder="Ask the director" aria-label="Ask the director"
               onChange={(e) => setText(e.target.value)}
               onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); send(); } }} />
        <button type="button" className="send" aria-label="Send to the director" disabled={!text.trim()}
                onClick={send}><ArrowUp size={17} /></button>
      </div>
      <div className="qs-ptools" role="toolbar" aria-label="Edit tools">
        {tool("retake", <RefreshCw size={19} />, "Retake",
          () => block && ws.openModal({ kind: "prompt", blockId: block.id }), { disabled: !block })}
        {tool("takes", <Clapperboard size={19} />, "Takes", () => openSheet("takes"), { disabled: !selected })}
        {tool("split", <Scissors size={19} />, "Split", split)}
        {tool("speed", <Gauge size={19} />, "Speed",
          () => { setUi("inspTab", "adjust"); openSheet("shot"); }, { disabled: !selected })}
        {tool("sound", <AudioLines size={19} />, "Sound", () => openSheet("sound"))}
        {tool("adjust", <SlidersHorizontal size={19} />, "Adjust",
          () => { setUi("inspTab", "adjust"); openSheet("shot"); }, { disabled: !selected })}
        {tool("export", <Upload size={19} />, "Export",
          () => window.dispatchEvent(new Event("qamba:open-render")))}
        {tool("delete", <Trash2 size={19} />, "Delete",
          () => selected && void store.removeClips(store.selectedClipIds.length ? store.selectedClipIds : [selected.id], false),
          { disabled: !selected })}
      </div>

      {sheet === "shot" && (selected || store.selectedTrackId) && (
        <PhoneSheet title={shotName ?? "Lane"} onClose={() => openSheet(null)} bare>
          <InspectorRail clip={selected} projectId={projectId}
                         track={store.tracks.find((t) => t.id === store.selectedTrackId) ?? null} />
        </PhoneSheet>
      )}
      {sheet === "takes" && selected && (
        <PhoneSheet title={`Takes of ${shotName ?? "this shot"}`} onClose={() => openSheet(null)}>
          <TakesStrip clip={selected} />
        </PhoneSheet>
      )}
      {sheet === "sound" && (
        <PhoneSheet title="Sound" sub={`${store.tracks.length} lanes`} onClose={() => openSheet(null)}>
          <div className="qs-pmix">
            {[...store.tracks].sort((a, b) => (a.kind === b.kind ? a.idx - b.idx : a.kind === "video" ? -1 : 1)).map((t) => {
              const pts = (t.automation ?? []) as unknown[];
              const db = Number(t.gain_db) || 0;
              return (
                <div key={t.id} className={"row" + (t.muted ? " muted" : "")}>
                  <div className="top">
                    <button type="button" className="nm" title="Open this lane's mix and effects"
                            onClick={() => { store.selectTrack(t.id); openSheet("shot"); }}>
                      {laneName(t)}
                    </button>
                    <span className="db mono num">{t.kind === "video" ? "" : pts.length ? "curve" : `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`}</span>
                    <button type="button" className={"ms" + (t.muted ? " on" : "")} aria-pressed={t.muted}
                            aria-label={`Mute ${laneName(t)}`}
                            onClick={() => store.setTrackMuted(t.id, !t.muted)}>
                      {t.muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
                    </button>
                    <button type="button" className={"ms" + (t.solo ? " on" : "")} aria-pressed={t.solo}
                            aria-label={`Solo ${laneName(t)}`}
                            onClick={() => store.setTrackSolo(t.id, !t.solo)}>
                      <Headphones size={15} />
                    </button>
                  </div>
                  {t.kind === "audio" && (
                    <input type="range" min={AUTO_MIN_DB} max={AUTO_MAX_DB} step={0.5}
                           value={pts.length ? 0 : db} disabled={pts.length > 0}
                           aria-label={`${laneName(t)} level`}
                           style={{ ["--p" as string]: `${((db - AUTO_MIN_DB) / (AUTO_MAX_DB - AUTO_MIN_DB)) * 100}%` }}
                           onChange={(e) => store.setTrackGain(t.id, +e.target.value)} />
                  )}
                </div>
              );
            })}
            <div className="btns">
              <button type="button" className="ws-ghost"
                      onClick={() => { openSheet(null); useEditUi.getState().openAddSound(usePlaybackStore.getState().nowMs()); }}>
                + Add sound
              </button>
              <button type="button" className="ws-primary" onClick={() => openSheet(null)}>Done</button>
            </div>
          </div>
        </PhoneSheet>
      )}
    </>
  );
}

function PhoneSheet({ title, sub, onClose, children, bare }: {
  title: string; sub?: string; onClose: () => void; children: React.ReactNode; bare?: boolean;
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return createPortal(
    <div className="qs-psheet-scrim qs-pop" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={"qs-psheet" + (bare ? " bare" : "")} role="dialog" aria-label={title}>
        <span className="grip" aria-hidden="true" />
        <div className="head">
          <div><h2>{title}</h2>{sub && <span className="sub">{sub}</span>}</div>
          <button type="button" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="body ns-scroll">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
