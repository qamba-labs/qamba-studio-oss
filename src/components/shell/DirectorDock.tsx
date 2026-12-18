import React, { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  AlertTriangle, Check, Copy, Film, History, Loader2,
  Music, Pencil, Play, Plus, RotateCcw, RotateCw, Sparkles, SquarePen, Trash2, Undo2, X,
} from "lucide-react";
import Dropdown from "../ui/Dropdown";
import { type Quality } from "../ui/TieredModelMenu";
import TieredModelMenu from "../ui/TieredModelMenu";
import BackendMenu from "../ui/BackendMenu";
import BrandIcon from "../ui/BrandIcon";
import { brandForModel } from "../../lib/brands";
import { useLocalEngine, type LocalEngine } from "../../hooks/useLocalEngine";
import { useByok } from "../../hooks/useByok";
import { useMarkedCatalog } from "../../hooks/useSheetModels";
import { ErrorRow, StaleNotice } from "./DirectorChrome";
import { StepBar, useEpisodeSteps, type StepId } from "./DirectorSteps";
import { guideHref } from "../../lib/guide";
import DirectorRenderPopover, { shortModelName } from "./DirectorRenderPopover";
import DirectorComposer from "./DirectorComposer";
import { STALE_UI } from "../../lib/staleBlocks";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { usePlaybackStore } from "../../stores/usePlaybackStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import {
  deleteThread, loadBlockIndex, loadMessages, loadThreadSummaries, prepareRetry, renameThread,
  truncateThreadFrom, type BlockIndexRow, type ThreadSummary,
} from "../../lib/db/director";
import {
  DIRECTOR_BACKENDS, backendLabel, backendModelName,
  describeDirectorError,
  queueLocalBriefTurn, queueLocalDirectorTurn,
  type ChatAttachment, type DirectorEvent,
} from "../../lib/director";
import { buildChatContext } from "../../lib/directorContext";
import { loadAssetsByIds, registerAsset } from "../../lib/db/assets";
import { probedUploadMeta } from "../../lib/mediaProbe";
import { cancelJob, enqueueJob, loadJobsByIds, type JobProgress } from "../../lib/db/jobs";
import { jobLabel } from "../../lib/jobMeta";
import StaleBlocksModal from "../modals/StaleBlocksModal";
import RevertTurnDialog from "../modals/RevertTurnDialog";
import AssetPickerModal from "../modals/AssetPickerModal";
import { changesOf } from "../../lib/directorRevert";
import { turnActions, type TurnActions } from "../../lib/directorTurns";
import { turnFromRow, unansweredTurnId } from "../../lib/directorRetry";
import { placeBlockPlaceholder } from "../../lib/blockPlaceholder";
import { uploadMedia } from "../../lib/upload";
import { supabase, mediaUrl } from "../../lib/supabase";
import { clipboardMediaFiles } from "../../lib/clipboardMedia";
import { Markdown } from "../../lib/markdown";
import { ago } from "../../lib/time";
import { loadCatalog } from "../../lib/catalog";
import { isDesktop } from "../../lib/desktop";
import { resolveDefaults, saveProjectSettings, setAppDefaults, type LoraPick, type ProjectSettings } from "../../lib/projectSettings";
import type { DialogueMode } from "../../lib/dialogueMode";
import { getChatDraft, setChatDraft, clearChatDraft } from "../../lib/draftStore";
import type { Asset, ChatMessage, Episode, ModelCatalogRow, Project } from "../../lib/db/types";
import { blockRef } from "../../../director/refs.js";
import "../../styles/qs-director.css";

/** A catalog id read as a name when the catalog has not loaded the row:
 *  "h3-turbo-local" -> "H3 turbo". */
const prettyId = (id?: string | null) =>
  (id ?? "").replace(/-local$/, "").replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());

const threadName = (t: ThreadSummary | null | undefined) =>
  t?.title?.trim() || t?.preview?.slice(0, 48) || "Untitled chat";

/** One option the director offered — "which of these three?" — with the call
 *  it would make if picked. Rendered as buttons because a numbered list the
 *  user has to answer in prose is a round trip that carries no information. */
interface ChoiceOption {
  id: string;
  label: string;
  detail?: string;
  tool?: string;
  args?: Record<string, unknown>;
  preview_asset_id?: string;
}

/** Every content block this dock knows how to draw. Anything else is skipped
 *  rather than rendered as `[object Object]`. */
interface Block {
  type: string;
  text?: string;
  name?: string;
  result?: {
    job_id?: string;
    error?: string;
    choice?: { question?: string; options?: ChoiceOption[] };
    assets?: Asset[];
    /** what a queueing tool said about where its job runs */
    note?: string;
  };
  /** asset_ref */
  asset_id?: string;
  b2_key?: string;
  media?: string;
  label?: string;
  width?: number;
  height?: number;
  duration_ms?: number;
  /** block_ref */
  block_id?: string;
  idx?: number;
  /** choice_pick — what the user clicked, recorded as its own turn */
  option_id?: string;
}

const isAssetRef = (b: Block) => b.type === "asset_ref" && !!b.asset_id;
const isBlockRef = (b: Block) => b.type === "block_ref" && !!b.block_id;

/** A registered asset, as a clickable thumbnail. Used by attachments on a
 *  user turn, by `search_assets` results, and by `asset:` markdown. */
function AssetChip({
  assetId, b2Key, media, label, onOpen, size = 46,
}: {
  assetId?: string | null; b2Key?: string | null; media?: string | null;
  label?: string | null; onOpen?: (id: string) => void; size?: number;
}) {
  const url = b2Key ? mediaUrl(b2Key) : null;
  const kind = media ?? "image";
  return (
    <button type="button" className="qs-dk-thumb" style={{ width: size, height: size }}
            title={label ?? undefined} aria-label={label ? `Open ${label}` : "Open this file"}
            disabled={!assetId || !onOpen}
            onClick={() => assetId && onOpen?.(assetId)}>
      {/* A poster frame would need a canvas read, and the bucket sends no
          CORS header — so a video reads as its icon, same as everywhere else
          that cannot decode one cheaply. */}
      {kind === "image" || kind === "frame"
        ? <img src={url ?? undefined} alt={label ?? ""} loading="lazy" />
        : kind === "audio" ? <Music size={16} strokeWidth={1.5} />
        : <Film size={16} strokeWidth={1.5} />}
    </button>
  );
}

/** Copy a message's prose to the clipboard, and say so for a moment. */
function CopyBtn({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1400);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button type="button" className={"qs-dk-act" + (done ? " ok" : "")}
            title="Copy this reply"
            onClick={() => {
              void navigator.clipboard?.writeText(text).then(() => setDone(true)).catch(() => {});
            }}>
      {done ? <Check size={13} strokeWidth={1.75} /> : <Copy size={13} strokeWidth={1.5} />}
      {done ? "Copied" : "Copy"}
    </button>
  );
}

/** One transcript entry. Exported for the `/ui/director` harness, which
 *  renders the REAL component over fixture messages so the per-reply actions
 *  (copy, revert) can be looked at without a session. */
export function DirectorMsg(props: Parameters<typeof Msg>[0]) { return <Msg {...props} />; }

