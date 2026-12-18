import { useEpisodeCut } from "./useEpisodeCut";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, Clapperboard, Loader2, Maximize2, MoreHorizontal, PanelLeft, PanelRight, Pause, Play, PictureInPicture2 } from "lucide-react";
import Dropdown from "../../components/ui/Dropdown";
import { useEditUi } from "../../components/timeline/editUiStore";
import WsTimeline from "../../components/shell/WsTimeline";
import TakesStrip from "../../components/shell/TakesStrip";
import InspectorRail from "../../components/shell/InspectorRail";
import EditLeftPanel from "../../components/timeline/EditLeftPanel";
import AddSoundPopover from "../../components/timeline/AddSoundPopover";
import { PhoneEditBar, PhoneEditChrome, useIsPhone } from "../../components/timeline/PhoneEdit";
import { EditDataContext, sceneTitle, useEditData } from "../../components/timeline/editShots";
import { blockKind, blockLabel } from "../../lib/blockKind";
import "../../styles/qs-edit.css";
import { setStageAnchor } from "../../lib/stageAnchor";
import ModalShell from "../../components/modals/ModalShell";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { emitTimelineNote } from "../../lib/timelineSignals";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { smpte, timelineFps } from "../../lib/timecode";
import { usePlaybackStore } from "../../stores/usePlaybackStore";
import { subscribeTables, useLiveQuery } from "../../hooks/useLiveQuery";
import { useTimelineKeys } from "../../hooks/useTimelineKeys";
import { storyboardsForEpisode } from "../../lib/db/director";
import { frameAtPlayhead } from "../../lib/playheadFrame";
import { extractAndSavePlayheadFrame } from "../../lib/frameExtractor";
import { queueTimelineRender, videoClips } from "../../lib/db/jobs";
import { resolveDefaults, saveProjectSettings, type ProjectSettings } from "../../lib/projectSettings";
import RenderSettingsModal from "../../components/modals/RenderSettingsModal";
import { normalizeOutput, type RenderOutput } from "../../lib/renderOutput";
import { normalizeChain, normalizePostOptions, type PostChain, type PostOptions }
  from "../../lib/postChain";
import { ensureLanes, ensureTimeline, syncBlocksToTimeline, timelinesForEpisode } from "../../lib/db/timeline";
import { rememberedCut } from "../../lib/timelineCuts";
import { supabase } from "../../lib/supabase";
import type { Episode } from "../../lib/db/types";


/** SMPTE at the open cut's own rate: a cut is made on a frame, and tenths of
 *  a second (the old readout) named 2.4 of them at once. Read at call time,
 *  so the per-tick write below costs a property read and nothing else. */
function fmtTc(ms: number) {
  return smpte(ms, timelineFps(useTimelineStore.getState().timeline));
}
void fmtTc;

/** 3:11.0 — the cut's length beside the playhead, in the design's own form. */
function fmtShort(ms: number) {
  const s = Math.max(0, ms) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
}

