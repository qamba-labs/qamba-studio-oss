// The director's composer (design: the glass card at the foot of Chat mode's
// left column, its listening state in ChatDictate, and PhoneChat's compact
// row). Presentational: the dock owns the draft, the attachments, dictation
// and sending, and hands them in — so `/ui/director` renders THIS component
// over fixtures instead of a hand-built copy that could drift from it.
import React from "react";
import { ArrowUp, ChevronDown, Film, ImagePlus, Loader2, Mic, Music, Plus, Upload, X } from "lucide-react";
import Dropdown from "../ui/Dropdown";
import BrandIcon from "../ui/BrandIcon";
import { mediaUrl } from "../../lib/supabase";
import type { Brand } from "../../lib/brands";
import type { ChatAttachment } from "../../lib/director";

export interface ComposerProps {
  enabled: boolean;
  phone: boolean;
  draft: string;
  onDraft: (v: string) => void;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  /** files pasted into the box (an ordinary text paste is left alone) */
  onPasteFiles: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onSend: () => void;
  canSend: boolean;
  attachments: ChatAttachment[];
  onRemove: (a: ChatAttachment) => void;
  /** 0..1 while a file uploads */
  uploading: number | null;
  onPickLibrary: () => void;
  onUploadFile: () => void;
  // dictation
  listening: boolean;
  interim: string;
  micLabel: string | null;
  elapsed: number;
  barsRef: React.RefObject<HTMLSpanElement | null>;
  onToggleMic: () => void;
  // the render pill and the popover it opens
  pillRef: React.RefObject<HTMLButtonElement | null>;
  pillBrand: Brand | null;
  pillName: string;
  pillTitle: string;
  popOpen: boolean;
  onTogglePop: () => void;
  popover?: React.ReactNode;
  // what arrived from elsewhere, and a drag over the card
  arrived: boolean;
  dragOver: boolean;
  dropHandlers?: Pick<React.HTMLAttributes<HTMLDivElement>, "onDragOver" | "onDragLeave" | "onDrop">;
}

