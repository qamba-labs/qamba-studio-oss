// The FLF patch's range picker: bracket any span of the take, see the frame
// at each end, see what really gets regenerated, then queue it. The rules
// live in lib/patchRange.ts; this owns the pointer and the previews.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Scissors } from "lucide-react";
import ModalShell from "../modals/ModalShell";
import { enqueueJob } from "../../lib/db/jobs";
import { mediaUrl, supabase } from "../../lib/supabase";
import { loadAssetsByIds } from "../../lib/db/assets";
import { aimVideoAt } from "../../lib/frameExtractor";
import { frameMs } from "../../lib/clipFrames";
import { quantizeMs, smpte } from "../../lib/timecode";
import {
  clipWindow, defaultPatchRange, fitRange, regeneratedRange, widenNote, type PatchRange,
} from "../../lib/patchRange";
import type { Asset, Clip } from "../../lib/db/types";

/** A paused element parked on one instant of the take — the raw frame, since
 *  the worker extracts its anchors from the take file itself. */
function TakeFrame({ url, atMs, label, guardSec, fps }: {
  url: string; atMs: number; label: string; guardSec: number; fps: number;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    // A seek in flight cannot be redirected; aimVideoAt re-aims on `seeked`,
    // so a fast drag lands on the latest target rather than freezing.
    void aimVideoAt(v, atMs / 1000, { endGuardSec: guardSec }).catch(() => {});
  }, [atMs, url, guardSec]);
  return (
    <figure className="prm-frame">
      <video ref={ref} src={url} preload="auto" muted playsInline aria-label={label} />
      <figcaption><span>{label}</span><b className="mono">{smpte(atMs, fps)}</b></figcaption>
    </figure>
  );
}