/* ═══════════════════════════════════════════════════════ timeline view ══ */
function TimelineView({ episode, projectId }: { episode: Episode; projectId: string }) {
  const ws = useWorkspaceStore();
  const store = useTimelineStore();
  const playing = usePlaybackStore((s) => s.playing);
  const toggle = usePlaybackStore((s) => s.toggle);
  const seek = usePlaybackStore((s) => s.seek);
  const onTick = usePlaybackStore((s) => s.onTick);
  /** The J/L shuttle's speed — changes on a keypress, never per tick. */
  const shuttle = usePlaybackStore((s) => (s.playing ? s.rate : 1));
  const tcRef = useRef<HTMLSpanElement>(null);
  // React hands the ref callback null on unmount, which is exactly the
  // "stage is gone -> go pip" signal. Doing it in an effect cleanup instead
  // races StrictMode's double-invoke and can null the anchor after the real
  // element attached, leaving the stage empty.
  const stageRef = React.useCallback((el: HTMLDivElement | null) => setStageAnchor(el), []);

  // Timecode via ref, PlayerDock-style. `setTc(ms)` here re-rendered this
  // whole view — WsTimeline's lanes, the takes strip, the inspector — at
  // 60fps for the length of every playback, which starved the decoders the
  // player was trying to feed (the "playback is choppy" main-thread half).
  useEffect(() => onTick((ms) => {
    const el = tcRef.current;
    if (!el) return;
    // The design's form, 0:08.6 — the frame-accurate SMPTE lives on the
    // ruler when it is zoomed onto frames, and in the frame card of a trim.
    const s = fmtShort(ms);
    if (el.textContent !== s) el.textContent = s;
  }), [onTick]);
  const { sbId } = useEpisodeCut(episode);
  const tlId = store.timeline?.id;

  const selected = store.clips.find((c) => c.id === store.selectedClipId) ?? null;
  // The lane whose rack is open, if any. The store keeps this and the clip
  // selection mutually exclusive, so the rail only ever shows one of them.
  const selectedTrack = store.tracks.find((t) => t.id === store.selectedTrackId) ?? null;
  const tl = store.timeline;
  // The Render button OPENS the settings rather than firing. It used to queue
  // immediately with a payload of nothing but a timeline id, so the delivery
  // format was whatever render.py hardcoded and the post chain could only be
  // seen by opening a different screen. `null` = closed.
  const [renderOpen, setRenderOpen] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [settings, setSettings] = useState<ProjectSettings | null>(null);

  // Loaded on OPEN, not on mount: it is one row, it is only needed when the
  // modal is up, and reading it fresh each time is what makes a change made in
  // Project Settings show here without a reload. The modal OPENS first, though
  // — gating the open on the fetch made Render a button that did nothing on
  // screen for a round trip.
  const openRender = React.useCallback(() => {
    if (!tl) return;
    setSettings(null);
    setRenderOpen(true);
    void (async () => {
      const { data } = await supabase.from("projects").select("settings").eq("id", projectId).single();
      setSettings((data?.settings ?? {}) as ProjectSettings);
    })();
  }, [tl, projectId]);

  const startRender = React.useCallback((output: RenderOutput, chain: PostChain,
                                        postRef: string | null,
                                        postRefMode: "source" | "asset",
                                        postOptions: PostOptions,
                                        postRefStrength: number, stems = false) => {
    if (!tl) return;
    setRendering(true);
    void (async () => {
      try {
        // Persist BEFORE queueing. The worker reads the chain off the project
        // row itself (that is how a clip inherits one), so a render queued
        // against a chain that was never written would apply the old default —
        // the settings would look applied and the file would disagree.
        await saveProjectSettings(projectId, {
          render_output: output, post: chain, post_ref_asset_id: postRef,
          post_ref_mode: postRefMode, post_ref_strength: postRefStrength,
          ...postOptions,
        });
        await queueTimelineRender({
          timelineId: tl.id, clips: videoClips(store.tracks, store.clips),
          projectId, episodeId: episode.id, output, projectChain: chain,
          stems,
        });
        setRenderOpen(false);
      } finally {
        setRendering(false);
      }
    })();
  }, [tl, store.tracks, store.clips, projectId, episode.id]);

  // GRAB THE FRAME ON SCREEN, into the library.
  //
  // The pixels are NOT read off the player's own <video>: those elements
  // deliberately carry no `crossOrigin` (the B2 CDN serves media with no ACAO
  // and a CORS-mode media fetch that gets none fails outright as a black
  // frame), so the canvas they would be drawn into is tainted and `toBlob`
  // throws. The frame is re-extracted through the proxy instead, with the
  // clip's own ops applied — see lib/frameExtractor.ts.
  const [grabbing, setGrabbing] = useState(false);
  const grabFrame = React.useCallback(() => {
    // READ AT CLICK TIME. The playhead deliberately does not re-render this
    // component — the readouts are refs on a 10Hz tick — so anything about
    // the current instant computed in the body is a seek or two out of date,
    // and the button would grab a frame from wherever the last render left it.
    const ms = usePlaybackStore.getState().nowMs();
    const st = useTimelineStore.getState();
    const hit = frameAtPlayhead(st.tracks, st.clips, ms);
    if (!hit) {
      emitTimelineNote(`Nothing on the video lanes at ${fmtTc(ms)} — no frame to grab.`);
      return;
    }
    setGrabbing(true);
    void (async () => {
      try {
        const saved = await extractAndSavePlayheadFrame(
          hit.clip, st.assets.get(hit.clip.asset_id), hit.srcMs, ms);
        emitTimelineNote(
          `Frame at ${fmtTc(ms)} saved to the library (${saved.b2_key.split("/").pop()}).`
          // Two honest caveats rather than a picture that quietly differs from
          // the stage: a still has one frame whatever the playhead says, and a
          // cross-fade is a blend of two layers that this grabs the top of.
          + (hit.midTransition
              ? " That instant is mid-transition — the incoming clip was grabbed, not the blend."
              : ""));
      } catch (err) {
        console.error("Grab frame failed", err);
        emitTimelineNote(`Couldn't grab that frame: ${(err as Error)?.message ?? err}`);
      } finally {
        setGrabbing(false);
      }
    })();
  }, []);

  useTimelineKeys(useMemo(() => ({ onRender: openRender }), [openRender]));
  // The top bar's Export button (Edit mode's primary action) opens the same
  // render dialog the R key does.
  useEffect(() => {
    const on = () => openRender();
    window.addEventListener("qamba:open-render", on);
    return () => window.removeEventListener("qamba:open-render", on);
  }, [openRender]);
  const fps = tl?.fps ?? 24;
  void fps;

  const editData = useEditData(episode.id);
  const phone = useIsPhone();
  const totalTcRef = useRef<HTMLSpanElement>(null);
  // The stage takes the CUT's own shape — a block renders 1280x704, which is
  // not 16:9, and a 16:9 box letterboxed it inside the box it was drawn in.
  const aspect = tl?.width && tl?.height ? `${tl.width} / ${tl.height}` : "16 / 9";
  useEffect(() => usePlaybackStore.subscribe((st, prev) => {
    if (st.durationMs === prev.durationMs) return;
    const el = totalTcRef.current;
    if (el) el.textContent = fmtShort(st.durationMs);
  }), []);

  const block = selected?.block_id
    ? editData.shots?.blocks.find((b) => b.id === selected.block_id) ?? null : null;
  const scene = block ? editData.plan?.sceneById.get(block.scene_ids?.[0] ?? "") ?? null : null;
  const takeNo = useEditUi((s) => (s.takeNo && s.takeNo.clipId === selected?.id ? s.takeNo.n : 0));
  /** "Borrowed sky, shot 6, take 2" — the shot counted within its scene, as
   *  the storyboard panel numbers it. */
  const shotN = block && editData.shots
    ? editData.shots.blocks.filter((b) => (b.scene_ids?.[0] ?? null) === (block.scene_ids?.[0] ?? null)
        && b.idx <= block.idx).length : 0;
  const where = selected
    ? (block ? `${sceneTitle(scene)}, ${blockKind(block) === "plan" ? `shot ${shotN}` : blockLabel(blockKind(block), block.idx).toLowerCase()}${takeNo ? `, take ${takeNo}` : ""}`
             : selected.label ?? "Clip")
    : tl ? `${tl.name || "Main cut"}, ${store.clips.length} clip${store.clips.length === 1 ? "" : "s"}` : "";

  const fullscreen = () =>
    /* the stage is an empty anchor — the media lives in the shell-level dock
       positioned over it */
    document.querySelector<HTMLElement>(".ws-playerdock")?.requestFullscreen?.();

  const transport = (
    <div className="qs-transport">
      <button className="qs-playbtn" onClick={toggle} aria-label={playing ? "Pause" : "Play"}
              title={(playing ? "Pause" : "Play") + " (Space). J/K/L shuttle, Home and End jump to the ends."}>
        {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
      </button>
      <span className="qs-tc mono num">
        <span ref={tcRef}>{fmtShort(usePlaybackStore.getState().nowMs())}</span>
        <span className="d"> / <span ref={totalTcRef}>{fmtShort(usePlaybackStore.getState().durationMs)}</span></span>
        {shuttle !== 1 && (
          <b className="ws-shuttle" title="J/L shuttle — K or Space to stop">
            {shuttle < 0 ? "◀◀" : "▶▶"} {Math.abs(shuttle)}×
          </b>
        )}
      </span>
      <span className="qs-spacer" />
      <span className="qs-where" title={where}>{where}</span>
      <span className="qs-ttools">
        <Dropdown width={250} align="right"
          trigger={({ open, toggle }) => (
            <button className={"qs-tbtn" + (open ? " on" : "")} onClick={toggle} aria-haspopup="menu"
                    aria-expanded={open} aria-label="More viewer tools" title="More">
              {grabbing ? <Loader2 size={16} className="ns-spin" /> : <MoreHorizontal size={17} />}
            </button>
          )}>
          {(close) => (
            <div role="menu" aria-label="Viewer">
              {/* PAUSED ONLY, and disabled rather than hidden: while playing
                  "the frame you are looking at" is a moving target. */}
              <button role="menuitem" className="ws-menu-row" disabled={playing || grabbing}
                      title={playing ? "Pause to save the frame you're looking at" : undefined}
                      onClick={() => { close(); grabFrame(); }}>
                <Camera size={14} aria-hidden /> <span>Save this frame to the library</span>
              </button>
              {selected && (
                <button role="menuitemcheckbox" aria-checked={ws.takesOpen}
                        className={"ws-menu-row" + (ws.takesOpen ? " on" : "")}
                        onClick={() => { close(); ws.toggle("takesOpen"); }}>
                  <Clapperboard size={14} aria-hidden /> <span>Show the takes bar</span>
                </button>
              )}
              <button role="menuitemcheckbox" aria-checked={ws.pipOn}
                      className={"ws-menu-row" + (ws.pipOn ? " on" : "")}
                      onClick={() => { close(); ws.toggle("pipOn"); }}>
                <PictureInPicture2 size={14} aria-hidden /> <span>Keep playing in a corner when I leave</span>
              </button>
              {!phone && (
                <>
                  <button role="menuitemcheckbox" aria-checked={ws.panelOpen}
                          className={"ws-menu-row" + (ws.panelOpen ? " on" : "")}
                          onClick={() => { close(); ws.toggle("panelOpen"); }}>
                    <PanelLeft size={14} aria-hidden /> <span>Show the storyboard panel</span>
                  </button>
                  <button role="menuitemcheckbox" aria-checked={ws.inspOpen}
                          className={"ws-menu-row" + (ws.inspOpen ? " on" : "")}
                          onClick={() => { close(); ws.toggle("inspOpen"); }}>
                    <PanelRight size={14} aria-hidden /> <span>Show the inspector</span>
                  </button>
                </>
              )}
            </div>
          )}
        </Dropdown>
        <button className="qs-tbtn" aria-label="Full screen" title="Full screen" onClick={fullscreen}>
          <Maximize2 size={17} />
        </button>
      </span>
    </div>
  );

  return (
    <EditDataContext.Provider value={editData}>
      <div className={"qs-edit qs-editor" + (phone ? " is-phone" : "")}>
        <div className="qs-edtop">
          {!phone && ws.panelOpen && <EditLeftPanel episode={episode} projectId={projectId} />}
          <section className="qs-viewer" aria-label="Viewer">
            <div className="qs-stagebox">
              {/* An empty box: the shell-level PlayerDock positions itself over
                  this rect, so navigating away never unmounts the <video>. */}
              <div className="ws-stage qs-stage" ref={stageRef} style={{ aspectRatio: aspect }} />
            </div>
            {!phone && selected && ws.takesOpen && (
              <div className="qs-takeswrap"><TakesStrip clip={selected} /></div>
            )}
            {!phone && transport}
          </section>
          {!phone && ws.inspOpen && (
            <InspectorRail clip={selected} track={selectedTrack} projectId={projectId} />
          )}
        </div>
        {phone && (
          <PhoneEditChrome episode={episode} projectId={projectId} transport={transport} selected={selected} />
        )}

        <WsTimeline onRender={openRender} phone={phone} />
        {phone && <PhoneEditBar episode={episode} projectId={projectId} selected={selected} />}
        <AddSoundPopover projectId={projectId} />
      </div>
      {renderOpen && tl && settings === null && (
        // The settings row is still in flight. RenderSettingsModal seeds its
        // state from props with lazy initializers, so it must not mount until
        // the real values exist — this frame keeps the click visible meanwhile.
        <ModalShell width={620} z={94} onClose={() => setRenderOpen(false)}
                    icon={<Clapperboard size={16} />} title="Render"
                    loading loadingLabel="Loading render settings…" />
      )}
      {renderOpen && tl && settings !== null && (
        <RenderSettingsModal
          timeline={{ width: tl.width, height: tl.height, fps: tl.fps }}
          clips={videoClips(store.tracks, store.clips)}
          output={normalizeOutput(resolveDefaults(settings).render_output)}
          projectChain={normalizeChain(settings?.post) ?? {}}
          postRefAssetId={settings?.post_ref_asset_id ?? null}
          postRefMode={settings?.post_ref_mode === "asset" ? "asset" : "source"}
          postOptions={normalizePostOptions(settings)}
          projectId={projectId}
          busy={rendering}
          onRender={startRender}
          onClose={() => setRenderOpen(false)}
        />
      )}
    </EditDataContext.Provider>
  );
}

export default TimelineView;
