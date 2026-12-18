import React, { useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";

interface VideoPreviewThumbProps {
  src?: string;
  className?: string;
  style?: React.CSSProperties;
  onLoadedMetadata?: (e: React.SyntheticEvent<HTMLVideoElement>) => void;
  overlayBadge?: React.ReactNode;
  /** The centred play mark. Off where the tile is a picture first and a
   *  preview second (the storyboard's shots), so the board reads at rest. */
  overlay?: boolean;
  /** Preview only this window of the file, in seconds: the poster is its
   *  first frame and a hover plays it on a loop. A storyboard shot is a slice
   *  of its block's take, and previewing the whole take on every shot of it
   *  shows the wrong shot for most of the loop. */
  startSec?: number;
  endSec?: number;
}

export default function VideoPreviewThumb({
  src,
  className,
  style,
  onLoadedMetadata,
  overlayBadge,
  overlay = true,
  startSec,
  endSec,
}: VideoPreviewThumbProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  // The <video> mounts only once the card is NEAR the viewport, latched. The
  // library's first page is 160 cards, and mounting every one as a live
  // preload="metadata" element meant 160 concurrent range requests — and 160
  // decoder slots — before anything was on screen. An off-screen card is a box
  // until you scroll within ~300px of it; a hover before that (possible only
  // in the first instant) simply starts the load.
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || near) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const io = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setNear(true);
    }, { rootMargin: "300px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);

  /** Where a windowed preview rests: a hair into its first frame, inside the
   *  file whatever the window says (a take can be shorter than its plan). */
  const restAt = (v: HTMLVideoElement) => {
    if (startSec == null) return v.duration > 0.1 ? 0.1 : 0;
    const d = v.duration || 0;
    return d ? Math.min(Math.max(0, startSec + 0.04), Math.max(0, d - 0.05)) : startSec;
  };

  const handlePointerEnter = () => {
    setNear(true);
    const v = videoRef.current;
    if (v) {
      if (startSec != null && v.readyState >= 1) v.currentTime = restAt(v);
      v.play().catch(() => {});
    }
  };

  const handlePointerLeave = () => {
    const v = videoRef.current;
    if (v) {
      v.pause();
      if (v.readyState >= 1) v.currentTime = restAt(v);
    }
  };

  const handleLoadedMetadata = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    if (v.duration && (v.currentTime === 0 || startSec != null)) {
      v.currentTime = startSec != null ? restAt(v) : Math.min(0.1, v.duration * 0.1);
    }
    if (onLoadedMetadata) {
      onLoadedMetadata(e);
    }
  };

  // A windowed preview loops its own slice rather than the whole file.
  const handleTimeUpdate = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    if (endSec == null || startSec == null) return;
    const v = e.currentTarget;
    if (v.currentTime >= endSec - 0.02) v.currentTime = restAt(v);
  };

  return (
    <div
      ref={wrapRef}
      className={`video-preview-thumb-wrap ${className ?? ""}`}
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        overflow: "hidden",
        ...style,
      }}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      {near && (
        <video
          ref={videoRef}
          src={src}
          muted
          loop
          playsInline
          preload="metadata"
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onLoadedMetadata={handleLoadedMetadata}
          onTimeUpdate={endSec != null ? handleTimeUpdate : undefined}
          style={{
            width: "100%",
            height: "100%",
            objectFit: "cover",
            display: "block",
          }}
        />
      )}
      {overlay && (
        <div className={`video-play-overlay ${isPlaying ? "playing" : ""}`}>
          <span className="video-play-btn">
            <Play size={15} fill="currentColor" style={{ marginLeft: 2 }} />
          </span>
        </div>
      )}
      {overlayBadge}
    </div>
  );
}
