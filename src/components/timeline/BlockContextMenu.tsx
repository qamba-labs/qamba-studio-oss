// The right-click menu on a picture clip, in Edit mode's design: a glass card
// with the shot's frame and name at the top, then what you do to the shot
// (retake, edit this take, compare), what you make from it (extend, bridge,
// a shot after), what you do on the cut (split, duplicate, the sound), and
// removing it last and in red.
//
// Every action is the parent's — this component decides layout, never
// eligibility (`hasNextClip`, `saveAsNewBlockBlocker`, `pasteBlocker` arrive
// computed). Disabled items stay listed with the reason on them.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AudioLines, Camera, ClipboardPaste, Columns2, Copy, CopyPlus, Files, FolderOpen, Layers, Link2,
  Music4, Pencil, Plus, RefreshCw, Scissors, Trash2, Undo2, Unlink, Wand2,
} from "lucide-react";
import { isMacUA } from "../../lib/titlebar";
import type { Clip } from "../../lib/db/types";

interface BlockContextMenuProps {
  clip: Clip;
  x: number;
  y: number;
  hasNextClip: boolean;
  onClose: () => void;
  /** "Borrowed sky, shot 6" — the menu's heading. Falls back to the label. */
  heading?: string | null;
  /** A frame of the shot for the heading. */
  thumbUrl?: string | null;
  /** The thumb is a video (an early-frame URL), not a still. */
  thumbIsVideo?: boolean;
  onAssemble?: () => void;
  onRetake?: () => void;
  /** Open the retake cockpit on its Edit intent. */
  onEditTake?: () => void;
  onCompareTakes?: () => void;
  onPickTakeFromLibrary?: () => void;
  /** Re-score the block: a model watches one of its takes and writes a new
   *  soundtrack for it, published as another take. */
  onChangeAudio?: () => void;
  onSaveLastFrame: () => void;
  /** Promote this clip's trimmed window to a block of its own. */
  onSaveAsNewBlock?: () => void;
  saveAsNewBlockBlocker?: string | null;
  onAddBlockAfter: () => void;
  onExtendBlock: () => void;
  onChainWithNext: () => void;
  /** Split at the playhead. Null when the playhead is not inside the clip. */
  onSplit?: (() => void) | null;
  /** Remove it from this cut (the storyboard keeps the shot). */
  onRemove?: () => void;
  onDuplicate?: () => void;
  onCopy?: () => void;
  onPaste?: () => void;
  pasteBlocker?: string | null;
  onDetachAudio?: () => void;
  onReattachAudio?: () => void;
  onUnlinkAudio?: () => void;
}