export default function DirectorComposer(p: ComposerProps) {
  const mm = Math.floor(p.elapsed / 60);
  const ss = String(p.elapsed % 60).padStart(2, "0");
  return (
    <div className="qs-dk-compose" {...p.dropHandlers}>
      {/* Above the composer it opens from — and inside it, so it is placed
          against the composer's top edge whatever the composer's height. */}
      {p.popover}
      {p.listening && (
        <p className="qs-dk-listening" role="status">
          <span className="qs-dk-dot" aria-hidden />
          Listening on {p.micLabel ?? "your microphone"}. Nothing is sent until you press send.
        </p>
      )}
      <div className={"qs-dk-glass" + (p.dragOver ? " over" : "") + (p.arrived ? " arrived" : "")}>
        {/* What this turn is carrying. Above the words rather than inside
            them, so a long brief still scrolls past a fixed row of evidence. */}
        {(!!p.attachments.length || p.uploading != null) && (
          <div className="qs-dk-chips">
            {p.attachments.map((a) => (
              <span key={`${a.kind}:${a.id}`} className="qs-dk-chip" title={a.label ?? a.id}>
                {a.kind === "block"
                  ? <span className="ic" aria-hidden><Film size={13} strokeWidth={1.5} /></span>
                  : a.media === "image"
                    ? <img src={a.b2_key ? mediaUrl(a.b2_key) ?? undefined : undefined} alt="" loading="lazy" />
                    : <span className="ic" aria-hidden>
                        {a.media === "audio" ? <Music size={13} strokeWidth={1.5} /> : <Film size={13} strokeWidth={1.5} />}
                      </span>}
                <span className="lb">{a.label ?? (a.kind === "block" ? "block" : "file")}</span>
                <button type="button" className="x" aria-label={`Remove ${a.label ?? "this"} from this message`}
                        onClick={() => p.onRemove(a)}>
                  <X size={14} strokeWidth={1.6} />
                </button>
              </span>
            ))}
            {p.uploading != null && (
              <span className="qs-dk-chip up num">
                <Loader2 size={13} className="ns-spin" aria-hidden /> Uploading {Math.round(p.uploading * 100)}%
              </span>
            )}
          </div>
        )}
        {p.listening ? (
          <p className="qs-dk-live">
            {p.draft || p.interim
              ? <>{p.draft}{p.interim && <span className="tail">{p.draft ? " " : ""}{p.interim}</span>}</>
              : <span className="tail">Start speaking…</span>}
          </p>
        ) : (
          <textarea ref={p.inputRef} rows={1}
                    className="qs-dk-input ns-scroll"
                    aria-label="Message the director"
                    placeholder={p.enabled
                      ? (p.phone ? "Ask for a change" : "Ask for a change, or @ a shot")
                      : "Open a project first"}
                    title="Enter sends · Shift+Enter for a new line · drop or paste pictures and clips"
                    value={p.draft} disabled={!p.enabled}
                    onChange={(e) => p.onDraft(e.target.value)}
                    onPaste={p.onPasteFiles}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault(); p.onSend();
                      }
                    }} />
        )}
        <div className="qs-dk-row">
          <Dropdown width={240} align="left"
            trigger={({ toggle, open }) => (
              <button type="button" className="qs-dk-plus" onClick={toggle} disabled={!p.enabled}
                      aria-label="Add a reference" aria-expanded={open} aria-haspopup="menu"
                      title="Add a reference — a picture, clip or sound the director should see">
                {p.uploading != null ? <Loader2 size={16} className="ns-spin" /> : <Plus size={16} strokeWidth={1.6} />}
              </button>
            )}>
            {(close) => (
              <>
                <button className="ws-menu-row" onClick={() => { close(); p.onPickLibrary(); }}>
                  <ImagePlus size={15} strokeWidth={1.5} style={{ flex: "none" }} />
                  <span style={{ flex: 1 }}>Choose from the library</span>
                </button>
                <button className="ws-menu-row" onClick={() => { close(); p.onUploadFile(); }}>
                  <Upload size={15} strokeWidth={1.5} style={{ flex: "none" }} />
                  <span style={{ flex: 1 }}>Upload a file</span>
                </button>
                <div className="ws-menu-empty" style={{ fontSize: 12 }}>
                  You can also drop or paste pictures, clips and library cards here.
                </div>
              </>
            )}
          </Dropdown>

          <span className="sp" />

          {p.listening && (
            <span className="qs-dk-meter" aria-live="polite">
              <span className="bars idle" ref={p.barsRef} aria-hidden>
                {Array.from({ length: 9 }, (_, i) => <i key={i} />)}
              </span>
              <span className="qs-dk-mt num" aria-label={`Listening for ${mm} minutes ${ss} seconds`}>{mm}:{ss}</span>
            </span>
          )}

          <button type="button" className={"qs-dk-mic" + (p.listening ? " on" : "")} onClick={p.onToggleMic}
                  disabled={!p.enabled}
                  title={p.listening ? "Stop dictating" : "Dictate — speak your message instead of typing it"}
                  aria-label={p.listening ? "Stop dictating" : "Dictate"} aria-pressed={p.listening}>
            <Mic size={17} strokeWidth={1.5} />
          </button>

          <button type="button" ref={p.pillRef} className={"qs-dk-pill" + (p.popOpen ? " open" : "")}
                  onClick={p.onTogglePop} aria-haspopup="dialog" aria-expanded={p.popOpen}
                  aria-label={`How this episode renders: ${p.pillName}`} title={p.pillTitle}>
            {p.pillBrand ? <BrandIcon brand={p.pillBrand} size={18} /> : <Film size={16} strokeWidth={1.5} aria-hidden />}
            <span className="qs-dk-pn">{p.pillName}</span>
            <ChevronDown size={14} strokeWidth={1.6} aria-hidden />
          </button>

          <button type="button" className="qs-dk-send" disabled={!p.canSend}
                  onClick={p.onSend} title="Send (Enter)" aria-label="Send">
            <ArrowUp size={16} strokeWidth={1.8} />
          </button>
        </div>
        {p.dragOver && (
          <div className="qs-dk-drop" aria-hidden>
            <Upload size={15} strokeWidth={1.5} /> Drop to attach — library cards, blocks or files
          </div>
        )}
      </div>
    </div>
  );
}
