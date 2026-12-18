// The takes bar: a floating glass bar under the stage showing every take of
// the selected block. Hovering a take thumbnail raises the floating video
// preview — the popover moved here from the timeline clips, where it was the
// primary affordance; on the timeline a click now just selects.
//
// Edit mode's design draws it as ONE row: "Takes", the thumbnails (the one in
// the cut outlined in the accent, a take its review failed faded), a sentence
// saying which take is in the cut, then Retake / Compare / Edit this take.
// Everything the old strip offered beyond those three — assemble the best of
// several, pick from the library, upload a file, hide the bar — is in the
// bar's own "More" menu, and dropping a file or a library card on the bar
// still adds it as a take.
import React, { useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle, Columns2, FolderOpen, Loader2, MoreHorizontal, Pencil, RefreshCw, Scissors, Upload, X,
} from "lucide-react";
import Dropdown from "../ui/Dropdown";
import { useEditUi } from "../timeline/editUiStore";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { supabase } from "../../lib/supabase";
import { assetUrl } from "../../lib/db/assets";
import { addTakeToBlock, uploadAndAddTake } from "../../lib/db/director";
import { loadClipJobs, retryJob, type ClipJob } from "../../lib/db/jobs";
import { blockKind, blockLabel } from "../../lib/blockKind";
import JobPreview from "./JobPreview";
import type { Asset, BlockTake, Clip, GenerationBlock } from "../../lib/db/types";

interface Hover { id: string; rect: DOMRect; assetId: string; label: string }

/** Hide the strip and hand its height back to the stage. The way BACK is the
 *  clapperboard toggle in the stage tools (Workspace), which is only offered
 *  while a clip is selected — the same shape as the inspector's X and its
 *  reopen button, rather than a second kind of affordance to learn. */
function CloseTakes() {
  const ws = useWorkspaceStore();
  return (
    <button className="qs-tkbtn ico" title="Hide the takes bar — the clapperboard beside the timecode brings it back"
            aria-label="Hide takes" onClick={() => ws.set("takesOpen", false)}>
      <X size={14} />
    </button>
  );
}

/**
 * What the strip shows for a clip with NO BLOCK — which every clip the
 * timeline's own generate actions make is: extend, chain and add-after each
 * park an extracted still on the lane and aim a `clip_gen` at it by
 * `payload.target.clip_id`, and none of that involves a `generation_blocks`
 * row. So for the whole of a render the panel said "imported media, no
 * generation takes" over a held picture — true of the row, and the opposite of
 * what was happening.
 *
 * Three states worth distinguishing, and the third is the one that had no
 * surface at all: in flight (with the live sampler frame, the same one the
 * queue popover shows), FAILED — a chain that dies otherwise leaves a still on
 * the lane forever with nothing to say why — and genuinely-just-media.
 *
 * The finished state deliberately has no row here: `_attach_to_clip` repoints
 * the clip before it marks the job done, so the strip is already looking at
 * the take.
 */