export default function BlockContextMenu(p: BlockContextMenuProps) {
  const { clip, x, y, hasNextClip, onClose } = p;
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  // ⌘ on a Mac, Ctrl everywhere else — the desktop app ships on both, and a
  // hint naming the wrong one is worse than none.
  const mod = isMacUA() ? "⌘" : "Ctrl+";

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent | PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    const timer = setTimeout(() => window.addEventListener("pointerdown", handlePointerDown), 50);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  // Measured, then kept inside the window: the menu opens below-right of the
  // pointer and flips up when the timeline is near the bottom of the screen,
  // which it always is.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const w = el.offsetWidth, h = el.offsetHeight;
    const left = Math.max(12, Math.min(x, window.innerWidth - w - 12));
    const top = y + h + 12 > window.innerHeight ? Math.max(12, y - h) : y;
    setPos({ left, top });
  }, [x, y]);

  const item = (key: string, icon: React.ReactNode, label: string, run: (() => void) | undefined | null,
                opts: { disabled?: boolean; title?: string; kbd?: string; danger?: boolean } = {}) => {
    const off = opts.disabled || !run;
    return (
      <button key={key} type="button" role="menuitem" disabled={off}
              className={"qs-mi" + (opts.danger ? " bad" : "")} title={opts.title}
              onClick={() => { if (off) return; onClose(); run!(); }}>
        <span className="i">{icon}</span>
        <span className="l">{label}</span>
        {opts.kbd && <span className="k mono">{opts.kbd}</span>}
      </button>
    );
  };
  const noBlock = !clip.block_id;
  const why = "Media you placed has no takes — save it as its own shot first";

  return createPortal(
    <div ref={menuRef} className="qs-ctxmenu qs-pop" role="menu" aria-label={`${p.heading ?? clip.label ?? "Clip"} actions`}
         style={{ left: pos?.left ?? x, top: pos?.top ?? y, visibility: pos ? "visible" : "hidden" }}
         onContextMenu={(e) => e.preventDefault()}>
      <div className="qs-ctxhead">
        {p.thumbUrl
          ? (p.thumbIsVideo
              ? <video src={p.thumbUrl} muted preload="metadata" playsInline />
              : <img src={p.thumbUrl} alt="" />)
          : <span className="ph" />}
        <span>{p.heading ?? clip.label ?? "Clip"}</span>
      </div>
      <span className="qs-msep" aria-hidden="true" />
      {item("assemble", <Layers size={15} />, "Assemble", p.onAssemble, { disabled: noBlock || !p.onAssemble, title: noBlock ? why : "Assemble from takes" })}
      {item("retake", <RefreshCw size={15} />, "Retake", p.onRetake, { disabled: noBlock, title: noBlock ? why : undefined })}
      {item("edit", <Pencil size={15} />, "Edit this take", p.onEditTake ?? p.onRetake,
        { disabled: noBlock, title: noBlock ? why : "Change one thing about the take that is in the cut" })}
      {item("compare", <Columns2 size={15} />, "Compare takes", p.onCompareTakes,
        { disabled: noBlock, title: noBlock ? why : "Put the takes side by side and cut the best of them" })}
      <span className="qs-msep" aria-hidden="true" />
      {item("extend", <Wand2 size={15} />, "Extend from the last frame", p.onExtendBlock)}
      {item("bridge", <Link2 size={15} />, "Bridge to the next shot", p.onChainWithNext,
        { disabled: !hasNextClip, title: hasNextClip ? "Render a shot that moves from this one into the next"
          : "There is no shot after this one on the lane" })}
      {item("after", <Plus size={15} />, "Add a shot after", p.onAddBlockAfter)}
      <span className="qs-msep" aria-hidden="true" />
      {item("split", <Scissors size={15} />, "Split at the playhead", p.onSplit,
        { kbd: "S", title: p.onSplit ? undefined : "Move the playhead inside this clip to split it" })}
      {p.onDuplicate && item("dup", <Files size={15} />, "Duplicate", p.onDuplicate, { kbd: `${mod}D` })}
      {p.onCopy && item("copy", <Copy size={15} />, "Copy", p.onCopy, { kbd: `${mod}C` })}
      {p.onPaste && item("paste", <ClipboardPaste size={15} />, "Paste at the playhead", p.onPaste,
        { kbd: `${mod}V`, disabled: !!p.pasteBlocker, title: p.pasteBlocker ?? undefined })}
      {/* The sound. A block arrives as one file with its sound baked in, so
          until it has a lane of its own the only control over it is the whole
          lane's mute. Two different returns wear one icon: linked, re-attach
          deletes the audio clip; unlinked there is no partner to delete, so it
          only un-mutes and says you will hear the take twice. */}
      {p.onDetachAudio && !clip.audio_detached && item("detach", <AudioLines size={15} />,
        "Move sound to its own lane", p.onDetachAudio,
        { title: "Put this shot's sound on a sound lane, linked to the picture, with a fader and effects" })}
      {p.onUnlinkAudio && clip.linked_clip_id && item("unlink", <Unlink size={15} />,
        "Unlink its sound", p.onUnlinkAudio, { title: "Move and trim picture and sound independently" })}
      {p.onReattachAudio && clip.audio_detached && item("reattach", <Undo2 size={15} />,
        clip.linked_clip_id ? "Put its sound back" : "Un-mute its own sound", p.onReattachAudio,
        { title: clip.linked_clip_id
          ? "Drop the linked sound clip and play this shot's own sound again"
          : "Un-mute this shot's own sound. Its detached copy is unlinked, so if it is still on a sound lane you will hear the take twice." })}
      {p.onChangeAudio && item("sound", <Music4 size={15} />, "Change the sound", p.onChangeAudio,
        { disabled: noBlock, title: noBlock
          ? "This clip is not a shot, so there is no take to publish new sound to. Use Add sound, From picture."
          : "A model watches this shot and writes a new soundtrack for it. Same frames, same length." })}
      <span className="qs-msep" aria-hidden="true" />
      {p.onSaveAsNewBlock && item("save", <CopyPlus size={15} />, "Save as its own shot", p.onSaveAsNewBlock,
        { disabled: !!p.saveAsNewBlockBlocker, title: p.saveAsNewBlockBlocker
          ?? "Cut this clip's trimmed window to its own take and save it as a new shot in the storyboard" })}
      {p.onPickTakeFromLibrary && item("pick", <FolderOpen size={15} />, "Choose a take from the library",
        p.onPickTakeFromLibrary, { disabled: noBlock, title: noBlock ? why : undefined })}
      {item("frame", <Camera size={15} />, "Save the last frame", p.onSaveLastFrame)}
      {p.onRemove && item("remove", <Trash2 size={15} />, "Remove from this cut", p.onRemove,
        { kbd: "Del", danger: true, title: "Take it off this cut. The shot stays in the storyboard; drag it back from there." })}
    </div>,
    document.body,
  );
}