/** A tool name as words: `rerender_block` -> "Rerender block". */
const toolWords = (n?: string) => {
  const s = String(n ?? "tool").replace(/_/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : "Tool";
};

/** What the tools a reply ran did, as one quiet line instead of a row per
 *  call: the result is in the prose and the cards beside it, and a stack of
 *  monospace receipts is the thing that stopped anyone reading them. A
 *  failure keeps its own line, in the error colour. */
function ToolLine({ tools }: { tools: { name?: string; err: boolean }[] }) {
  const ok = tools.filter((t) => !t.err);
  const bad = tools.filter((t) => t.err);
  return (
    <>
      {ok.length > 0 && (
        <div className="qs-dk-tools" title={ok.map((t) => t.name).join(", ")}>
          <Check size={14} strokeWidth={1.75} aria-hidden className="ok" />
          <span>{ok.map((t) => toolWords(t.name)).join(" · ")}</span>
        </div>
      )}
      {bad.map((t, i) => (
        <div key={i} className="qs-dk-tools bad" role="status">
          <X size={14} strokeWidth={1.75} aria-hidden />
          <span>{toolWords(t.name)} did not work</span>
        </div>
      ))}
    </>
  );
}

const JOB_STATE: Record<string, string> = {
  queued: "Queued", running: "Working", done: "Done", error: "Did not finish", canceled: "Canceled",
};

/** Work a reply queued, as the design's progress card: what it is, how far
 *  along, and the one thing you can do about it while it runs. Read live off
 *  the job row (the dock queries every job the transcript names at once). */
/** A verb the design draws an icon for (Chat board: Retake, Keep, Play).
 *  Anything else is a word on its own — never an invented pictogram. */
function choiceIcon(label: string): React.ReactNode {
  const l = label.trim().toLowerCase();
  if (/^(retake|re-?render|regenerate|redo|redraw|try again)\b/.test(l)) return <RotateCw size={14} strokeWidth={1.5} aria-hidden />;
  if (/^(keep|approve|accept|use it|yes)\b/.test(l)) return <Check size={14} strokeWidth={1.5} aria-hidden />;
  if (/^(play|watch|preview)\b/.test(l)) return <Play size={14} strokeWidth={0} fill="currentColor" aria-hidden />;
  return null;
}

function JobCard({ id, job, note, onCancel, onOpenBlock }: {
  id: string;
  job: JobProgress | undefined;
  note?: string;
  onCancel?: (id: string) => Promise<void> | void;
  onOpenBlock?: (blockId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const status = job?.status ?? "queued";
  const active = status === "queued" || status === "running";
  const pct = status === "done" ? 1 : Math.max(0, Math.min(1, Number(job?.progress ?? 0)));
  const blockId = (job?.payload as { block_id?: string } | null)?.block_id;
  const title = job ? jobLabel(job) : "Queued work";
  return (
    <div className={"qs-dk-card qs-dk-job " + status} role="group" aria-label={`${title}: ${JOB_STATE[status] ?? status}`}>
      <div className="hd">
        <span className="qs-dk-jt">{title}</span>
        {active && onCancel && !job?.cancel_requested && (
          <button type="button" className="qs-dk-btn xs" disabled={busy}
                  title="Stop this job. Anything already finished is kept."
                  onClick={async () => { setBusy(true); try { await onCancel(id); } finally { setBusy(false); } }}>
            {busy ? <Loader2 size={13} className="ns-spin" aria-hidden /> : <X size={14} strokeWidth={1.5} aria-hidden />}
            Cancel
          </button>
        )}
        {status === "done" && blockId && onOpenBlock && (
          <button type="button" className="qs-dk-btn xs" onClick={() => onOpenBlock(blockId)}>
            Open takes
          </button>
        )}
      </div>
      {status !== "canceled" && (
        <div className="qs-dk-bar" role="progressbar" aria-label="Progress"
             aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct * 100)}>
          <i style={{ transform: `scaleX(${pct})` }} />
        </div>
      )}
      <div className="qs-dk-jmeta num">
        {job?.cancel_requested && active ? <span>Stopping…</span>
          : status === "running" ? (
            <>
              <span>{job?.progress_note || JOB_STATE.running}</span>
              <span>{Math.round(pct * 100)}% done</span>
            </>
          )
          : <span className={status === "error" ? "bad" : status === "done" ? "ok" : undefined}>
              {JOB_STATE[status] ?? status}
            </span>}
      </div>
      {status === "error" && job?.error_msg && <p className="note bad">{job.error_msg}</p>}
      {note && status !== "error" && <p className="note">{note.replace(/^queued — /, "").replace(/^./, (c) => c.toUpperCase())}</p>}
    </div>
  );
}

/** The take a block plays, for its result card. Cached for the session: the
 *  same block is named in several turns. */
const thumbCache = new Map<string, { b2_key: string; kind: string } | null>();
const thumbFlight = new Map<string, Promise<void>>();
function useBlockThumb(blockId: string | undefined) {
  const [v, setV] = useState(() => (blockId ? thumbCache.get(blockId) : undefined));
  useEffect(() => {
    if (!blockId) return;
    if (thumbCache.has(blockId)) { setV(thumbCache.get(blockId)); return; }
    let live = true;
    let p = thumbFlight.get(blockId);
    if (!p) {
      p = (async () => {
        const { data: blk } = await supabase.from("generation_blocks")
          .select("active_take_id").eq("id", blockId).maybeSingle();
        const takeId = (blk as { active_take_id: string | null } | null)?.active_take_id;
        if (!takeId) { thumbCache.set(blockId, null); return; }
        const { data: take } = await supabase.from("block_takes")
          .select("asset_id").eq("id", takeId).maybeSingle();
        const assetId = (take as { asset_id: string | null } | null)?.asset_id;
        const rows = assetId ? await loadAssetsByIds([assetId]) : null;
        const a = assetId ? rows?.get(assetId) : null;
        thumbCache.set(blockId, a ? { b2_key: a.b2_key, kind: a.kind } : null);
      })().catch(() => { thumbCache.set(blockId, null); }).finally(() => thumbFlight.delete(blockId));
      thumbFlight.set(blockId, p);
    }
    void p.then(() => { if (live) setV(thumbCache.get(blockId) ?? null); });
    return () => { live = false; };
  }, [blockId]);
  return v;
}

const BLOCK_STATUS: Record<string, string> = {
  generated: "Rendered", stale: "Take is out of date", generating: "Rendering",
  queued: "Queued to render", planned: "Not rendered yet", failed: "The render did not finish",
};

/** A block a reply pointed at: the design's action/result card — the take,
 *  where it stands, and the two things you would do next. */
function BlockCard({ b, row, onOpen, onRetake, onUndo, preset }: {
  b: Block;
  row?: BlockIndexRow;
  onOpen: (id: string) => void;
  onRetake?: (id: string) => void;
  onUndo?: () => void;
  /** a picture to show instead of looking the take up (the harness) */
  preset?: { url: string; kind: string } | null;
}) {
  const looked = useBlockThumb(preset === undefined ? b.block_id : undefined);
  const thumb = preset === undefined
    ? (looked ? { url: mediaUrl(looked.b2_key) ?? null, kind: looked.kind } : null)
    : preset;
  const url = thumb?.url ?? null;
  const idx = b.idx ?? row?.idx;
  const scene = row?.scene_label?.replace(/^S\d+\s*/, "");
  // A label the reply wrote is the whole name; one built from the index
  // carries the scene, the way the storyboard names a shot.
  const name = b.label
    ?? (idx != null ? (scene ? `${scene}, block ${idx + 1}` : `Block ${idx + 1}`) : "Block");
  return (
    <div className="qs-dk-result">
      <button type="button" className="th" onClick={() => b.block_id && onOpen(b.block_id)}
              title="Open this block's takes" aria-label={`Open the takes of ${name}`}>
        {url && thumb?.kind !== "image" && thumb?.kind !== "frame"
          ? <video src={url} muted preload="metadata" playsInline />
          : url ? <img src={url} alt="" loading="lazy" />
          : <Film size={18} strokeWidth={1.5} aria-hidden />}
      </button>
      <div className="tx">
        <span className="a">{name}</span>
        <span className="b">{row ? BLOCK_STATUS[row.status] ?? row.status : "Open it to see its takes"}</span>
      </div>
      {onRetake && b.block_id && (
        <button type="button" className="qs-dk-btn sm" title="Open the retake settings for this block"
                onClick={() => onRetake(b.block_id!)}>
          <RotateCw size={14} strokeWidth={1.5} aria-hidden />Re-render
        </button>
      )}
      {onUndo && (
        <button type="button" className="qs-dk-btn sq" title="Undo what this reply changed"
                aria-label="Undo what this reply changed" onClick={onUndo}>
          <Undo2 size={14} strokeWidth={1.5} />
        </button>
      )}
    </div>
  );
}

function Msg({ m, onOpenAsset, onOpenBlock, onPickChoice, onRevert, onRetry, onEdit, turn,
  jobs, onCancelJob, blocks, onRetakeBlock, onUndo, blockThumbs }: {
  m: ChatMessage;
  /** USER messages only: put this message back in the composer to edit and
   *  send again (COSTU-47). Nothing already done is undone by it. */
  onEdit?: () => void;
  /** USER messages only: what the turn that answered this message wrote.
   *  Revert sits HERE, under the words that asked for the change. */
  turn?: TurnActions;
  onOpenAsset: (id: string) => void;
  onOpenBlock: (id: string) => void;
  onPickChoice: (o: ChoiceOption, question: string) => void;
  /** Offered on a reply that WROTE something: the journal the toolset kept
   *  of every row the turn changed (director/changes.js). */
  onRevert?: (ops: Record<string, unknown>[]) => void;
  /** Offered on a USER message nothing has answered — a turn whose failure
   *  the tab has forgotten, which is every failure after a reload. */
  onRetry?: () => void;
  /** live rows for the jobs this transcript queued, by id */
  jobs?: Map<string, JobProgress>;
  onCancelJob?: (id: string) => Promise<void> | void;
  /** the open episode's blocks, by id, for a block card's status line */
  blocks?: Map<string, BlockIndexRow>;
  onRetakeBlock?: (id: string) => void;
  /** ASSISTANT messages only: the reply's own undo — the same revert the
   *  question above it offers, beside the result it would put back. */
  onUndo?: () => void;
  /** the harness's pictures for its fixture blocks, so it never queries */
  blockThumbs?: Map<string, { url: string; kind: string } | null>;
}) {
  const content = (Array.isArray(m.content) ? m.content : []) as Block[];
  const refs = content.filter((b) => isAssetRef(b) || isBlockRef(b));

  if (m.role === "user") {
    const text = content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    // Every user message carries the same three buttons, so each names the
    // message it acts on — "Edit this message" said nothing about WHICH to a
    // screen reader walking the transcript.
    const excerpt = text.trim().replace(/\s+/g, " ");
    const about = excerpt ? `“${excerpt.length > 48 ? `${excerpt.slice(0, 47)}…` : excerpt}”` : "your message";
    return (
      <div className="qs-dk-msg u">
        <div className="qs-dk-ubub">
          {text && <span className="tx">{text}</span>}
          {/* What was attached rides WITH the words, so a reloaded transcript
              still shows what the turn was about. */}
          {!!refs.length && (
            <div className="qs-dk-uatt">
              {refs.map((b, i) => (isAssetRef(b) ? (
                <AssetChip key={i} assetId={b.asset_id} b2Key={b.b2_key} media={b.media}
                           label={b.label} onOpen={onOpenAsset} size={44} />
              ) : (
                <button key={i} type="button" className="qs-dk-blockchip" title={b.label ?? "Open takes"}
                        onClick={() => b.block_id && onOpenBlock(b.block_id)}>
                  <Film size={14} strokeWidth={1.5} aria-hidden />{b.label ?? (b.idx != null ? blockRef(b.idx) : "block")}
                </button>
              )))}
            </div>
          )}
        </div>
        {/* NOTHING ANSWERED THIS. The turn is persisted — both transports write
            this row before they stream, which is why its pictures are still
            here — so a failure the tab has forgotten (a reload, another
            machine) is still one click from running again. */}
        {(onRetry || onEdit || (turn?.ops && onRevert)) && (
          <div className="qs-dk-acts end" role="group" aria-label="Message actions">
            {onRetry && (
              <button type="button" className="qs-dk-act" onClick={onRetry}
                      aria-label={`Retry ${about}`}
                      title="Nothing answered this — ask again with the same words and pictures">
                <RotateCcw size={13} strokeWidth={1.5} aria-hidden /> Retry
              </button>
            )}
            {onEdit && (
              <button type="button" className="qs-dk-act" onClick={onEdit}
                      aria-label={`Edit ${about}`}
                      title="Put this message back in the composer to change and send again. Nothing already done is undone.">
                <Pencil size={13} strokeWidth={1.5} aria-hidden /> Edit
              </button>
            )}
            {turn?.ops && onRevert && (
              <button type="button" className="qs-dk-act danger"
                      aria-label={`Revert the changes ${about} led to`}
                      title={turn.isLast
                        ? "Put back everything the reply changed, and return this message to the composer"
                        : "Put back everything the reply changed. Later messages stay in the conversation."}
                      onClick={() => onRevert(turn.ops!)}>
                <Undo2 size={13} strokeWidth={1.5} aria-hidden /> Revert
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  // A reply, in reading order. Tool calls between two visible pieces collapse
  // into one quiet line; everything that carries a result is a card.
  const out: React.ReactNode[] = [];
  let tools: { name?: string; err: boolean }[] = [];
  const flush = (k: string) => {
    if (tools.length) out.push(<ToolLine key={`tl-${k}`} tools={tools} />);
    tools = [];
  };
  let undoShown = false;
  content.forEach((b, i) => {
    if (b.type === "text" && b.text?.trim()) {
      flush(String(i));
      out.push(
        <div key={i} className="qs-dk-prose">
          <Markdown text={b.text}
                    asset={(id, alt) => <AssetById id={id} alt={alt} onOpen={onOpenAsset} />} />
        </div>,
      );
      return;
    }
    if (isAssetRef(b)) {
      flush(String(i));
      out.push(
        <div key={i} className="qs-dk-thumbs">
          <AssetChip assetId={b.asset_id} b2Key={b.b2_key} media={b.media}
                     label={b.label} onOpen={onOpenAsset} size={72} />
        </div>,
      );
      return;
    }
    if (isBlockRef(b)) {
      flush(String(i));
      const undo = !undoShown ? onUndo : undefined;
      if (undo) undoShown = true;
      out.push(<BlockCard key={i} b={b} row={b.block_id ? blocks?.get(b.block_id) : undefined}
                          onOpen={onOpenBlock} onRetake={onRetakeBlock} onUndo={undo}
                          preset={blockThumbs && b.block_id ? blockThumbs.get(b.block_id) ?? null : undefined} />);
      return;
    }
    if (b.type === "tool_use") { tools.push({ name: b.name, err: false }); return; }
    if (b.type === "tool_result") {
      if (b.result?.error) {
        const hit = [...tools].reverse().find((t) => t.name === b.name && !t.err);
        if (hit) hit.err = true; else tools.push({ name: b.name, err: true });
        return;
      }
      // A question with its own answers attached. Clicking one posts the
      // pick as an ordinary user turn, so both backends see it in history.
      const choice = b.result?.choice;
      if (choice?.options?.length) {
        flush(String(i));
        const q = choice.question ?? "";
        out.push(
          <div key={i} className="qs-dk-choice">
            {q && <p className="qs-dk-prose q">{q}</p>}
            <div className="opts" role="group" aria-label={q || "Choose one"}>
              {choice.options.map((o, k) => (
                <button key={o.id} type="button" className={"qs-dk-btn" + (k === 0 ? " primary" : "")}
                        title={[o.detail, o.tool ? `runs ${o.tool}` : ""].filter(Boolean).join(" · ") || undefined}
                        onClick={() => onPickChoice(o, q)}>
                  {o.detail ? null : choiceIcon(o.label)}
                  <span className="qs-dk-ot">{o.label}</span>
                  {o.detail && <span className="d">{o.detail}</span>}
                </button>
              ))}
            </div>
          </div>,
        );
        return;
      }
      // search_assets and friends hand back whole asset rows. They were
      // being thrown away, so "find me the rooftop plates" answered with a
      // count and nothing to look at.
      const found = b.result?.assets;
      if (Array.isArray(found) && found.length) {
        flush(String(i));
        out.push(
          <div key={i} className="qs-dk-thumbs">
            {found.slice(0, 12).map((a) => (
              <AssetChip key={a.id} assetId={a.id} b2Key={a.b2_key}
                         media={a.kind} label={a.b2_key?.split("/").pop()}
                         onOpen={onOpenAsset} size={56} />
            ))}
            {found.length > 12 && <span className="more num">+{found.length - 12}</span>}
          </div>,
        );
        return;
      }
      if (b.result?.job_id) {
        flush(String(i));
        out.push(<JobCard key={i} id={b.result.job_id} job={jobs?.get(b.result.job_id)}
                          note={b.result.note} onCancel={onCancelJob} onOpenBlock={onOpenBlock} />);
      }
    }
  });
  flush("end");

  const prose = content.filter((b) => b.type === "text" && b.text?.trim())
    .map((b) => b.text!.trim()).join("\n\n");
  return (
    <div className="qs-dk-msg a">
      {out}
      {m.streaming && <Loader2 size={14} className="ns-spin qs-dk-spin" aria-label="Still writing" />}
      {/* Copy always; Undo where the reply wrote something. The journal rides
          on the message, so a turn made in another tab or by the pod's own
          director is revertable here too — and the full Revert, with what it
          will put back, is under the message that asked (COSTU-47). */}
      {!m.streaming && (prose || (onUndo && !undoShown)) && (
        <div className="qs-dk-acts">
          {prose && <CopyBtn text={prose} />}
          {onUndo && !undoShown && (
            <button type="button" className="qs-dk-act" onClick={onUndo}
                    title="Put back everything this reply changed">
              <Undo2 size={13} strokeWidth={1.5} aria-hidden /> Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Assets named by id in model output (`![alt](asset:<uuid>)`) — resolved
 *  lazily and cached for the session, because the same face sheet gets named in
 *  a dozen turns and each one would otherwise be its own query. `inFlight`
 *  dedupes the concurrent case: one message can name the same id five times and
 *  every copy mounts on the same tick. */
const assetCache = new Map<string, Asset | null>();
const inFlight = new Map<string, Promise<void>>();

function AssetById({ id, alt, onOpen }: {
  id: string; alt: string; onOpen: (id: string) => void;
}) {
  const [asset, setAsset] = useState<Asset | null | undefined>(() => assetCache.get(id));
  useEffect(() => {
    if (assetCache.has(id)) { setAsset(assetCache.get(id)); return; }
    let live = true;
    let p = inFlight.get(id);
    if (!p) {
      p = loadAssetsByIds([id])
        .then((m) => { assetCache.set(id, m.get(id) ?? null); })
        .catch(() => { assetCache.set(id, null); })
        .finally(() => { inFlight.delete(id); });
      inFlight.set(id, p);
    }
    void p.then(() => { if (live) setAsset(assetCache.get(id) ?? null); });
    return () => { live = false; };
  }, [id]);
  // An id that resolves to nothing renders as its alt text rather than a
  // broken frame — the model invents ids, and a hole in the prose is worse
  // than the sentence it was standing in for.
  if (!asset) return <span className="md-code">{alt || (asset === undefined ? "…" : id.slice(0, 8))}</span>;
  return (
    <AssetChip assetId={asset.id} b2Key={asset.b2_key} media={asset.kind}
               label={alt || asset.b2_key.split("/").pop()} onOpen={onOpen} size={56} />
  );
}

/** The three things a desktop model list has to say that the ROWS cannot.
 *
 *  Silence about any of them reads as a failed download: a variant that is on
 *  disk and undriveable is a THIRD state next to installed and absent, and an
 *  engine with no models at all is a different problem from an engine that
 *  is not installed. Lifted from the library's generate dock so the two
 *  pickers answer identically. */
function EngineNote({ engine }: { engine: LocalEngine }) {
  if (!engine.desktop) return null;
  return (
    <>
      {engine.blocked.map((b) => (
        <div key={b.name} className="ws-menu-empty" style={{ fontSize: 12 }}>
          {b.name} is on disk but {b.why}.
        </div>
      ))}
      {!engine.rows.length && (
        <div className="ws-menu-empty" style={{ fontSize: 12 }}>
          {engine.status?.installed || engine.status?.models_linked
            ? "No local models yet — download one in the engine window."
            : "No local engine installed yet."}
        </div>
      )}
    </>
  );
}

/** A turn that failed, kept whole so the Retry button can run it again. */
interface PendingTurn {
  text: string;
  attachments: ChatAttachment[];
  /** the situational block as it read when the turn was sent */
  context: string;
  pick: Record<string, unknown> | null;
}

/** An asset's `kind` as the chat contract's coarser `media`. */
const mediaOf = (k: Asset["kind"]): ChatAttachment["media"] =>
  k === "video" || k === "render" ? "video" : k === "audio" ? "audio" : "image";

interface SpeechRecognitionLike {
  lang: string; continuous: boolean; interimResults: boolean;
  onresult: ((ev: {
    results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }>;
    resultIndex: number;
  }) => void) | null;
  onend: (() => void) | null;
  onerror?: ((ev: { error?: string }) => void) | null;
  start(): void; stop(): void;
}

/** True on a phone-width window — the render popover becomes a bottom sheet
 *  and the composer tightens (PhoneChat / PhonePicker). */
function usePhone(): boolean {
  const q = "(max-width: 720px)";
  const [on, setOn] = useState(() => typeof window !== "undefined" && window.matchMedia?.(q).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(q);
    if (!mq) return;
    const f = () => setOn(mq.matches);
    f();
    mq.addEventListener?.("change", f);
    return () => mq.removeEventListener?.("change", f);
  }, []);
  return !!on;
}

/** The level meter and the label of the microphone being listened to, while
 *  dictation runs. A second capture of the same microphone, so the bars move
 *  with the voice; if the browser will not give one, the bars idle instead and
 *  dictation itself is unaffected. */
function useMicLevels(on: boolean, bars: React.RefObject<HTMLSpanElement | null>) {
  const [label, setLabel] = useState<string | null>(null);
  useEffect(() => {
    if (!on) return;
    let raf = 0;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let dead = false;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (dead) { stream.getTracks().forEach((t) => t.stop()); return; }
        setLabel(stream.getAudioTracks()[0]?.label?.replace(/\s*\(.*?\)\s*$/, "") || null);
        ctx = new AudioContext();
        const an = ctx.createAnalyser();
        an.fftSize = 512;
        ctx.createMediaStreamSource(stream).connect(an);
        const buf = new Uint8Array(an.fftSize);
        const hist = new Array(9).fill(0);
        let last = 0;
        const tick = (now: number) => {
          raf = requestAnimationFrame(tick);
          if (now - last < 66) return;            // ~15 updates a second is plenty
          last = now;
          an.getByteTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
          const lvl = Math.min(1, Math.sqrt(sum / buf.length) * 5);
          hist.shift(); hist.push(lvl);
          const el = bars.current;
          if (!el) return;
          el.classList.remove("idle");
          Array.from(el.children).forEach((c, i) => {
            (c as HTMLElement).style.transform = `scaleY(${0.25 + hist[i] * 0.75})`;
          });
        };
        raf = requestAnimationFrame(tick);
      } catch {
        // No second capture (permissions, an embedded webview): the bars idle.
      }
    })();
    return () => {
      dead = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      void ctx?.close().catch(() => {});
      setLabel(null);
    };
  }, [on, bars]);
  return label;
}

export default function DirectorDock({
  project, episode, variant = "drawer",
}: {
  project: Project | null;
  episode: Episode | null;
  /** `column`: Chat mode's whole left column. `drawer`: Edit mode's panel,
   *  called up from the top bar. */
  variant?: "column" | "drawer";
}) {
  const ws = useWorkspaceStore();
  const [threadId, setThreadId] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => getChatDraft(project?.id, threadId));
  const activeKeyRef = useRef(`${project?.id}:${threadId}`);

  // Restore draft whenever project or threadId changes
  useEffect(() => {
    const key = `${project?.id}:${threadId}`;
    activeKeyRef.current = key;
    setDraft(getChatDraft(project?.id, threadId));
  }, [project?.id, threadId]);

  // Persist draft to storage whenever draft changes
  useEffect(() => {
    const key = `${project?.id}:${threadId}`;
    if (activeKeyRef.current !== key) return;
    setChatDraft(project?.id, threadId, draft);
  }, [draft, project?.id, threadId]);

  const [backend, setBackend] = useState(DIRECTOR_BACKENDS[0].id);
  const { keyed: byokKeys } = useByok();
  /** The session lapsed mid-turn. Named for what it now is — there is no key
   *  to supply any more, so the panel offers the two things that can help:
   *  sign in again, or run the turn on the pod. */
  /** THE TURN HELD FOR A RETRY — the same words, the same pictures and the
   *  same screen. Not the live composer: a retry re-runs what was ASKED, and
   *  the context especially has to be the one it was asked with, or
   *  "regenerate this block" resolves against whatever happens to be selected
   *  by the time the button is pressed. Held until the turn lands. */
  const pendingRef = useRef<PendingTurn | null>(null);
  const [live, setLive] = useState<{ text: string; tools: { name: string; status: string }[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNoticeRaw] = useState<{ text: string; tone: "info" | "warn" } | null>(null);
  /** A notice is a WARNING unless said otherwise — the fallbacks and failures
   *  that use it are. A confirmation ("your message is back in the composer")
   *  is `info`, and wore the warning triangle before. */
  const setNotice = (text: string | null, tone: "info" | "warn" = "warn") =>
    setNoticeRaw(text ? { text, tone } : null);
  /** true right after "New chat": suppresses the auto-select below so the blank
   *  thread survives until the first turn actually creates a row. */
  const [fresh, setFresh] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  /** When editing a sent message, stores its id so sending rewinds the thread
   *  back to that message (`truncateThreadFrom`) instead of appending below it. */
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const preEditDraftRef = useRef<{ text: string; attachments: ChatAttachment[] } | null>(null);
  const [listening, setListening] = useState(false);
  /** What the next turn carries besides words. Cleared once the turn lands,
   *  never on an error — a rejected studio key must not also eat the pictures
   *  you attached. */
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState<number | null>(null);
  /** the structured record of a clicked choice, held for the one turn that
   *  reports it — see pickChoice */
  const pickRef = useRef<Record<string, unknown> | null>(null);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const nav = useNavigate();
  const phone = usePhone();
  const desktop = isDesktop();
  /** "How this episode renders", behind the composer's model pill. */
  const [popOpen, setPopOpen] = useState(false);
  const pillRef = useRef<HTMLButtonElement>(null);
  /** The library picker behind the composer's "+". */
  const [pickerOpen, setPickerOpen] = useState(false);
  /** Dictation: the words not yet final (shown greyed, never sent on their
   *  own), when it started, and the meter's bars. */
  const [interim, setInterim] = useState("");
  const [listenStart, setListenStart] = useState(0);
  const [, setTick] = useState(0);
  const barsRef = useRef<HTMLSpanElement>(null);
  const micLabel = useMicLevels(listening, barsRef);
  useEffect(() => {
    if (!listening) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [listening]);
  // Stop listening if the dock goes away mid-sentence.
  useEffect(() => () => { recRef.current?.stop(); }, []);
  /** Something arrived from elsewhere in the app (askDirector / shelfChat):
   *  the composer says so for a moment, so a draft that appeared under the
   *  cursor is not mistaken for one that was always there. */
  const [arrived, setArrived] = useState(0);
  useEffect(() => {
    if (!arrived) return;
    const t = setTimeout(() => setArrived(0), 1400);
    return () => clearTimeout(t);
  }, [arrived]);
  /** A long conversation opens on its end; the rest is one click away. */
  const [showAll, setShowAll] = useState(false);

  const { data: catalog } = useLiveQuery(() => loadCatalog(), [], []);
  /** What THIS machine can render, as catalog-shaped rows. The same source the
   *  library's generate dock reads, so both pickers offer the same three
   *  places — a flat catalog list could not say whether a pick costs nothing
   *  at all here or money per render at a provider, and this one named the
   *  provider and stopped. */
  const engine = useLocalEngine();
  /** …AND THE ROWS A KEY OF YOURS RE-ENABLES, which these chips did not carry.
   *  They write `settings.image_model` / `video_model` — the very fields
   *  project settings and the new-project form write, and both of those offer
   *  the byok plane — so a model picked there on your own key came back here
   *  as one nobody has a key for: the picker calling your own working model
   *  unavailable. */
  const marked = useMarkedCatalog(catalog);

  const videoModels = useMemo(() => {
    return [...marked, ...engine.rows]
      .filter((m) => m.kind === "video")
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.sort - b.sort);
  }, [marked, engine.rows]);

  const imageModels = useMemo(() => {
    return [...marked, ...engine.rows]
      .filter((m) => m.kind === "image")
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.sort - b.sort);
  }, [marked, engine.rows]);

  const resolvedDefaults = useMemo(
    () => resolveDefaults((project?.settings ?? null) as ProjectSettings | null),
    [project?.settings]);

  const [localVideoModel, setLocalVideoModel] = useState<string | null>(null);
  const [localImageModel, setLocalImageModel] = useState<string | null>(null);

  const activeVideoModel = localVideoModel ?? resolvedDefaults.video_model;
  const activeImageModel = localImageModel ?? resolvedDefaults.image_model;

  useEffect(() => {
    setLocalVideoModel(null);
    setLocalImageModel(null);
  }, [project?.id]);

  const selectedVideoObj = useMemo(
    () => videoModels.find((m) => m.id === activeVideoModel) ?? videoModels.find((m) => m.enabled),
    [videoModels, activeVideoModel]);

  const selectedImageObj = useMemo(
    () => imageModels.find((m) => m.id === activeImageModel) ?? imageModels.find((m) => m.enabled),
    [imageModels, activeImageModel]);

  const onSelectVideoModel = async (id: string) => {
    setLocalVideoModel(id);
    setAppDefaults({ video_model: id });
    if (project?.id) {
      await saveProjectSettings(project.id, { video_model: id }).catch(console.error);
    }
  };

  const onSelectImageModel = async (id: string) => {
    setLocalImageModel(id);
    setAppDefaults({ image_model: id });
    if (project?.id) {
      await saveProjectSettings(project.id, { image_model: id }).catch(console.error);
    }
  };

  /** Render quality, for the hosted rows that expose one — the same project
   *  field the settings modal and the context panel write. Only images have
   *  it (`qualityTiers` answers for OpenAI's rows), which is why the video
   *  chip's menu is given no knob rather than an inert one. */
  const onSelectImageQuality = async (q: Quality) => {
    setLocalImageQuality(q);
    setAppDefaults({ image_quality: q });
    if (project?.id) {
      await saveProjectSettings(project.id, { image_quality: q }).catch(console.error);
    }
  };
  const [localImageQuality, setLocalImageQuality] = useState<Quality | null>(null);

  /** The video LoRA stack and the dialogue mode — PROJECT fields the settings
   *  modal and the context panel already write; the render popover is a
   *  third door to the same two. Shown optimistically, like the models. */
  const [localVideoLoras, setLocalVideoLoras] = useState<LoraPick[] | null>(null);
  const [localDialogue, setLocalDialogue] = useState<DialogueMode | null>(null);
  useEffect(() => {
    setLocalVideoLoras(null); setLocalDialogue(null); setLocalImageQuality(null);
  }, [project?.id]);
  const onVideoLoras = async (v: LoraPick[]) => {
    setLocalVideoLoras(v);
    if (project?.id) await saveProjectSettings(project.id, { video_loras: v }).catch(console.error);
  };
  const onDialogueMode = async (m: DialogueMode) => {
    setLocalDialogue(m);
    if (project?.id) await saveProjectSettings(project.id, { dialogue_mode: m }).catch(console.error);
  };

  // Project switches are handled by remounting this whole component (see the
  // `key={project?.id}` at the call site in Workspace.tsx) rather than by
  // resetting state in an effect here: `threads` below is a useLiveQuery that
  // keeps its previous project's data on screen until the new fetch resolves,
  // so a same-instance reset raced that staleness and re-selected the old
  // project's most recent thread out from under itself.
  const { data: threads, reload: reloadThreads } = useLiveQuery(
    () => (project ? loadThreadSummaries(project.id) : Promise.resolve([] as ThreadSummary[])),
    ["chat_threads", "chat_messages"], [project?.id]);
  useEffect(() => {
    if (!threadId && !fresh && threads?.length) {
      // Never auto-open a One-shot Brief thread as the main Director chat:
      // doing so sends Director turns (with plan_storyboard and without
      // note_brief) into the wizard's Brief conversation.
      const pick = threads.find((t) => t.kind !== "wizard");
      if (pick) setThreadId(pick.id);
    }
  }, [threads, threadId, fresh]);
  const { data: messages, reload } = useLiveQuery(
    () => (threadId ? loadMessages(threadId) : Promise.resolve([] as ChatMessage[])),
    ["chat_messages"], [threadId]);
  // A turn on a *new* chat resolves in a closure made before the thread
  // existed, so the reload it captured re-runs "no thread → no messages" and
  // empties the transcript it was supposed to refresh. Call the current one.
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages, live]);

  // Grow the composer with its content, up to about eight lines, then scroll.
  // The floor is ONE line (20px), not the 40px the old bordered box needed —
  // the field has no frame of its own any more, so a floor above its content
  // is just dead space between the placeholder and the control row.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(184, Math.max(34, el.scrollHeight))}px`;
  }, [draft, ws.chatOpen, listening]);

  const thread = threads?.find((t) => t.id === threadId) ?? null;

  const newChat = () => {
    setThreadId(null); setFresh(true); setDraft(getChatDraft(project?.id, null)); setErr(null);
    setEditingMsgId(null); preEditDraftRef.current = null;
    setShowAll(false);
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  const openThread = (id: string) => {
    setThreadId(id); setFresh(false); setDraft(getChatDraft(project?.id, id)); setErr(null);
    setEditingMsgId(null); preEditDraftRef.current = null;
    setShowAll(false);
  };
  const removeThread = async (id: string) => {
    clearChatDraft(project?.id, id);
    await deleteThread(id).catch((e: Error) => setErr(e.message));
    if (id === threadId) {
      setThreadId(null); setFresh(false);
      setEditingMsgId(null); preEditDraftRef.current = null;
    }
    reloadThreads();
  };
  const commitRename = async (id: string) => {
    const title = renameDraft.trim();
    setRenaming(null);
    if (title) await renameThread(id, title).catch((e: Error) => setErr(e.message));
    reloadThreads();
  };

  // "Ask the director …" affordances elsewhere prefill the composer
  useEffect(() => {
    if (ws.dockDraft != null) {
      setDraft(ws.dockDraft);
      ws.set("dockDraft", null);
      setArrived(Date.now());
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.dockDraft]);

  /* ── attachments ────────────────────────────────────────────────────────
     A director you can only describe things to is a director working blind.
     Three ways in — drag a card or a block onto the composer, paste, or the
     `chatShelf` handoff from elsewhere in the app — and they all end at
     `attach`. */
  const attach = (a: Asset) =>
    setAttachments((cur) => cur.some((x) => x.kind === "asset" && x.id === a.id) ? cur : [...cur, {
      kind: "asset", id: a.id, b2_key: a.b2_key, media: mediaOf(a.kind),
      label: a.b2_key.split("/").pop() ?? undefined,
      ...(a.width ? { width: a.width } : {}),
      ...(a.height ? { height: a.height } : {}),
      ...(a.duration_ms ? { duration_ms: a.duration_ms } : {}),
    }]);

  const attachIds = async (ids: string[]) => {
    const fresh = ids.filter((id) => !attachments.some((x) => x.kind === "asset" && x.id === id));
    if (!fresh.length) return;
    try {
      const rows = await loadAssetsByIds(fresh);
      for (const id of fresh) { const a = rows.get(id); if (a) attach(a); }
    } catch (e) {
      setErr(`Could not attach that: ${String((e as Error).message).slice(0, 90)}`);
    }
  };

  const attachBlock = async (id: string) => {
    if (attachments.some((x) => x.kind === "block" && x.id === id)) return;
    // The label is what the chip and the stored `block_ref` read, and "b6" is
    // how every other surface (and the director's own tools) name a block.
    const { data } = await supabase.from("generation_blocks")
      .select("id,idx,t_start_ms,t_end_ms").eq("id", id).maybeSingle();
    const b = data as { idx: number; t_start_ms: number; t_end_ms: number } | null;
    setAttachments((cur) => cur.some((x) => x.kind === "block" && x.id === id) ? cur : [...cur, {
      kind: "block", id, idx: b?.idx,
      label: b ? blockRef(b.idx) : "block",
      ...(b ? { duration_ms: b.t_end_ms - b.t_start_ms } : {}),
    }]);
  };

  /** OS files: the canonical three-step rail — B2, then the registry
   *  (invariant #2), then the probe job that fills in dimensions. */
  const onUpload = async (files: FileList | File[] | null) => {
    const list = Array.from(files ?? []).filter((f) => /^(image|video|audio)\//.test(f.type));
    if (!list.length) return;
    for (const file of list) {
      setUploading(0);
      try {
        const key = `library/${Date.now()}_${file.name.replace(/[^\w.-]+/g, "_")}`;
        await uploadMedia(file, key, (p: number) => setUploading(p));
        const asset = await registerAsset({
          b2_key: key,
          kind: file.type.startsWith("video/") ? "video"
            : file.type.startsWith("audio/") ? "audio" : "image",
          project_id: project?.id ?? null, content_type: file.type, bytes: file.size,
          origin: "uploaded", tags: ["library"], meta: { original_name: file.name },
          ...(await probedUploadMeta(file)),   // don't wait on the pod for a length
        });
        await enqueueJob({ kind: "asset_ingest", lane: "cpu", priority: 60,
                           payload: { asset_id: asset.id } });
        attach(asset);
      } catch (e) {
        setErr(`Upload failed: ${String((e as Error).message).slice(0, 100)}`);
      } finally { setUploading(null); if (fileRef.current) fileRef.current.value = ""; }
    }
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files?.length) { void onUpload(e.dataTransfer.files); return; }
    const blockId = e.dataTransfer.getData("application/x-qamba-block");
    if (blockId) { void attachBlock(blockId); return; }
    const raw = e.dataTransfer.getData("application/x-qamba-asset");
    if (!raw) return;
    // Two payload shapes exist in the wild: the workspace grid and the refs
    // panel set a bare id, the legacy library page sets {"id":…}.
    let id = raw;
    try { id = (JSON.parse(raw) as { id: string }).id ?? raw; } catch { /* bare id */ }
    await attachIds([id]);
  };

  /** The store handoff, for surfaces that would rather push than be dragged
   *  from (see `shelfChat`). One-shot: consumed and cleared, like genPreset. */
  useEffect(() => {
    const ids = ws.chatShelf;
    if (!ids.length) return;
    ws.clearChatShelf();
    void attachIds(ids);
    setArrived(Date.now());
    requestAnimationFrame(() => inputRef.current?.focus());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.chatShelf]);

  /* ── situational context ────────────────────────────────────────────────
     One line per block of the open episode, live rather than cached-forever:
     block status is exactly what changes under you mid-render, and an index
     that says "planned" about a block you just watched finish is worse than
     no index.

     EVERY ROW CARRIES THE EPISODE IT WAS LOADED FOR, because `useLiveQuery`
     keeps the PREVIOUS deps' data on screen until the new fetch resolves — the
     same staleness the `key={project?.id}` remount exists to dodge one level
     up. Switch episode and type immediately and the context block named the
     NEW episode over the OLD one's blocks; worse, the stale-blocks bar below
     would have offered to re-render them, spending GPU time on an episode
     nobody was looking at. Compared rather than cleared, so nothing flickers
     empty on a refetch. */
  const { data: indexed } = useLiveQuery(
    () => (episode
      ? loadBlockIndex(episode.id).then((rows) => ({ episodeId: episode.id, rows }))
      : Promise.resolve({ episodeId: null as string | null, rows: [] as BlockIndexRow[] })),
    ["generation_blocks", "scenes"], [episode?.id], 1000);
  const blockIndex = indexed?.episodeId === (episode?.id ?? null) ? indexed.rows : null;

  /** How many cuts the episode has — the count alone, not the list. An
   *  episode holds several timelines and the director assumed one, so it read
   *  the block plan's total as "the timeline". The names of the OTHER cuts are
   *  `list_timelines`' job; carrying six of them in every turn's context would
   *  be noise around the one that is actually on screen. */
  const { data: cuts } = useLiveQuery(
    async () => {
      if (!episode) return { episodeId: null as string | null, count: 0 };
      const { count } = await supabase.from("timelines")
        .select("id", { count: "exact", head: true }).eq("episode_id", episode.id);
      return { episodeId: episode.id, count: count ?? 0 };
    },
    ["timelines"], [episode?.id], 1000);
  // Same provenance check as the index above: a count carried over from the
  // previous episode is a sentence about cuts this one does not have.
  const cutCount = cuts?.episodeId === (episode?.id ?? null) ? cuts.count : null;

  const situation = () => {
    const tl = useTimelineStore.getState();
    const pb = usePlaybackStore.getState();
    // The timeline store is only ever loaded by TimelineView and it is never
    // torn down, so on any other view — or after switching episode — it holds
    // somebody else's clips. Report it only when it is demonstrably THIS
    // episode's.
    const mine = !!episode && tl.timeline?.episode_id === episode.id;
    return buildChatContext({
      view: ws.view,
      project: project ? { title: project.title, medium: project.medium } : null,
      episode: episode ? { title: episode.title, idx: episode.idx } : null,
      clips: mine ? tl.clips.map((c) => ({
        id: c.id, block_id: c.block_id, label: c.label,
        t_start_ms: c.t_start_ms, duration_ms: c.duration_ms,
      })) : [],
      // Gated on the same `mine` check as the clips: naming a cut the store is
      // holding for another episode would be worse than saying nothing, since
      // `render_timeline` would then be handed a real id for the wrong film.
      timeline: mine && tl.timeline
        ? { id: tl.timeline.id, name: tl.timeline.name, cutCount: cutCount ?? null }
        : null,
      selectedClipId: mine ? tl.selectedClipId : null,
      // nowMs(), NOT playheadMs — the latter only commits on pause and seek,
      // so mid-playback it is wherever you last stopped.
      playheadMs: mine ? pb.nowMs() : null,
      playing: pb.playing,
      openSceneId: ws.openSceneId,
      editingBeatId: ws.editingBeatId,
      blocks: blockIndex ?? [],
      generationModels: {
        video: selectedVideoObj?.display_name ?? activeVideoModel,
        image: selectedImageObj?.display_name ?? activeImageModel,
      },
    });
  };

  /* ── stale blocks ───────────────────────────────────────────────────────
     OFF. `STALE_UI` is false (lib/staleBlocks says why), so the list below is
     empty, the notice bar hides itself at zero and the review popup is never
     reachable. Everything here is left wired rather than deleted: flipping the
     flag back brings the bar, its seconds estimate and the popup back exactly
     as they were.

     What it was: the notice bar's whole data source, off the block index this
     dock already keeps live for the situational context — no query of its own —
     with the queueing in StaleBlocksModal, because what to re-render is a
     per-block decision the fan-out spends real GPU time on and a bar has no
     room to name the blocks it would spend it on. */
  /** Run a turn read back off the transcript — the retry a reload survives.
   *  `pendingRef` is seeded so a second failure has the in-session path, and
   *  the context is the CURRENT screen: the one it was asked against went
   *  with the tab (see `StoredTurn`). */
  const retryFromRow = (m: ChatMessage) => {
    if (live) return;
    const turn = turnFromRow(m.content);
    if (!turn.text && !turn.attachments.length) return;
    pendingRef.current = {
      text: turn.text, attachments: turn.attachments as ChatAttachment[],
      context: situation(), pick: null,
    };
    void send({ retry: true, sawFailure: false });
  };

  /** The one message a retry is offered on: a trailing user turn nothing has
   *  answered. Suppressed while this dock is mid-turn — the hosted reply row
   *  is only written at the end, so every running turn looks unanswered. */
  const unansweredId = useMemo(
    () => (live ? null : unansweredTurnId(messages ?? [])),
    [messages, live]);

  /** Each user message -> the replies that answered it and what they wrote,
   *  so Edit and Revert can sit under the words that asked (COSTU-47). */
  const turns = useMemo(() => turnActions(messages ?? [], changesOf), [messages]);

  /** Edit a sent message: load its words and pictures into the composer so
   *  sending rewinds the conversation back to that message and replaces it. */
  const editFromRow = (m: ChatMessage) => {
    const t = turnFromRow(m.content);
    if (!editingMsgId) preEditDraftRef.current = { text: draft, attachments };
    setEditingMsgId(m.id);
    setDraft(t.text);
    if (project) setChatDraft(project.id, threadId, t.text);
    setAttachments(t.attachments as ChatAttachment[]);
    setErr(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const cancelEdit = () => {
    const prev = preEditDraftRef.current;
    setEditingMsgId(null);
    preEditDraftRef.current = null;
    if (prev) {
      setDraft(prev.text);
      if (project) setChatDraft(project.id, threadId, prev.text);
      setAttachments(prev.attachments);
    }
  };

  /** A reverted turn's own message, handed back to be edited and sent again.
   *  The draft is persisted the way typing persists it, so this survives a
   *  reload the same way anything else in the composer does. */
  const restoreTurn = (turn: { text: string; attachments: unknown[] }) => {
    setDraft(turn.text);
    if (project) setChatDraft(project.id, threadId, turn.text);
    setAttachments(turn.attachments as ChatAttachment[]);
    setNotice("Reverted — your message is back in the composer.", "info");
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  // Empty while `STALE_UI` is off (see lib/staleBlocks): `StaleNotice` hides
  // itself at zero and the review popup is gated on the same list, so this one
  // line takes both off the dock. The block index is untouched — the director
  // still reads a block's real status, and `rerender_stale` still works when it
  // is asked for by name.
  const staleBlocks = useMemo(
    () => (STALE_UI ? (blockIndex ?? []).filter((b) => b.status === "stale") : []),
    [blockIndex]);
  const staleSeconds = useMemo(
    () => staleBlocks.reduce((t, b) => t + Math.max(0, b.t_end_ms - b.t_start_ms) / 1000, 0),
    [staleBlocks]);
  const [staleOpen, setStaleOpen] = useState(false);
  /** The reply whose Revert was pressed, while its dialog is up: the journal
   *  to replay, which message it was, and whether it is the last exchange —
   *  only then does the conversation go back with the writes. */
  const [reverting, setReverting] = useState<
    { ops: Record<string, unknown>[]; messageId: string; isLast: boolean } | null>(null);
  // The popup takes its rows BY VALUE, so it closes itself once the list it was
  // opened for is empty — every one of them queued, or somebody re-rendered
  // them from the storyboard while it sat open.
  useEffect(() => {
    if (staleOpen && !staleBlocks.length) setStaleOpen(false);
  }, [staleOpen, staleBlocks.length]);

  const canSend = useMemo(
    () => !!project && (draft.trim().length > 0 || attachments.length > 0) && !live,
    [project, draft, live, attachments.length]);

  /** `opts.text` is a turn nobody typed (a clicked choice); `opts.retry`
   *  re-runs the turn that just failed, held whole in `pendingRef`. */
  const send = async (
    opts: { text?: string; retry?: boolean; sawFailure?: boolean } = {},
  ) => {
    if (!project || live) return;
    const held = opts.retry ? pendingRef.current : null;
    if (opts.retry && !held) return;
    if (!held && !opts.text && !canSend && !(listening && interim.trim())) return;
    // A turn can be pictures with no words ("what's wrong with this?"), so the
    // attachments count as content — but the wire still wants a sentence.
    // Pressing send mid-dictation sends what was heard, the words still being
    // guessed included — and stops listening.
    if (listening) recRef.current?.stop();
    const spoken = listening && interim.trim() ? `${draft.trim()} ${interim.trim()}`.trim() : draft.trim();
    const typed = held?.text ?? opts.text ?? spoken;
    const text = typed || (attachments.length ? "Take a look at this." : "");
    if (!text) return;
    const sending = held?.attachments ?? attachments;
    const pick = held?.pick ?? pickRef.current;
    // Where the user is, compiled fresh per turn — it describes the screen at
    // the moment of asking, and a stale one is worse than none. A RETRY keeps
    // the one it was asked with: same words, same screen, same answer.
    const context = held?.context ?? situation();
    pendingRef.current = { text, attachments: sending, context, pick };
    if (!held && !opts.text) {
      setDraft("");
      clearChatDraft(project.id, threadId);
    }
    setErr(null); setNotice(null); setLive({ text: "", tools: [] });
    if (!held && !opts.text && editingMsgId && threadId) {
      const editId = editingMsgId;
      setEditingMsgId(null);
      preEditDraftRef.current = null;
      try {
        await truncateThreadFrom(threadId, editId);
        reloadRef.current();
      } catch (e) {
        setLive(null);
        setErr(describeDirectorError(String((e as Error).message || e)));
        return;
      }
    }
    // A RETRY ANSWERS THE MESSAGE THAT IS ALREADY THERE, and clears the failed
    // reply left in front of it — see `prepareRetry`, which is also what
    // decides whether this turn's row was ever written. Best effort: a
    // transcript that could not be tidied is a duplicated turn, which is
    // better than a retry that refuses to run.
    let resume = false;
    if (held) {
      try {
        // `sawFailure` is the difference between the two retries and it
        // decides what the rows after the user's message MEAN. In session the
        // error is on screen, so they are a failure marker and clearing them
        // is right; from the transcript after a reload the tab knows nothing,
        // so the same rows are a real reply — which this must refuse to
        // delete. See `retryPlan`.
        const r = await prepareRetry(threadId, text, { failed: opts.sawFailure !== false });
        if (r.answered) {
          setLive(null);
          setNotice("That turn was answered while you were away — nothing to retry.", "info");
          reloadRef.current();
          return;
        }
        resume = r.resume;
      } catch (e) {
        console.warn("retry: could not tidy the transcript", e);
      }
    }
    // A STREAM THAT REPORTS AN ERROR IS NOT A TURN THAT SUCCEEDED. The hosted
    // handler has its headers out by the time a backend chain is exhausted, so
    // a rate limit arrives as {t:"error"} and the promise below RESOLVES —
    // which used to run the clear-on-success path and eat the pictures the
    // turn was carrying, leaving nothing to retry with.
    let failed = false;
    try {
      const req = {
        project_id: project.id, episode_id: episode?.id, thread_id: threadId, text, backend,
        context,
        // What the VIDEO chip says right now. The pick is saved to the project
        // too, but a turn sent in the same breath would read the row before
        // that landed — and the picker deciding nothing is the bug this fixes.
        ...(activeVideoModel ? { video_model: activeVideoModel } : {}),
        ...(resume ? { resume: true } : {}),
        ...(sending.length ? { attachments: sending } : {}),
      };
      const onEv = (ev: DirectorEvent) => {
          if (ev.t === "thread") {
            clearChatDraft(project.id, null);
            setThreadId(ev.id);
            setFresh(false);
          }
          else if (ev.t === "delta") setLive((s) => s && { ...s, text: s.text + ev.text });
          else if (ev.t === "tool") {
            setLive((s) => s && {
              ...s,
              tools: ev.status === "run"
                ? [...s.tools, { name: ev.name, status: "run" }]
                : s.tools.map((t) => (t.name === ev.name ? { ...t, status: ev.status } : t)),
            });
            // A block the turn just added or re-rendered holds its place on
            // the open cut right away — the pre-insert the timeline's own
            // extend/chain perform — so "it queued a block but the timeline
            // shows nothing" stops being true for the minutes a render takes.
            // Only for a NEW block: a re-render's clip is already on the lane
            // and the sync repoints it when the take lands.
            if (ev.status === "ok" && ev.block_id && ev.name === "add_block") {
              void placeBlockPlaceholder(ev.block_id).then((r) => {
                if (r === "failed") setNotice("The new block is queued, but its placeholder could not be drawn — it lands on the cut when the render finishes.");
              });
            }
          } else if (ev.t === "fallback") {
            // The turn is still running on the next provider — a notice, not
            // an error, and worth saying because the tools may have gone with it.
            setNotice(`${backendLabel(ev.from)} was ${ev.reason} — continuing on ${
              backendLabel(ev.to)}${ev.note ? ` (${ev.note})` : ""}.`);
          } else if (ev.t === "error") { failed = true; setErr(describeDirectorError(ev.message)); }
      };
      // ONE PATH. The turn is answered on this machine — the picked backend's
      // own key, or the Ollama on loopback — and refused with a reason when
      // neither can. The rows it writes are the same rows either way, which is
      // what makes the transcript below render without branching.
      //
      // If the user explicitly opened an unplanned One-shot Brief thread here,
      // keep it on the Brief interview toolset (`note_brief`, not `plan_storyboard`)
      // so the conversation still populates "Picked up so far" and never jumps
      // straight to queueing a storyboard before they click "Plan storyboard".
      const wiz = (thread?.wizard ?? null) as { step?: number; plan_job_id?: string | null;
        experts?: string[]; length_s?: number } | null;
      const isBriefInterview = thread?.kind === "wizard"
        && !wiz?.plan_job_id
        && Number(wiz?.step ?? 1) <= 1;
      if (isBriefInterview) {
        await queueLocalBriefTurn({
          ...req, project,
          ...(wiz?.experts ? { experts: wiz.experts } : {}),
          ...(wiz?.length_s ? { length_s: wiz.length_s } : {}),
        }, onEv);
      } else {
        await queueLocalDirectorTurn({ ...req, project }, onEv,
          pick ? { extraBlocks: [pick] } : {});
      }
      // Only once the turn is away, and only if it did not report an error on
      // the way: clearing regardless is what left a failed turn with its words
      // gone and its pictures gone, so the only way back was to type it again.
      if (!failed) {
        setAttachments([]);
        pickRef.current = null;
        pendingRef.current = null;
      }
    } catch (e) {
      setErr(describeDirectorError(String((e as Error).message || e)));
    } finally {
      setLive(null); reloadRef.current(); reloadThreads();
    }
  };

  /** The director asked a question and offered its own answers. Clicking one
   *  is an ordinary user turn — the text is what both backends read in
   *  history, and the structured block beside it is what a tool-driving
   *  worker can act on without re-parsing English. Deliberately NOT a direct
   *  tool call from the browser: invariant #1 says work is a jobs row, and the
   *  director is the thing that decides to queue one. */
  const pickChoice = (o: ChoiceOption, question: string) => {
    if (live) return;
    pickRef.current = {
      type: "choice_pick", option_id: o.id, label: o.label,
      ...(question ? { question } : {}),
      ...(o.tool ? { tool: o.tool } : {}),
      ...(o.args ? { args: o.args } : {}),
    };
    // Passed explicitly rather than staged in the composer: setState is not
    // synchronous, so writing the draft and sending on the same tick would
    // send whatever was in the box before the click.
    void send({ text: `I pick: ${o.label}${o.detail ? ` — ${o.detail}` : ""}` });
  };

  const toggleMic = () => {
    if (listening) { recRef.current?.stop(); return; }
    const w = window as unknown as Record<string, unknown>;
    const Ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as (new () => SpeechRecognitionLike) | undefined;
    if (!Ctor) { setErr("Dictation needs Chrome or Edge — this browser has no speech recognition."); return; }
    const rec = new Ctor();
    rec.lang = "en-US"; rec.continuous = true; rec.interimResults = true;
    // FINAL words join the draft once; the words still being guessed are held
    // apart and shown greyed. Appending every interim result (what this did
    // before) wrote each phrase into the box several times over.
    const base = draft.trimEnd();
    let finals = "";
    rec.onresult = (ev) => {
      let pending = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        const t = r[0]?.transcript ?? "";
        if (r.isFinal === false) pending += t;
        else finals = [finals, t.trim()].filter(Boolean).join(" ");
      }
      setDraft([base, finals].filter(Boolean).join(base && finals ? " " : ""));
      setInterim(pending.trim());
    };
    rec.onerror = (ev) => {
      if (ev?.error === "not-allowed" || ev?.error === "service-not-allowed") {
        setErr("Dictation needs the microphone — allow it for this site and try again.");
      }
    };
    rec.onend = () => {
      setListening(false);
      setInterim("");
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    recRef.current = rec;
    try {
      rec.start();
      setListening(true);
      setListenStart(Date.now());
    } catch (e) {
      setErr(`Dictation could not start: ${String((e as Error).message ?? e).slice(0, 80)}`);
    }
  };

  /* ── live job rows ──────────────────────────────────────────────────────
     Every job the transcript queued, in ONE query: a progress card per job
     each running its own would refetch the whole table once per card on
     every progress tick. The newest 24 are enough — older cards read their
     last known state from the receipt. */
  const jobIds = useMemo(() => {
    const ids: string[] = [];
    for (const m of messages ?? []) {
      for (const b of (Array.isArray(m.content) ? m.content : []) as Block[]) {
        const id = b.type === "tool_result" ? b.result?.job_id : null;
        if (id && !ids.includes(id)) ids.push(id);
      }
    }
    return ids.slice(-24);
  }, [messages]);
  const jobKey = jobIds.join(",");
  const { data: jobRows } = useLiveQuery(
    () => (jobIds.length ? loadJobsByIds(jobIds) : Promise.resolve([] as JobProgress[])),
    ["jobs"], [jobKey], 800);
  const jobMap = useMemo(() => new Map((jobRows ?? []).map((j) => [j.id, j])), [jobRows]);
  const blockMap = useMemo(() => new Map((blockIndex ?? []).map((b) => [b.id, b])), [blockIndex]);
  const onCancelJob = async (id: string) => {
    try { await cancelJob(id); } catch (e) { setErr(`Could not cancel: ${String((e as Error).message).slice(0, 90)}`); }
  };

  /* ── live active plan_storyboard job ────────────────────────────────────
     If the user closed One-shot while Storyboard planning is in flight, keep
     a one-click banner visible at the top of the director column so they can
     jump straight back into One-shot progress. */
  const { data: activePlanJob } = useLiveQuery(
    async () => {
      if (!project?.id) return null;
      const { data } = await supabase.from("jobs")
        .select("id,status,payload")
        .eq("project_id", project.id)
        .eq("kind", "llm_task")
        .in("status", ["queued", "running"])
        .order("created_at", { ascending: false })
        .limit(10);
      return ((data ?? []) as { id: string; status: string; payload?: { task?: string } | null }[])
        .find((j) => j.payload?.task === "plan_storyboard") ?? null;
    },
    ["jobs"], [project?.id], 1200,
  );

  /* ── the step bar ───────────────────────────────────────────────────────*/
  const steps = useEpisodeSteps(project?.id, episode?.id, blockIndex, threads);
  const base = project && episode ? `/project/${project.id}/ep/${episode.id}` : null;
  const onStep = (id: StepId) => {
    // Brief is the guide's own page (one-shot as a workspace route); Render
    // without an episode to show has only the guide's step to offer.
    if (id === "brief" || (id === "render" && !base)) {
      if (project) nav(guideHref(project.id, episode?.id ?? null, id));
      return;
    }
    if (!base) return;
    nav(`${base}/${id === "cast" ? "bible" : id === "storyboard" ? "storyboard"
      : id === "render" ? "render" : "watch"}`);
  };

  /** A reply's own undo: the revert its turn offers under the question,
   *  keyed back from the reply. */
  const undoFor = useMemo(() => {
    const m = new Map<string, () => void>();
    for (const t of turns.values()) {
      if (t.ops && t.lastReplyId && !t.settling) {
        const id = t.lastReplyId;
        const ops = t.ops;
        const isLast = t.isLast;
        m.set(id, () => setReverting({ ops, messageId: id, isLast }));
      }
    }
    return m;
  }, [turns]);

  if (variant === "drawer" && !ws.chatOpen) return null;

  const currentBackend = DIRECTOR_BACKENDS.find((b) => b.id === backend) ?? DIRECTOR_BACKENDS[0];
  const all = messages ?? [];
  const SHOWN = 40;
  const hidden = showAll ? 0 : Math.max(0, all.length - SHOWN);
  const visible = hidden ? all.slice(hidden) : all;
  // The interview that wrote the brief, cast and storyboard lives in its own
  // (wizard) thread. From any other thread it is one click away.
  const wizardThread = (threads ?? []).find((t) => t.kind === "wizard" && t.id !== threadId);
  const effVideoLoras = localVideoLoras ?? resolvedDefaults.video_loras;
  const effDialogue = localDialogue ?? resolvedDefaults.dialogue_mode;
  const effQuality = localImageQuality ?? resolvedDefaults.image_quality;
  const videoBrand = selectedVideoObj ? brandForModel(selectedVideoObj) : null;
  const elapsed = listening ? Math.max(0, Math.floor((Date.now() - listenStart) / 1000)) : 0;

  const threadControls = (withNew: boolean) => (
    <>
      {project && (
        <button type="button" className={"qs-dk-ico" + (activePlanJob ? " active" : "")}
                title={activePlanJob
                  ? "Storyboard is planning. Open One-shot to read the draft as it is written."
                  : "Open One-shot: Brief, Cast and world, Storyboard, Render"}
                aria-label={activePlanJob ? "Open One-shot (planning)" : "Open One-shot"}
                onClick={() => nav(guideHref(project.id, episode?.id ?? null))}>
          {activePlanJob
            ? <Loader2 size={15} className="ns-spin" aria-hidden />
            : <Sparkles size={15} strokeWidth={1.6} aria-hidden />}
        </button>
      )}
      <Dropdown width={318} align="right" maxHeight={420}
        trigger={({ toggle, open }) => (
          <button type="button" className="qs-dk-ico" onClick={toggle} disabled={!project}
                  aria-expanded={open} aria-haspopup="menu"
                  title={`Chats · ${fresh || !thread ? "a new chat" : threadName(thread)} · ${threads?.length ?? 0} in this project`}
                  aria-label="Chat history">
            <History size={16} strokeWidth={1.5} />
          </button>
        )}>
        {(close) => (
          <>
            <button className="ws-menu-row" onClick={() => { close(); newChat(); }}>
              <Plus size={14} style={{ color: "var(--acc)", flex: "none" }} />
              <span style={{ flex: 1, fontSize: 13 }}>New chat</span>
            </button>
            <div className="ws-menu-sep" />
            <div className="ws-menu-label">Chats in this project · {threads?.length ?? 0}</div>
            {(threads ?? []).map((t) => (
              <div key={t.id} className={"ws-threadrow" + (t.id === threadId ? " on" : "")}>
                {renaming === t.id ? (
                  <input className="ws-input" autoFocus value={renameDraft}
                         style={{ flex: 1, height: 30, fontSize: 13, padding: "0 9px" }}
                         onChange={(e) => setRenameDraft(e.target.value)}
                         onBlur={() => void commitRename(t.id)}
                         onKeyDown={(e) => {
                           e.stopPropagation();
                           if (e.key === "Enter") void commitRename(t.id);
                           if (e.key === "Escape") setRenaming(null);
                         }} />
                ) : (
                  <>
                    <button className="body" onClick={() => { close(); openThread(t.id); }}>
                      <span className="t">{t.kind === "wizard" ? `Brief · ${threadName(t)}` : threadName(t)}</span>
                      <span className="s num">
                        {ago(t.updated_at)} · {t.turns} message{t.turns === 1 ? "" : "s"}
                        {t.backend ? ` · ${backendModelName(t.backend)}` : ""}
                      </span>
                    </button>
                    <button className="act" title="Rename" aria-label={`Rename ${threadName(t)}`}
                            onClick={() => { setRenaming(t.id); setRenameDraft(threadName(t)); }}>
                      <Pencil size={13} />
                    </button>
                    <button className="act danger" title="Delete this chat and its messages"
                            aria-label={`Delete ${threadName(t)}`}
                            onClick={() => void removeThread(t.id)}>
                      <Trash2 size={13} />
                    </button>
                  </>
                )}
              </div>
            ))}
            {threads && !threads.length && (
              <div className="ws-menu-empty">No chats yet — the first message starts one.</div>
            )}
          </>
        )}
      </Dropdown>
      {/* The column's step bar has room for one control, and the history
          menu's first row is "New chat"; the drawer's header has room for
          both. */}
      {withNew && (
        <button type="button" className="qs-dk-ico" title="New chat" aria-label="New chat"
                disabled={!project} onClick={newChat}>
          <SquarePen size={16} strokeWidth={1.5} />
        </button>
      )}
    </>
  );

  return (
    <aside className={"ws-dock qs-dock " + (variant === "column" ? "qs-dock-col" : "qs-dock-drawer")
                      + (ws.dockLifted ? " lifted" : "")}
           aria-label="Conversation with the director">
      {variant === "column" ? (
        <StepBar data={steps} onStep={project ? onStep : undefined} extra={threadControls(false)} />
      ) : (
        <header className="qs-dk-head">
          <div className="who">
            <span className="qs-dk-ht">Director</span>
            <span className="qs-dk-hs" title={fresh || !thread ? "New chat" : threadName(thread)}>
              {fresh || !thread ? "New chat" : threadName(thread)}
            </span>
          </div>
          {threadControls(true)}
          <button type="button" className="qs-dk-ico" title="Close the director" aria-label="Close the director"
                  onClick={() => ws.toggle("chatOpen")}>
            <X size={16} strokeWidth={1.5} />
          </button>
        </header>
      )}

      {activePlanJob && project && (
        <button type="button" className="qs-dk-planbar"
                onClick={() => nav(guideHref(project.id, episode?.id ?? null))}>
          <Loader2 size={14} className="ns-spin" aria-hidden />
          <span className="tx">Storyboard is planning…</span>
          <span className="cta">Read the draft</span>
        </button>
      )}

      <div className="qs-dk-thread ns-scroll" ref={scrollRef}>
        {hidden > 0 ? (
          <button type="button" className="qs-dk-more" onClick={() => setShowAll(true)}>
            Show {hidden} earlier message{hidden === 1 ? "" : "s"}
          </button>
        ) : wizardThread && (
          <button type="button" className="qs-dk-more" onClick={() => openThread(wizardThread.id)}
                  title="Open the one-shot interview this episode was planned in">
            Show the brief, cast and storyboard conversation
          </button>
        )}
        {!project && <p className="qs-dk-prose dim">Open a project to talk to the director.</p>}
        {project && !all.length && !live && (
          <p className="qs-dk-prose dim">
            Brief me like a director. I can plan storyboards, design VFX frames, evolve the
            bible, and queue retakes or renders.
          </p>
        )}
        {visible.map((m) => {
          const turn = m.role === "user" ? turns.get(m.id) : undefined;
          // Nothing is offered on a turn that is still being written: a
          // half-streamed reply's journal is not the whole of what it did.
          const settled = !live && !turn?.settling;
          return (
            <Msg key={m.id} m={m}
                 onOpenAsset={(assetId) => ws.openModal({ kind: "asset", assetId })}
                 onOpenBlock={(blockId) => ws.openModal({ kind: "takes", blockId })}
                 onPickChoice={pickChoice}
                 turn={settled ? turn : undefined}
                 onEdit={m.role === "user" && !live ? () => editFromRow(m) : undefined}
                 onRevert={!settled || !turn?.lastReplyId ? undefined
                   : (ops) => setReverting({ ops, messageId: turn.lastReplyId!, isLast: turn.isLast })}
                 onRetry={m.id === unansweredId ? () => retryFromRow(m) : undefined}
                 jobs={jobMap} onCancelJob={onCancelJob} blocks={blockMap}
                 onRetakeBlock={(blockId) => ws.openModal({ kind: "prompt", blockId })}
                 onUndo={m.role !== "user" && !live ? undoFor.get(m.id) : undefined} />
          );
        })}
        {live && (
          <div className="qs-dk-msg a" aria-live="polite">
            {live.tools.map((t, i) => (
              <div key={i} className={"qs-dk-tools" + (t.status === "run" ? " run" : t.status === "err" ? " bad" : "")}>
                {t.status === "run" ? <Loader2 size={14} className="ns-spin" aria-hidden />
                  : t.status === "err" ? <X size={14} strokeWidth={1.75} aria-hidden />
                  : <Check size={14} strokeWidth={1.75} aria-hidden className="ok" />}
                <span>{t.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())}</span>
              </div>
            ))}
            {live.text && <div className="qs-dk-prose"><Markdown text={live.text} /></div>}
            {!live.text && <Loader2 size={14} className="ns-spin qs-dk-spin" aria-label="Thinking" />}
          </div>
        )}
        {notice && (
          <div className={"qs-dk-notice " + notice.tone} role="status">
            {notice.tone === "info"
              ? <Check size={14} strokeWidth={1.75} aria-hidden className="ok" />
              : <AlertTriangle size={14} strokeWidth={1.5} aria-hidden />}
            <span>{notice.text}</span>
            <button type="button" aria-label="Dismiss" className="x" onClick={() => setNotice(null)}>
              <X size={14} strokeWidth={1.5} aria-hidden />
            </button>
          </div>
        )}
        {/* The turn is still here — the words, the pictures and the screen it
            was asked against — so a rate limit costs a click rather than
            retyping it. */}
        {err && (
          <ErrorRow message={err} busy={!!live}
                    onRetry={pendingRef.current ? () => void send({ retry: true }) : undefined} />
        )}
      </div>

      {/* Blocks whose plan moved on since they last rendered. It reads the
          block index this dock already keeps live for the situational context,
          so it costs no query of its own — and it answers, from the graph, the
          question the director used to have to ASK in prose and wait for a
          typed reply to. */}
      <StaleNotice count={staleBlocks.length} seconds={staleSeconds}
                   onReview={() => setStaleOpen(true)} />

      {staleOpen && !!staleBlocks.length && (
        <StaleBlocksModal blocks={staleBlocks}
                          projectId={project?.id} episodeId={episode?.id}
                          onClose={() => setStaleOpen(false)}
                          onQueued={(msg) => { setErr(null); setNotice(msg, "info"); }} />
      )}
      {reverting && (
        <RevertTurnDialog ops={reverting.ops} threadId={threadId}
                          messageId={reverting.messageId} isLast={reverting.isLast}
                          onCancel={() => setReverting(null)}
                          onRestore={restoreTurn}
                          onDone={() => { setReverting(null); reloadRef.current(); }} />
      )}
      {pickerOpen && project && (
        <AssetPickerModal projectId={project.id} title="Add a reference to this message"
                          context="The director sees what you attach with your next message."
                          multi kindFilter="all"
                          used={new Set(attachments.filter((a) => a.kind === "asset").map((a) => a.id))}
                          onPick={(picks) => { for (const p of picks) attach(p.asset); setArrived(Date.now()); }}
                          onClose={() => { setPickerOpen(false); requestAnimationFrame(() => inputRef.current?.focus()); }} />
      )}


      {editingMsgId && (
        <div className="qs-dk-notice info" role="status" style={{ margin: "0 16px 6px" }}>
          <Pencil size={13} strokeWidth={1.6} aria-hidden />
          <span>Editing message — sending will rewind the chat to here.</span>
          <button type="button" className="x" onClick={cancelEdit}
                  style={{ fontSize: 12, textDecoration: "underline", textUnderlineOffset: 3 }}>
            Cancel
          </button>
        </div>
      )}

      {/* Multi-line: a director's brief is a paragraph, and a single-line input
          hid everything but the tail of it while you were writing. Enter still
          sends (that is the muscle memory); Shift+Enter breaks the line. */}
      <DirectorComposer
        enabled={!!project} phone={phone}
        draft={draft} onDraft={setDraft} inputRef={inputRef}
        onPasteFiles={(e) => {
          const files = clipboardMediaFiles(e.clipboardData);
          if (!files.length) return;   // ordinary text paste
          e.preventDefault();
          void onUpload(files);
        }}
        onSend={() => void send()}
        canSend={canSend || (listening && !!(draft.trim() || interim.trim()))}
        attachments={attachments}
        onRemove={(a) => setAttachments((cur) => cur.filter((x) => !(x.kind === a.kind && x.id === a.id)))}
        uploading={uploading}
        onPickLibrary={() => setPickerOpen(true)}
        onUploadFile={() => fileRef.current?.click()}
        listening={listening} interim={interim} micLabel={micLabel} elapsed={elapsed}
        barsRef={barsRef} onToggleMic={toggleMic}
        pillRef={pillRef} pillBrand={videoBrand}
        pillName={shortModelName(selectedVideoObj?.display_name ?? prettyId(activeVideoModel), "H3")}
        pillTitle={`How this episode renders — video on ${selectedVideoObj?.display_name ?? activeVideoModel}, `
          + `images on ${selectedImageObj?.display_name ?? activeImageModel}, director ${currentBackend.label}`}
        popOpen={popOpen} onTogglePop={() => setPopOpen((o) => !o)}
        arrived={!!arrived} dragOver={dragOver}
        dropHandlers={{
          onDragOver: (e) => { e.preventDefault(); setDragOver(true); },
          onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false); },
          onDrop: (e) => void onDrop(e),
        }}
        popover={
          <DirectorRenderPopover
            open={popOpen} onClose={() => setPopOpen(false)} triggerRef={pillRef}
            phone={phone} desktop={desktop} projectId={project?.id ?? null}
            videoModels={videoModels}
            videoModel={selectedVideoObj} imageModel={selectedImageObj}
            videoValue={activeVideoModel} imageValue={activeImageModel}
            videoMenu={(models, done) => (
              <TieredModelMenu models={models} value={activeVideoModel}
                               onPick={(id) => { void onSelectVideoModel(id); done(); }}>
                <EngineNote engine={engine} />
              </TieredModelMenu>
            )}
            imageMenu={(done) => (
              <TieredModelMenu models={imageModels} value={activeImageModel}
                               onPick={(id) => { void onSelectImageModel(id); done(); }}
                               quality={effQuality}
                               onQuality={(q) => void onSelectImageQuality(q)}>
                <EngineNote engine={engine} />
              </TieredModelMenu>
            )}
            backend={backend}
            backendMenu={(done) => <BackendMenu value={backend} onPick={setBackend} close={done} />}
            dialogueMode={effDialogue} onDialogueMode={project ? (m) => void onDialogueMode(m) : null}
            videoLoras={effVideoLoras} onVideoLoras={project ? (v) => void onVideoLoras(v) : null}
            aspect={resolvedDefaults.aspect}
            onOpenSettings={project ? () => ws.openModal({ kind: "projectSettings", projectId: project.id }) : undefined}
            onOpenWorkflows={() => nav(base ? `${base}/workflows` : "/workflows")}
          />
        } />

      <input ref={fileRef} type="file" hidden multiple accept="image/*,video/*,audio/*"
             onChange={(e) => void onUpload(e.target.files)} />
    </aside>
  );
}