function ClipRenders({ clip }: { clip: Clip }) {
  const tl = useTimelineStore();
  const [retrying, setRetrying] = useState(false);
  const projectId = tl.assets.get(clip.asset_id)?.project_id ?? null;

  const { data: jobs, reload } = useLiveQuery(
    async () => loadClipJobs([clip.id], projectId),
    ["jobs"], [clip.id, projectId]
  );

  const live = (jobs ?? []).filter((j) => j.status === "queued" || j.status === "running");
  // Only the newest failure: a retried chain would otherwise stack a row per
  // attempt on a 124px strip.
  const failed = (jobs ?? []).find((j) => j.status === "error") ?? null;

  const retry = async (j: ClipJob) => {
    setRetrying(true);
    try { await retryJob(j.id); reload(); }
    catch (err) { console.error("Retry failed", err); }
    finally { setRetrying(false); }
  };

  if (!live.length && !failed) {
    return (
      <div className="qs-takesbar" role="group" aria-label="Takes">
        <span className="say">
          {`${clip.label ?? "This clip"} is media you placed, so it has no takes. `
            + "Right-click it and choose Save as its own shot to give it some."}
        </span>
        <CloseTakes />
      </div>
    );
  }

  return (
    <div className="qs-takesbar" role="group" aria-label={`Renders of ${clip.label ?? "this clip"}`}>
      <span className="lbl">Takes</span>
      {live.map((j) => (
        <span key={j.id} className="qs-take live"
              title={j.progress_note ?? (j.status === "queued" ? "Waiting for a worker" : "Rendering")}>
          <span className="th"><JobPreview job={j} /></span>
          <span className="n acc">
            {j.cancel_requested ? "…" : j.status === "queued" ? "Q" : `${Math.round((j.progress || 0) * 100)}%`}
          </span>
        </span>
      ))}
      {failed && (
        <span className="qs-take fail" title={failed.error_msg ?? "The render failed"}>
          <span className="th"><AlertTriangle size={16} aria-hidden /></span>
        </span>
      )}
      <span className="say">
        {live.length
          ? (live[0].status === "queued" ? "Waiting for a worker. The clip holds a still until it lands."
            : `Rendering, ${Math.round((live[0].progress || 0) * 100)}%. The clip holds a still until it lands.`)
          : `The render failed${failed?.error_msg ? `: ${failed.error_msg.slice(0, 80)}` : "."}`}
      </span>
      {failed && !live.length && (
        <>
          <span className="sep" aria-hidden="true" />
          <button className="qs-tkbtn" disabled={retrying} onClick={() => void retry(failed)}>
            <RefreshCw size={14} aria-hidden /> {retrying ? "Retrying…" : "Try again"}
          </button>
        </>
      )}
      <CloseTakes />
    </div>
  );
}

