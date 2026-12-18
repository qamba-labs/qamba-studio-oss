// Chat mode's "Watch the cut": the episode's cut, played full-size, with no
// editing around it. It is the same cut Edit mode opens (useEpisodeCut) played
// through the same PreviewPlayer — PlayerDock anchors itself over this stage —
// so a change made in either mode is what the other one plays.
import React, { useCallback, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { Maximize2, Pause, Play, ListVideo } from "lucide-react";
import { useEpisodeCut } from "./useEpisodeCut";
import { setStageAnchor } from "../../lib/stageAnchor";
import { usePlaybackStore } from "../../stores/usePlaybackStore";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { smpte, timelineFps } from "../../lib/timecode";
import type { Episode } from "../../lib/db/types";

const fmt = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};

export default function WatchView({ episode, projectId }: { episode: Episode; projectId: string }) {
  const nav = useNavigate();
  useEpisodeCut(episode);
  const playing = usePlaybackStore((s) => s.playing);
  const toggle = usePlaybackStore((s) => s.toggle);
  const seek = usePlaybackStore((s) => s.seek);
  const onTick = usePlaybackStore((s) => s.onTick);
  const durationMs = usePlaybackStore((s) => s.durationMs);
  const clipCount = useTimelineStore((s) => s.clips.length);
  const cutName = useTimelineStore((s) => s.timeline?.name ?? "Main cut");
  const loaded = useTimelineStore((s) => s.timeline?.episode_id === episode.id);
  const stageRef = useCallback((el: HTMLDivElement | null) => setStageAnchor(el), []);
  const tcRef = useRef<HTMLSpanElement>(null);
  const fillRef = useRef<HTMLSpanElement>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => onTick((ms) => {
    if (tcRef.current) {
      const s = fmt(ms);
      if (tcRef.current.textContent !== s) tcRef.current.textContent = s;
    }
    if (fillRef.current && durationMs > 0) {
      fillRef.current.style.transform = `scaleX(${Math.min(1, ms / durationMs)})`;
    }
  }), [onTick, durationMs]);

  // Scrubbing: a press seeks, a drag keeps seeking, the pointer is captured so
  // a release outside the bar still ends it.
  const seekAt = (clientX: number) => {
    const r = barRef.current?.getBoundingClientRect();
    if (!r || durationMs <= 0) return;
    seek(Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * durationMs);
  };

  const empty = loaded && clipCount === 0;
  return (
    <div className="qs-watch">
      <div className="qs-watch-stagewrap">
        {empty ? (
          <div className="qs-watch-empty">
            <p className="serif">Nothing is on the cut yet.</p>
            <span>Rendered shots land here as they finish. Ask the director to render the storyboard, or open the editor to place clips yourself.</span>
          </div>
        ) : (
          <div className="qs-watch-stage" ref={stageRef} />
        )}
      </div>
      <div className="qs-watch-bar">
        <button className="qs-watch-play" aria-label={playing ? "Pause" : "Play"} onClick={toggle} disabled={empty}>
          {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" style={{ marginLeft: 2 }} />}
        </button>
        <span className="mono num qs-watch-tc">
          <span ref={tcRef}>0:00.0</span><span className="d"> / {fmt(durationMs)}</span>
        </span>
        <div className="qs-watch-scrub" ref={barRef} role="slider" aria-label="Position in the cut"
             aria-valuemin={0} aria-valuemax={Math.round(durationMs / 1000)} tabIndex={0}
             onPointerDown={(e) => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); seekAt(e.clientX); }}
             onPointerMove={(e) => { if (e.buttons === 1) seekAt(e.clientX); }}
             onKeyDown={(e) => {
               const now = usePlaybackStore.getState().nowMs();
               if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); seek(Math.min(durationMs, now + 5000)); }
               if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); seek(Math.max(0, now - 5000)); }
             }}>
          <span className="track"><span className="fill" ref={fillRef} /></span>
        </div>
        <span className="qs-watch-name">{cutName}</span>
        <button className="ws-ghost" onClick={() => nav(`/project/${projectId}/ep/${episode.id}/timeline`)}>
          <ListVideo size={15} />Open in Edit
        </button>
        <button className="ws-icobtn" aria-label="Full screen"
                onClick={() => document.querySelector<HTMLElement>(".ws-playerdock")?.requestFullscreen?.()}>
          <Maximize2 size={15} />
        </button>
      </div>
    </div>
  );
}