export default function PatchRangeModal({ blockId, takeId, clip, asset: clipAsset, onClose, onQueued }: {
  blockId: string;
  /** The take the patch cuts — the block's own. */
  takeId: string;
  clip: Clip;
  /** The clip's media: the take's, unless this copy is pinned to another. */
  asset: Asset | undefined;
  onClose: () => void;
  onQueued?: () => void;
}) {
  // A copy pinned to another take (`clips.take_id`) is not showing the take
  // the patch cuts, so its media is the wrong picture to bracket on — look the
  // take's own up. The ordinary case is the clip's asset and costs nothing.
  const pinnedElsewhere = !!clip.take_id && clip.take_id !== takeId;
  const [asset, setAsset] = useState<Asset | undefined>(pinnedElsewhere ? undefined : clipAsset);
  useEffect(() => {
    if (!pinnedElsewhere) return;
    let live = true;
    void (async () => {
      const { data } = await supabase.from("block_takes").select("asset_id").eq("id", takeId).maybeSingle();
      const id = (data as { asset_id?: string } | null)?.asset_id;
      if (!id) return;
      const a = (await loadAssetsByIds([id])).get(id);
      if (live && a) setAsset(a);
    })().catch(() => {});
    return () => { live = false; };
  }, [pinnedElsewhere, takeId]);
  const takeMs = Math.max(0, asset?.duration_ms ?? clip.out_ms ?? clip.duration_ms ?? 0);
  const fps = asset?.fps && asset.fps > 0 ? asset.fps : 24;
  const frame = frameMs(asset);
  const [range, setRange] = useState<PatchRange>(() => defaultPatchRange(clip, takeMs));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const track = useRef<HTMLDivElement>(null);
  const url = asset ? mediaUrl(asset.b2_key) ?? null : null;
  const onCut = clipWindow(clip, takeMs);
  const regen = regeneratedRange(range, takeMs);
  const note = widenNote(range, takeMs);
  const pct = (ms: number) => (takeMs > 0 ? (ms / takeMs) * 100 : 0);

  /** Drag one end, or the whole bracket, in take time; frame-quantised. */
  const startDrag = (e: React.PointerEvent, which: "in" | "out" | "both" | "track") => {
    e.preventDefault();
    e.stopPropagation();
    const el = track.current;
    if (!el || takeMs <= 0) return;
    const r = el.getBoundingClientRect();
    const at = (x: number) => quantizeMs(Math.min(1, Math.max(0, (x - r.left) / r.width)) * takeMs, fps);
    const start = range;
    const x0 = e.clientX;
    let mode = which;
    if (which === "track") {
      // A press on empty track moves the NEARER end there, then keeps dragging it.
      const t = at(e.clientX);
      mode = Math.abs(t - start.in_ms) <= Math.abs(t - start.out_ms) ? "in" : "out";
      setRange(fitRange(mode === "in" ? { ...start, in_ms: t } : { ...start, out_ms: t }, takeMs, mode));
    }
    const move = (ev: PointerEvent) => {
      if (ev.buttons === 0) { up(); return; }
      if (mode === "both") {
        const d = quantizeMs(((ev.clientX - x0) / r.width) * takeMs, fps);
        setRange(fitRange({ in_ms: start.in_ms + d, out_ms: start.out_ms + d }, takeMs, "both"));
      } else {
        const t = at(ev.clientX);
        setRange((cur) => fitRange(mode === "in" ? { ...cur, in_ms: t } : { ...cur, out_ms: t }, takeMs, mode as "in" | "out"));
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  /** Arrow keys on a focused handle nudge it a frame (shift: a second). */
  const nudge = (e: React.KeyboardEvent, which: "in" | "out") => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    e.stopPropagation();
    const d = (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 1000 : frame);
    setRange((cur) => fitRange(which === "in" ? { ...cur, in_ms: cur.in_ms + d } : { ...cur, out_ms: cur.out_ms + d },
                               takeMs, which));
  };

  const queue = async () => {
    setBusy(true);
    setErr(null);
    try {
      await enqueueJob({
        kind: "patch_flf", lane: "gpu", priority: 10,
        payload: {
          block_id: blockId, take_id: takeId, in_ms: range.in_ms, out_ms: range.out_ms,
          label: `patch ${smpte(range.in_ms, fps)}–${smpte(range.out_ms, fps)}`,
        },
      });
      onQueued?.();
      onClose();
    } catch (x) {
      setErr((x as Error)?.message ?? String(x));
      setBusy(false);
    }
  };

  // Escape closes; the timeline's own keys must not act while this is up.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);

  const span = range.out_ms - range.in_ms;
  return createPortal(
    <ModalShell
      icon={<Scissors size={15} />}
      title="Patch a range"
      context={`${smpte(range.in_ms, fps)} – ${smpte(range.out_ms, fps)} · ${(span / 1000).toFixed(2)}s of the take`}
      width={620}
      onClose={onClose}
      footer={
        <>
          <button className="ws-ghost" onClick={onClose}>Cancel</button>
          <button className="ws-primary" disabled={busy || !url || takeMs <= 0} onClick={() => void queue()}>
            <Scissors size={13} />{busy ? "Queueing…" : "Patch this range"}
          </button>
        </>
      }
    >
      <div className="ws-modal-body prm" data-keys="own">
        <p className="prm-lede">
          Bracket the span that is wrong. It is regenerated between the take&rsquo;s own frames at
          its edges and spliced back into the take — the rest of the shot is untouched.
        </p>
        {url ? (
          <div className="prm-frames">
            <TakeFrame url={url} atMs={range.in_ms} label="Opens on" guardSec={frame / 2000} fps={fps} />
            <TakeFrame url={url} atMs={Math.max(range.in_ms, range.out_ms - frame)} label="Closes on"
                       guardSec={frame / 2000} fps={fps} />
          </div>
        ) : (
          <p className="prm-none">This take has no media to show.</p>
        )}
        <div className="prm-track" ref={track} onPointerDown={(e) => startDrag(e, "track")}>
          {!pinnedElsewhere && (
            <div className="prm-cut" style={{ left: `${pct(onCut.in_ms)}%`, width: `${pct(onCut.out_ms - onCut.in_ms)}%` }}
                 title="The part of the take this clip shows on the cut" />
          )}
          {note && (
            <div className="prm-regen" style={{ left: `${pct(regen.in_ms)}%`, width: `${pct(regen.out_ms - regen.in_ms)}%` }} />
          )}
          <div className="prm-sel" style={{ left: `${pct(range.in_ms)}%`, width: `${pct(span)}%` }}
               onPointerDown={(e) => startDrag(e, "both")}>
            <button type="button" className="prm-h l" aria-label="Patch start"
                    onPointerDown={(e) => startDrag(e, "in")} onKeyDown={(e) => nudge(e, "in")} />
            <button type="button" className="prm-h r" aria-label="Patch end"
                    onPointerDown={(e) => startDrag(e, "out")} onKeyDown={(e) => nudge(e, "out")} />
          </div>
        </div>
        <div className="prm-scale mono">
          <span>{smpte(0, fps)}</span>
          <span className="prm-cutlbl">
            {pinnedElsewhere
              ? "this copy plays another take — the block's own is shown"
              : `on the cut: ${smpte(onCut.in_ms, fps)}–${smpte(onCut.out_ms, fps)}`}
          </span>
          <span>{smpte(takeMs, fps)}</span>
        </div>
        {note && <p className="prm-note">{note}</p>}
        {err && <p className="prm-err">Couldn&rsquo;t queue the patch: {err}</p>}
      </div>
    </ModalShell>,
    document.body,
  );
}