export default function TakesStrip({ clip }: { clip: Clip | null }) {
  const ws = useWorkspaceStore();
  const tl = useTimelineStore();
  const [hover, setHover] = useState<Hover | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const open = (h: Omit<Hover, "rect">, el: HTMLElement) => {
    if (timer.current) clearTimeout(timer.current);
    const rect = el.getBoundingClientRect();
    timer.current = setTimeout(() => setHover({ ...h, rect }), 120);
  };
  const close = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setHover(null), 140);
  };
  const hold = () => { if (timer.current) clearTimeout(timer.current); };

  const handleUploadFiles = async (files: FileList | File[] | null) => {
    const list = Array.from(files ?? []).filter((f) => f.type.startsWith("video/") || f.type.startsWith("image/"));
    if (!list.length || !clip?.block_id) return;
    for (const file of list) {
      setUploadPct(0);
      try {
        await uploadAndAddTake({
          blockId: clip.block_id,
          file,
          clipId: clip.id,
          activate: true,
          onProgress: (p) => setUploadPct(p),
        });
        reload();
      } catch (err) {
        console.error("Upload take failed", err);
      } finally {
        setUploadPct(null);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (!clip?.block_id) return;
    const rawAssetData = e.dataTransfer.getData("application/x-qamba-asset");
    if (rawAssetData) {
      try {
        let assetId = rawAssetData;
        if (rawAssetData.startsWith("{")) {
          assetId = JSON.parse(rawAssetData).id;
        }
        if (assetId) {
          await addTakeToBlock({
            blockId: clip.block_id,
            assetId,
            activate: true,
            clipId: clip.id,
          });
          reload();
          return;
        }
      } catch (err) {
        console.error("Failed to add dropped asset as take", err);
      }
    }
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length) {
      await handleUploadFiles(files);
    }
  };

  const { data, reload } = useLiveQuery(
    async () => {
      if (!clip?.block_id) return null;
      const [{ data: block }, { data: takes }] = await Promise.all([
        supabase.from("generation_blocks").select("*").eq("id", clip.block_id).single(),
        supabase.from("block_takes").select("*").eq("block_id", clip.block_id).order("created_at"),
      ]);
      if (!block) return null;
      const b = block as GenerationBlock;
      const ids = (takes ?? []).map((t) => t.asset_id);
      const takeIds = (takes ?? []).map((t) => t.id);
      const [{ data: assets }, { data: reviews }] = await Promise.all([
        ids.length ? supabase.from("assets").select("*").in("id", ids) : Promise.resolve({ data: [] }),
        // The newest review per take: what fades a take the reviewer failed.
        takeIds.length
          ? supabase.from("take_reviews").select("take_id,verdict,created_at")
              .in("take_id", takeIds).order("created_at", { ascending: false })
          : Promise.resolve({ data: [] }),
      ]);
      const verdict = new Map<string, string>();
      for (const r of (reviews ?? []) as { take_id: string | null; verdict: string | null }[]) {
        if (r.take_id && !verdict.has(r.take_id) && r.verdict) verdict.set(r.take_id, r.verdict);
      }
      return {
        block: b,
        takes: (takes ?? []) as BlockTake[],
        assets: new Map(((assets ?? []) as Asset[]).map((a) => [a.id, a])),
        verdict,
      };
    },
    ["block_takes", "generation_blocks", "assets", "take_reviews"], [clip?.block_id]
  );

  // Publish which take is in the cut, for the transport's "shot 6, take 2".
  // Before the early returns: a hook may not sit behind one.
  const takeN = (() => {
    if (!clip || !data) return 0;
    const pl = clip.take_id ?? data.block.active_take_id;
    return data.takes.findIndex((t) => t.id === pl) + 1;
  })();
  React.useEffect(() => {
    if (!clip) return;
    const cur = useEditUi.getState().takeNo;
    if (cur?.clipId === clip.id && cur.n === takeN) return;
    useEditUi.setState({ takeNo: takeN ? { clipId: clip.id, n: takeN } : null });
  }, [takeN, clip]);

  // No selection, no panel. It used to render "Select a clip…" — 116px of
  // dead column on every project open, above a player that wanted the room.
  // The parent gates on this too; returning null keeps the rule true for any
  // other mount (the dev fixture).
  if (!clip) return null;
  // A clip with no block is not necessarily media somebody imported — see
  // ClipRenders. Every hook above has already run, so this branch is safe.
  if (!clip.block_id) return <ClipRenders clip={clip} />;
  if (!data) {
    return (
      <div className="qs-takesbar" role="status">
        <span className="lbl">Takes</span>
        <span className="say"><Loader2 size={13} className="ns-spin" aria-hidden /> Loading takes…</span>
        <CloseTakes />
      </div>
    );
  }

  const { block, takes } = data;

  // THE COPIES OF THIS BLOCK ON THE OPEN CUT. A block can be on a lane more
  // than once — ⌘D, a split, or dragging it from the shots rail again — and
  // the reason to put a shot down twice is to show two takes of it. Picture
  // clips only, the rule the sync and `exclusionsAfterStep` already state: a
  // detached audio half carries `block_id` too and is not a second copy of
  // the shot.
  const videoLanes = new Set(tl.tracks.filter((t) => t.kind === "video").map((t) => t.id));
  const otherCopies = tl.clips.filter(
    (c) => c.block_id === block.id && c.id !== clip.id && videoLanes.has(c.track_id));
  const many = otherCopies.length > 0;
  // What THIS clip plays, which is what the strip is about — it is shown for
  // the selected clip and reads its block off it. With no pin that is the
  // block's own take, i.e. identical to what this said before.
  const playing = clip.take_id ?? block.active_take_id;

  /** Make this the BLOCK's take: every copy that is following the block moves
   *  to it, the storyboard shows it, and a chained block anchors on it. It
   *  clears this clip's own pin, because a pin naming the take the block now
   *  uses says nothing and would quietly outlive the next change. */
  const activate = async (t: BlockTake) => {
    await supabase.from("block_takes").update({ state: "kept" }).eq("id", t.id);
    await supabase.from("generation_blocks")
      .update({ active_take_id: t.id, status: "generated" }).eq("id", block.id);
    tl.patchClip(clip.id, { asset_id: t.asset_id, take_id: null });
    reload();
  };

  /** Play this take on THIS COPY ONLY, leaving the block's own alone.
   *
   *  `take_id` is what survives the sync — repointing `asset_id` by itself
   *  lasts until the next take lands, the next re-render or the next reload,
   *  and then becomes the block's again with nothing saying so. That is the
   *  whole reason the column exists.
   *
   *  PICKING THE BLOCK'S OWN TAKE IS FOLLOWING THE BLOCK, and that is the way
   *  out of a pin — no control to add, because pinning a copy to the take the
   *  block is already on says nothing that "following it" does not, and the
   *  unpinned state is the one that keeps up when the block moves. The tile
   *  says which one that is ("· the block's"). */
  const useHere = async (t: BlockTake) => {
    await supabase.from("block_takes").update({ state: "kept" }).eq("id", t.id);
    const follows = t.id === block.active_take_id;
    tl.patchClip(clip.id, { asset_id: t.asset_id, take_id: follows ? null : t.id });
    reload();
  };


  const playingIdx = takes.findIndex((t) => t.id === playing);
  const say = playingIdx >= 0
    ? `Take ${playingIdx + 1} is in the cut${many && clip.take_id ? " on this copy" : ""}`
    : takes.length ? "No take in the cut yet" : "No takes yet";

  return (
    <div className={"qs-takesbar" + (dragOver ? " dragover" : "")} role="group"
         aria-label={`Takes of ${blockLabel(blockKind(block), block.idx)}`}
         onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
         onDragLeave={() => setDragOver(false)}
         onDrop={handleDrop}>
      <span className="lbl" title={`${blockLabel(blockKind(block), block.idx)} · ${takes.length} take${takes.length === 1 ? "" : "s"}`}>
        Takes
      </span>
      <span className="qs-takelist">
        {takes.map((t, i) => {
          const a = data.assets.get(t.asset_id);
          // THE LIT TILE IS WHAT THIS CLIP PLAYS, not what the block is on.
          const here = t.id === playing;
          const blockTake = t.id === block.active_take_id;
          const failedReview = data.verdict.get(t.id) === "retake" || t.state === "rejected";
          return (
            <button key={t.id}
                    className={"qs-take" + (here ? " on" : "") + (failedReview ? " fail" : "")}
                    aria-pressed={here}
                    aria-label={`Take ${i + 1}${here ? ", in the cut" : ""}${failedReview ? ", failed review" : ""}`}
                    onPointerEnter={(e) => a && open({ id: t.id, assetId: a.id, label: `Take ${i + 1}` }, e.currentTarget)}
                    onPointerLeave={close}
                    // With ONE copy on the cut, picking a take IS setting the
                    // block's. With several, the click acts on this copy.
                    onClick={() => { if (here) return; void (many ? useHere(t) : activate(t)); }}
                    onDoubleClick={() => ws.openModal({ kind: "takes", blockId: block.id })}
                    title={(here
                      ? (clip.take_id ? "This copy plays this take" : "In the cut")
                      : many ? "Click to play this take on this copy only — the other copies keep the block's"
                             : "Click to put this take in the cut")
                      + (t.kind !== "master" ? ` · ${t.kind}` : "")
                      + (blockTake && !here ? " · the block's take" : "")
                      + ". Double-click to compare."}>
              <span className="th">
                {a && (
                  <video src={assetUrl(a) ?? undefined} muted preload="metadata" playsInline
                         onLoadedMetadata={(e) => {
                           const v = e.currentTarget;
                           if (v.duration) v.currentTime = v.duration * 0.35;
                         }} />
                )}
              </span>
              <span className="n">{i + 1}</span>
            </button>
          );
        })}
        {block.status === "generating" && (
          <span className="qs-take live" title="A new take is rendering">
            <span className="th"><Loader2 size={15} className="ns-spin" aria-hidden /></span>
          </span>
        )}
        {uploadPct != null && (
          <span className="qs-take live" title="Uploading a take">
            <span className="th"><Loader2 size={15} className="ns-spin" aria-hidden /></span>
            <span className="n acc">{Math.round(uploadPct * 100)}%</span>
          </span>
        )}
      </span>
      <span className="say">{dragOver ? "Drop to add it as a take" : say}</span>
      <span className="sep" aria-hidden="true" />
      <button className="qs-tkbtn" onClick={() => ws.openModal({ kind: "prompt", blockId: block.id })}
              title="Render a new take, with notes if you like">
        <RefreshCw size={14} aria-hidden /> Retake
      </button>
      <button className="qs-tkbtn" onClick={() => ws.openModal({ kind: "takes", blockId: block.id })}
              title={takes.length > 1 ? "Compare the takes side by side, or cut the best parts of each into one"
                : "Open the take full size"}>
        <Columns2 size={14} aria-hidden /> Compare
      </button>
      <button className="qs-tkbtn" onClick={() => ws.openModal({ kind: "prompt", blockId: block.id })}
              disabled={!takes.length}
              title={takes.length ? "Change one thing about this take and keep the rest (choose Edit a take)"
                : "Nothing to edit yet"}>
        <Pencil size={14} aria-hidden /> Edit this take
      </button>
      <input ref={fileInputRef} type="file" accept="video/*,image/*" multiple hidden
             onChange={(e) => void handleUploadFiles(e.target.files)} />
      <Dropdown width={240} align="right"
        trigger={({ open: o, toggle }) => (
          <button className="qs-tkbtn ico" aria-label="More for this shot's takes" aria-haspopup="menu"
                  aria-expanded={o} title="More" onClick={toggle}>
            <MoreHorizontal size={15} />
          </button>
        )}>
        {(closeMenu) => (
          <div role="menu" aria-label="Takes">
            {takes.length > 1 && (
              <button role="menuitem" className="ws-menu-row"
                      onClick={() => { closeMenu(); ws.openModal({ kind: "takes", blockId: block.id }); }}>
                <Scissors size={14} aria-hidden /> <span>Cut the best of {takes.length} takes</span>
              </button>
            )}
            <button role="menuitem" className="ws-menu-row"
                    onClick={() => { closeMenu(); ws.openModal({ kind: "pickTake", blockId: block.id, clipId: clip.id }); }}>
              <FolderOpen size={14} aria-hidden /> <span>Choose a take from the library</span>
            </button>
            <button role="menuitem" className="ws-menu-row"
                    onClick={() => { closeMenu(); fileInputRef.current?.click(); }}>
              <Upload size={14} aria-hidden /> <span>Upload a take</span>
            </button>
            <button role="menuitem" className="ws-menu-row"
                    onClick={() => { closeMenu(); ws.set("takesOpen", false); }}>
              <X size={14} aria-hidden /> <span>Hide the takes bar</span>
            </button>
          </div>
        )}
      </Dropdown>

      {hover && createPortal(
        (() => {
          const W = 300;
          const a = data.assets.get(hover.assetId);
          const left = Math.max(8, Math.min(window.innerWidth - W - 8,
            hover.rect.left + hover.rect.width / 2 - W / 2));
          const above = hover.rect.top > 250;
          return (
            <div className="qs-hovercard qs-pop"
                 onPointerEnter={hold} onPointerLeave={close}
                 style={{
                   left, width: W,
                   ...(above ? { bottom: window.innerHeight - hover.rect.top + 10 }
                             : { top: hover.rect.bottom + 10 }),
                 }}>
              <div className="pic"
                   onPointerMove={(e) => {
                     const v = e.currentTarget.querySelector("video");
                     const bar = e.currentTarget.querySelector<HTMLElement>("[data-bar]");
                     if (!v?.duration) return;
                     const r = e.currentTarget.getBoundingClientRect();
                     const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
                     v.currentTime = f * v.duration;
                     if (bar) bar.style.transform = `scaleX(${f})`;
                   }}>
                <video src={assetUrl(a) ?? undefined} muted preload="metadata" playsInline
                       onLoadedMetadata={(e) => {
                         const v = e.currentTarget;
                         if (v.duration) v.currentTime = v.duration * 0.35;
                       }} />
                <span className="bar"><i data-bar /></span>
                <span className="tag">{hover.label}, move to scrub</span>
              </div>
              <div className="row">
                <button type="button" className="ws-ghost"
                        onClick={() => ws.openModal({ kind: "takes", blockId: block.id })}>
                  {takes.length > 1 ? `Compare ${takes.length} takes` : "Open full size"}
                </button>
                <button type="button" className="ws-ghost" title="Retake with notes"
                        onClick={() => ws.openModal({ kind: "prompt", blockId: block.id })}>
                  <RefreshCw size={14} aria-hidden /> Retake
                </button>
              </div>
            </div>
          );
        })(),
        document.body
      )}
    </div>
  );
}
