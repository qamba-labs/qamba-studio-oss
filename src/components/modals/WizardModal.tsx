// One-shot wizard (design: 1180px, full height, 4 steps with green-check
// stepper). Real mechanics = the M5 pipeline: the brief conversation feeds an
// llm_task plan_storyboard (tier 2 — approve first) at "Confirm and plan";
// the plan writes scenes/beats + draft bible entries and queues ref sheets;
// "Queue the episode" approves the storyboard and enqueues launch_render.
// Both tiers now reach the explicit model and render review before launch.
//
// Step 1 is a real agent turn, not a canned prompt list: /api/director/brief
// (an llm_task the browser queues, for a local model) runs the director as an
// interviewer with the note_brief tool, and everything it establishes lands in
// chat_threads.brief. The panel under the transcript renders that row, so what
// you see picked up is literally what gets handed to the planner.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, ArrowUp, Ban, Check, ChevronDown, ChevronRight, Clapperboard, Clock, Cpu, File,
  FileText, Film, GripVertical, HardDrive, Image as ImageIcon, ImagePlus, LayoutGrid, Loader2, Lock, Maximize2,
  MessageSquare, Mic, MicOff, Minimize2, Music, Paperclip, Pause, Pencil, Play, Plus, RefreshCw, Send,
  Sparkles, Trash2, Upload, Users, X,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useWorkspaceStore, type Modal } from "../../stores/useWorkspaceStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { useIsAdmin } from "../../lib/auth";
import { useVideoLoras } from "../../hooks/useVideoLoras";
import { planHere, planLanesHere, plannerInstalled,
         podStillNeeded, speechProvidersHere } from "../../lib/desktopPlanner";
import { isLocalId, tierOf, qualityTiers, type ModelTier, type Quality } from "../../lib/localModels";
import TieredModelMenu, { TierIcon } from "../ui/TieredModelMenu";
import { breezeStatus, type BreezeStatus } from "../../lib/breezeLocal";
import { qwenStatus, type QwenStatus } from "../../lib/qwenLocal";
import { LOCAL_ENGINES } from "../../lib/speechProviders";
import { detectHardware, isDesktop } from "../../lib/desktop";
import { byIds, useDragReorder } from "../../hooks/useDragReorder";
import { supabase, mediaUrl } from "../../lib/supabase";
import { assetUrl, loadGenerationSource, registerAsset } from "../../lib/db/assets";
import DeleteSceneDialog from "./DeleteSceneDialog";
import PanelRegenModal from "./PanelRegenModal";
import { probedUploadMeta } from "../../lib/mediaProbe";
import { cancelJob, enqueueJob } from "../../lib/db/jobs";
import { isLocalProject } from "../../lib/localPlane";
import { modelKeyOf, resolveDefaults } from "../../lib/projectSettings";
import { useSheetModels } from "../../hooks/useSheetModels";
import { useLocalEngine } from "../../hooks/useLocalEngine";
import { useByok } from "../../hooks/useByok";
import { providersFor } from "../../lib/byokProviders";
import WizardModelPicker from "./WizardModelPicker";
import DialogueModePicker from "../ui/DialogueModePicker";
import { dialogueModeParams, type DialogueMode } from "../../lib/dialogueMode";
import {
  VIDEO_CHOICES, VOICE_BLURBS, VOICE_CHOICES, defaultChoice, localReason,
  parsePick, pickOf, pickedOffer, videoOffers, voiceOffers, voicePlanFields,
  voiceRefEngine, type WizardFacts, type WizardVoiceId,
} from "../../lib/wizardModels";
import { loadCatalog } from "../../lib/catalog";
import ImageModelPicker, { styleLoras, takesRefine, validLoras } from "../ui/ImageModelPicker";
import CastWorldRefsBar, { type RefEntry } from "./CastWorldRefsBar";
import RedrawSheetsDialog from "./RedrawSheetsDialog";
import CastWorldVoiceBar from "./CastWorldVoiceBar";
import PlanAutoCard from "./PlanAutoCard";
import { autoForTier, planAutoFlags, reviewFirstPlanMode, toggleAuto, type AutoKey } from "../../lib/planAuto";
import { createWizardLaunchGate } from "../../lib/wizardLaunch";
import {
  assignVoices, pickTtsVoice, providerForEntry, speakingRoles, voiceRefPayload, type SpeakingRole,
} from "../../lib/voiceRefs";
import { EL_VOICES } from "../../lib/elVoices";
import BackendMenu from "../ui/BackendMenu";
import {
  confirmDraftSession, deleteDraftEntry, deleteThread, detachRef,
  discardDraftSession, loadBible, loadBibleAssets,
  loadMessages, loadStoryboardFull, loadWizardSessions, reorderScenes, saveWizardState,
  storyboardsForEpisode, truncateThreadFrom, type ThreadSummary,
} from "../../lib/db/director";
import { turnFromRow } from "../../lib/directorRetry";
import {
  MEDIA, castWorldContext, pickGuideSession, pickResumeSession, sessionStatus,
  sessionTitle, storyboardContext, wizardStateFrom, wizardStateTo,
} from "../../../director/wizard_session.js";
import { createEpisode, loadEpisodes, mainEpisode } from "../../lib/db/projects";
import { uploadMedia } from "../../lib/upload";
import { beatImageId, panelDefaults, queueBeatPanel, queueScenePanels, queueSceneStill } from "../../lib/panels";
import ScenePanelGrid from "../shell/ScenePanelGrid";
import type { ProjectSettings } from "../../lib/projectSettings";
import { buildPersona } from "../../../director/personas.js";
import {
  EXPERTS, briefIsEmpty, briefListGroups, briefReadiness, briefToPlan, dropFromBriefList, openingLine,
} from "../../../director/brief.js";
import {
  DIRECTOR_BACKENDS, backendLabel, describeDirectorError, enhancePrompt,
  pipelineBackendId, queueLocalBriefTurn, queueLocalDirectorTurn,
  type ChatAttachment, type DirectorEvent,
} from "../../lib/director";
import {
  getWizardDraft, setWizardDraft, clearWizardDraft,
  getWizardSideDraft, setWizardSideDraft, clearWizardSideDraft,
} from "../../lib/draftStore";
import { Markdown } from "../../lib/markdown";
import { ago } from "../../lib/time";
import Dropdown from "../ui/Dropdown";
import Lightbox, { stepIndex } from "../ui/Lightbox";
import BibleEntryModal from "./BibleEntryModal";
import NewEntryModal from "./NewEntryModal";
import ReplanModal, { type ReplanChoice } from "./ReplanModal";
import { replanBlocker, replanJob } from "../../lib/replan";
import PlanDraftBoard from "../shell/PlanDraftBoard";
import { GUIDE_STEPS, STEP_LABEL, guideHref, guideStatus, guideTabHref, stepAt, stepNumber, type GuideStep } from "../../lib/guide";
import SceneEditorModal from "./SceneEditorModal";
import { estimateBatch, loadTimings, type EtaEstimate } from "../../lib/eta";
import RenderTimeCard from "../ui/RenderTimeCard";
import { localTimingRows } from "../../lib/localTimings";
import { DEFAULT_WARMUP_F, MAX_FRAMES, msToFramesCeil } from "../../lib/h3timing";
import { blockLimits, gridLimits, padFrames } from "../../../director/video_capabilities.js";
import { activeVideoModel } from "../../../director/modelGuide.js";
import { blockCap } from "../../lib/renderPreflight";
import { useHardware } from "../../hooks/useHardware";
import { ST } from "../shell/ContextPanel";
import type { Asset, Beat, BibleEntry, ChatMessage, Episode, Job, JobLane, ModelCatalogRow, Project, Scene } from "../../lib/db/types";
import WizardRenderProgress from "./WizardRenderProgress";
import { Ambient } from "../../routes/workspace/ChatChrome";
import "../../styles/wizard-render.css";
// .ps-adv (the Advanced disclosure on step 1) is the settings rail's own.
import "../../styles/redesign.css";
import "../../styles/qs-wizard.css";

function formatFileSize(bytes?: number | null): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function docBadge(name?: string | null, ct?: string | null): { label: string; color: string; bg: string } {
  const ext = (name?.split(".").pop() || "").toLowerCase();
  if (ext === "pdf" || ct === "application/pdf") return { label: "PDF", color: "#F08A7B", bg: "rgba(240, 138, 123, 0.14)" };
  if (ext === "doc" || ext === "docx") return { label: "DOC", color: "#F2C14E", bg: "rgba(255, 255, 255, 0.087)" };
  if (ext === "md" || ext === "markdown") return { label: "MD", color: "#D2D0C8", bg: "rgba(255, 255, 255, 0.084)" };
  if (ext === "txt" || ext === "text") return { label: "TXT", color: "#7FD1A0", bg: "rgba(127, 209, 160, 0.14)" };
  if (ext === "json") return { label: "JSON", color: "#F2C14E", bg: "rgba(242, 193, 78, 0.14)" };
  if (ext === "csv") return { label: "CSV", color: "#79e2f2", bg: "rgba(121,226,242,.14)" };
  return { label: ext.toUpperCase() || "DOC", color: "#B4B6BD", bg: "rgba(189, 191, 198, 0.14)" };
}

function isImageAttachment(a: { media?: string | null; b2_key?: string | null; label?: string | null }): boolean {
  if (a.media === "image" || a.media === "frame") return true;
  const key = a.b2_key || a.label || "";
  return /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(key);
}

/** The reference the USER supplied for an entry, if any.
 *
 *  `assets.origin` is what separates a sheet they attached in the interview
 *  from one the planner drew, and nothing on the link row records provenance —
 *  nor needs to: an uploaded asset sitting in a bible slot got there because
 *  someone put it there. Worth surfacing because the card otherwise looks
 *  identical either way, and "did it use my sheet?" is the whole question. */
const userSupplied = (
  links: { asset_id: string }[],
  assets?: Map<string, { origin?: string | null }>,
) => links.find((l) => assets?.get(l.asset_id)?.origin === "uploaded") ?? null;

/** What the model is doing while it thinks, in the user's language. */
const TOOL_LABEL: Record<string, string> = {
  note_brief: "writing it down",
  get_project_state: "reading the project",
  search_lore: "reading your lore",
};

interface Brief {
  title?: string; logline?: string; premise?: string; turn?: string; ending?: string;
  tone?: string; palette?: string; audience?: string;
  cast?: { name: string; role?: string; look?: string; want?: string }[];
  world?: { name: string; look?: string; when?: string }[];
  props?: { name: string; look?: string; why?: string }[];
  motifs?: string[]; references?: string[]; constraints?: string[]; open_questions?: string[];
  shape?: { length_s?: number; structure?: string; sections?: string[] };
  expert_notes?: Record<string, string>;
  ready?: boolean;
}

/** The five places a one-shot goes, in the order it goes there. "Finish" is a
 *  state rather than a page: it lights once the episode is queued and the
 *  render screen takes over step 4. */
const STEP_NAMES = ["Brief", "Cast and world", "Storyboard", "Render", "Finish"] as const;

/** What each bible slot is, in words, for the captions under a sheet. */
const SHEET_ROLE: Record<string, string> = {
  face: "Face", full_body: "Full body", side: "Side", outfit: "Outfit", turnaround: "All angles",
  master: "Main view", alt_angle: "Another angle", detail: "Detail", atmosphere: "Atmosphere",
  coverage: "Every angle", ref: "Reference",
};

/** A seed is sent once per opening of the wizard, keyed by the store's modal
 *  object rather than by a ref: a ref is new on every mount, and a remount of
 *  the same opening (a project switch, the lazy chunk landing) must not post
 *  the first message twice. */
const consumedSeeds = new WeakSet<object>();

function WizStepBar({ step, setStep, maxStep, finished, canFinish, onFinish, className }: {
  step: number; setStep: (n: number) => void; maxStep: number;
  /** the episode is queued and the render screen is showing */
  finished: boolean;
  /** an episode has been queued this session, so "Finish" is somewhere to go */
  canFinish: boolean;
  onFinish: () => void;
  className?: string;
}) {
  const current = finished ? 5 : step;
  return (
    <ol className={"qs-wiz-steps" + (className ? ` ${className}` : "")} aria-label="Progress">
      {STEP_NAMES.map((label, i) => {
        const n = i + 1;
        const done = n < current;
        const on = n === current;
        const reachable = n === 5 ? canFinish : n <= maxStep;
        return (
          <React.Fragment key={label}>
            {i > 0 && <li aria-hidden="true" className="qs-wiz-stepline" />}
            <li>
              <button type="button"
                      className={"qs-wiz-step" + (on ? " on" : done ? " done" : "")}
                      aria-current={on ? "step" : undefined}
                      aria-disabled={!reachable || undefined}
                      aria-label={`Step ${n}: ${label}${done ? " (done)" : on ? " (current)"
                        : reachable ? "" : " (not reached yet)"}`}
                      onClick={() => {
                        if (!reachable || on) return;
                        if (n === 5) onFinish(); else setStep(n);
                      }}>
                {done ? <Check size={14} aria-hidden className="qs-wiz-stepok" />
                  : on ? <span className="qs-wiz-stepdot" aria-hidden /> : null}
                {label}
              </button>
            </li>
          </React.Fragment>
        );
      })}
    </ol>
  );
}

const Bubble = ({ children }: { children: React.ReactNode }) => (
  <div className="qs-wiz-you">{children}</div>
);

const Says = ({ children }: { children: React.ReactNode }) => (
  <div className="qs-wiz-says">{children}</div>
);

const ToolRow = ({ name, status }: { name: string; status: string }) => (
  <div className={"qs-wiz-tool" + (status === "err" ? " err" : "")}>
    {status === "run" ? <Loader2 size={12} className="ns-spin" />
      : status === "err" ? <X size={12} /> : <Check size={12} className="qs-wiz-tool-ok" />}
    {TOOL_LABEL[name] ?? name}
  </div>
);

/** A persisted turn. Tool blocks show as receipts so "writing it down" is
 *  visible work rather than something the panel does by magic. */
function Turn({ m, onEdit }: { m: ChatMessage; onEdit?: () => void }) {
  const blocks = (Array.isArray(m.content) ? m.content : []) as
    { type?: string; text?: string; name?: string; result?: { error?: string };
      asset_id?: string; b2_key?: string; media?: string; label?: string }[];
  if (m.role === "user") {
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const refs = blocks.filter((b) => b.type === "asset_ref" || b.type === "block_ref");
    return (
      <div className="qs-wiz-youwrap">
        <Bubble>
          {text && <div style={{ whiteSpace: "pre-wrap" }}>{text}</div>}
          {!!refs.length && (
            <div className="qs-wiz-yourefs" style={{ marginTop: text ? 8 : 0 }}>
              {refs.map((b, i) => {
                if (b.type === "asset_ref") {
                  const isImg = isImageAttachment(b);
                  const url = b.b2_key ? mediaUrl(b.b2_key) : null;
                  const badge = docBadge(b.label, b.media);
                  if (isImg) {
                    return (
                      <div key={i} className="qs-wiz-youimg" title={b.label ?? undefined}>
                        {url ? <img src={url} alt={b.label ?? ""} />
                          : <ImageIcon size={18} aria-hidden />}
                      </div>
                    );
                  }
                  return (
                    <div key={i} className="qs-wiz-youdoc" title={b.label ?? undefined}>
                      <span className="qs-wiz-doctag" style={{ color: badge.color, background: badge.bg }}>
                        {badge.label}
                      </span>
                      <span className="qs-wiz-docname">{b.label ?? "Document"}</span>
                    </div>
                  );
                }
                if (b.type === "block_ref") {
                  return (
                    <div key={i} className="qs-wiz-youdoc">
                      <Film size={12} aria-hidden /> <span className="qs-wiz-docname">{b.label ?? "Block"}</span>
                    </div>
                  );
                }
                return null;
              })}
            </div>
          )}
        </Bubble>
        {onEdit && (
          <div className="qs-wiz-msgacts">
            <button type="button" className="qs-wiz-msgact" onClick={onEdit}
                    aria-label="Edit message" title="Edit this message and rewind here">
              <Pencil size={12} strokeWidth={1.6} aria-hidden /> Edit
            </button>
          </div>
        )}
      </div>
    );
  }
  return (
    <>
      {blocks.map((b, i) => {
        if (b.type === "text" && b.text?.trim()) {
          return <Says key={i}><Markdown text={b.text} /></Says>;
        }
        if (b.type === "tool_result" && b.name) {
          return <ToolRow key={i} name={b.name} status={b.result?.error ? "err" : "ok"} />;
        }
        return null;
      })}
      {m.streaming && (
        <div className="qs-wiz-tool"><Loader2 size={13} className="ns-spin" />Writing…</div>
      )}
    </>
  );
}

function LiveTurn({ live }: { live: { text: string; tools: { name: string; status: string }[] } }) {
  return (
    <>
      {live.text ? <Says><Markdown text={live.text} /></Says>
        : !live.tools.length && (
          <div className="qs-wiz-tool"><Loader2 size={13} className="ns-spin" />Thinking…</div>
        )}
      {live.tools.map((t, i) => <ToolRow key={i} name={t.name} status={t.status} />)}
    </>
  );
}

/** The three kinds this step drafts, and the words each one wants. Cast, world
 *  and props keep the same hues here that step 1's "picked up so far" gives
 *  them, so a card means the same thing on both screens. */
const ADD_KIND = {
  character: { tone: "#F2C14E", noun: "character", minHeight: 104 },
  environment: { tone: "#7FD1A0", noun: "location", minHeight: 96 },
  prop: { tone: "#F2C14E", noun: "prop", minHeight: 96 },
} as const;

type AddKind = keyof typeof ADD_KIND;

/**
 * A scene's prose, and the one thing CSS cannot answer about it: whether it
 * fits.
 *
 * The box's height is no longer a clamp this file chose — it is whatever the
 * storyboard column beside it leaves over (`.ws-scenefill`), which changes per
 * scene with the shot count and again when a panel lands mid-render. So "is
 * there more text than room" is a measurement, not a class, and the fade that
 * says so is drawn from it. Painted unconditionally, as it was while the clamp
 * was fixed, it is a dark band across the bottom of every row whose prose fits
 * — most of them — because the gradient ends at the row's own background
 * rather than at the text.
 *
 * Measured once on mount BEFORE observing, for `useBox`'s reason: a
 * ResizeObserver callback is delivered in the rendering steps, so a document
 * that is not painting never gets one and anything waiting on it stays at its
 * initial value forever.
 */
function SceneDesc({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Flipping the flag draws a pseudo-element and changes no layout, so this
    // cannot feed itself — and React bails on an unchanged boolean.
    const measure = () => setClipped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text]);
  return (
    <div ref={ref} className="ws-scenedesc" data-clipped={clipped || undefined}
         style={{ fontSize: 13, lineHeight: 1.55, color: "var(--ink2)" }}>
      {text}
    </div>
  );
}

/** The tile that adds one. It OPENS the real modal rather than being a form
 *  of its own: this used to be two inline fields, on the reasoning that the
 *  identity line is the only field that changes what renders — true, and it
 *  left the three things this step is the right moment for unreachable
 *  (uploading your own reference sheet, generating one, and a voice sample),
 *  each of which then had to be found again on the Bible page.
 *
 *  It cannot route through `ws.openModal`: the store holds ONE modal and the
 *  wizard is it, so opening the ordinary way would close the wizard. The
 *  caller nests `NewEntryModal` instead — see `addKind` below.
 *
 *  It sits at the end of its kind's run in the cast strip, the same 52px
 *  square as the faces beside it, dashed because it is not one of them. */
function AddTile({ kind, onOpen }: { kind: AddKind; onOpen: () => void }) {
  const noun = ADD_KIND[kind].noun;
  return (
    <button type="button" className="qs-wiz-avatar add" onClick={onOpen}
            title={`Add a ${noun}: write one, upload your own sheet, or have one drawn`}>
      <span className="qs-wiz-avimg"><Plus size={16} aria-hidden /></span>
      <span className="qs-wiz-avname">Add {noun}</span>
    </button>
  );
}

/** One captured fact. Nothing renders when the model hasn't got it yet. */
function Field({ label, value }: { label: string; value?: string }) {
  if (!value?.trim()) return null;
  return (
    <div className="qs-wiz-field">
      <span className="qs-wiz-flabel">{label}</span>
      <span className="qs-wiz-fval">{value}</span>
    </div>
  );
}

/** How much of each list shows before "+N more". The panel is a summary of the
 *  interview, and a wall of every phrasing it produced is what made it read
 *  as noise; the rest stays one click away. */
const LIST_PREVIEW = { tags: 10, gaps: 8, rules: 3 } as const;
/** The brief's string lists — the ones `tidyBrief` folds. */
const BRIEF_STRING_LISTS = new Set<string>(["motifs", "references", "constraints", "open_questions"]);

/** One of the brief's string lists as `briefListGroups` folds it: quiet tags
 *  for motifs and references, dashed outlines for what is still open (a gap,
 *  not a fact), and plain rows with a lock for constraints — rules, which were
 *  red boxes that read as errors. Each entry may stand for several stored
 *  phrasings, and dropping it drops them all (`dropFromBriefList`). */
function BriefList({ label, groups, kind, onDrop }: {
  label: string;
  groups: { shown: string; members: string[] }[];
  kind: keyof typeof LIST_PREVIEW;
  onDrop: (shown: string) => void;
}) {
  const [all, setAll] = useState(false);
  if (!groups.length) return null;
  const limit = LIST_PREVIEW[kind];
  const visible = all ? groups : groups.slice(0, limit);
  return (
    <div className="bp-list" data-kind={kind} data-open={all || undefined}>
      <div className="ws-mlabel bp-label">
        {label}<span className="bp-count">{groups.length}</span>
      </div>
      <ul className={kind === "rules" ? "bp-rules" : "bp-tags"}>
        {visible.map((g) => {
          const also = g.members.filter((m) => m !== g.shown);
          return (
            <li key={g.shown} className="bp-item"
                title={also.length ? `Also said as: ${also.join(" · ")}` : undefined}>
              {kind === "rules" && <Lock size={11} className="bp-lock" aria-hidden="true" />}
              <span className="bp-text">{g.shown}</span>
              <button type="button" className="bp-drop" aria-label={`Drop “${g.shown}”`}
                      title="Drop this — it won't reach the planner" onClick={() => onDrop(g.shown)}>
                <X size={10} />
              </button>
            </li>
          );
        })}
      </ul>
      {groups.length > limit && (
        <button type="button" className="bp-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show less" : `+${groups.length - limit} more`}
        </button>
      )}
    </div>
  );
}

/** What each specialist in the room said, one row each. Neutral text with the
 *  expert's colour as a dot: six rainbow labels in caps were the loudest thing
 *  in the panel and the least important. Two lines each until asked. */
function RoomNotes({ notes }: { notes: [string, string][] }) {
  const [full, setFull] = useState(false);
  if (!notes.length) return null;
  const long = notes.some(([, n]) => n.length > 150);
  return (
    <div className="bp-room">
      <div className="bp-roomhead">
        <span className="ws-mlabel bp-label">The room</span>
        {long && (
          <button type="button" className="bp-more" aria-expanded={full} onClick={() => setFull(!full)}>
            {full ? "Shorter" : "Full notes"}
          </button>
        )}
      </div>
      <dl className={"bp-notes" + (full ? " full" : "")}>
        {notes.map(([id, note]) => {
          const e = EXPERTS.find((x: { id: string }) => x.id === id) as { label?: string; tone?: string } | undefined;
          return (
            <div key={id} className="bp-note">
              <dt><i style={{ background: e?.tone ?? "var(--ink2)" }} aria-hidden="true" />{e?.label ?? id}</dt>
              <dd>{note}</dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

/** Every picture attached anywhere in this thread, by asset id.
 *
 *  The brief itself records only IDS (that is all the model can see), and a
 *  card that shows the name of a file the user is looking at is no better than
 *  no card. The thumbnails are free: the `asset_ref` blocks on the thread's own
 *  user rows already carry `b2_key`, and an id in the brief can only have come
 *  from one of them — so no query, and correct by construction. */
function attachedPictures(messages: ChatMessage[] | null) {
  const map = new Map<string, { url: string | null; label: string | null }>();
  for (const m of messages ?? []) {
    for (const b of (Array.isArray(m.content) ? m.content : []) as
         { type?: string; asset_id?: string; b2_key?: string; media?: string; label?: string }[]) {
      if (b.type !== "asset_ref" || !b.asset_id || map.has(b.asset_id)) continue;
      if (!isImageAttachment(b)) continue;
      map.set(b.asset_id, { url: b.b2_key ? mediaUrl(b.b2_key) : null, label: b.label ?? null });
    }
  }
  return map;
}

function NamedCards({ label, items, onDrop, pictures }:
  { label: string; items?: { name: string; [k: string]: unknown }[];
    onDrop: (name: string) => void;
    pictures?: Map<string, { url: string | null; label: string | null }> }) {
  if (!items?.length) return null;
  return (
    <section className="qs-wiz-named">
      <h3 className="qs-wiz-h3">{label}<span className="qs-wiz-h3sub num">{items.length}</span></h3>
      <div className="qs-wiz-namedgrid">
        {items.map((it) => {
          const detail = ["role", "when", "look", "want", "why"]
            .map((k) => (typeof it[k] === "string" ? (it[k] as string).trim() : ""))
            .filter(Boolean).join(" · ");
          const refs = (Array.isArray(it.ref_asset_ids) ? it.ref_asset_ids as string[] : [])
            .map((id) => ({ id, ...(pictures?.get(id) ?? { url: null, label: null }) }));
          return (
            <div key={it.name} className="bp-card qs-wiz-ncard">
              {!!refs.length && (
                <div className="qs-wiz-nrefs">
                  {refs.slice(0, 2).map((r) => (
                    <div key={r.id} className="qs-wiz-nref"
                         title={`${r.label ?? "attached reference"} — the planner uses this as ` +
                                `${it.name}'s reference sheet instead of drawing one`}>
                      {r.url ? <img src={r.url} alt="" /> : <ImageIcon size={14} aria-hidden />}
                    </div>
                  ))}
                  {refs.length > 2 && <span className="qs-wiz-nmore num">+{refs.length - 2}</span>}
                </div>
              )}
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="qs-wiz-nhead">
                  <span className="qs-wiz-nname">{it.name}</span>
                  <button type="button" className="bp-drop" aria-label={`Drop ${it.name}`}
                          title="Drop this — it won't reach the planner" onClick={() => onDrop(it.name)}>
                    <X size={12} />
                  </button>
                </div>
                {detail && <div className="qs-wiz-ndetail">{detail}</div>}
                {!!refs.length && (
                  <div className="qs-wiz-nyours">
                    Your sheet{refs.length > 1 ? `s, ${refs.length}` : ""}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** The brief as the model currently holds it — chat_threads.brief, live.
 *  Every entry is droppable: a weaker model writes down a character twice
 *  under two names, and the user shouldn't have to argue it out of that. */
interface ScoreSpec {
  prompt: string; lyrics: string; instrumental: boolean; model: string; bpm: number;
  /** a HOSTED music row's catalog id (Suno through Atlas); absent for a
   *  studio GPU model, which `model` (a model_map key) names on its own */
  hosted?: string | null;
}

/** The "write me a track" panel in the wizard's Duration column.
 *
 *  Deliberately five controls and no more. Everything else the two music models
 *  take has a sane default, and the ONE field that matters most is the one you
 *  are encouraged to leave empty: with no prompt the planner uses the writer's
 *  own `music` field — a score description for this episode, written by the
 *  same pass that wrote the scenes — which is a better brief than most people
 *  would type and costs nothing to get. */
function ScoreCard({ score, setScore, isMV, models, projectId, backend, seed, lengthS, hostedOk }: {
  score: ScoreSpec; setScore: (s: ScoreSpec | null) => void; isMV: boolean;
  /** the catalogue; narrowed here to the music rows a planned score can use */
  models: ModelCatalogRow[];
  projectId: string; backend: string;
  /** what the episode is about — the source for "write" when a box is empty */
  seed: string;
  lengthS: number;
  /** may this account score on a hosted model? The plan queues it on the
   *  studio's own Atlas key, which the worker spends for staff only. */
  hostedOk: boolean;
}) {
  const set = (patch: Partial<ScoreSpec>) => setScore({ ...score, ...patch });
  const ace = score.model.startsWith("acestep");
  // THE MODELS A PLANNED SCORE CAN USE. On the studio's GPU: Music 3 and
  // ACE-Step, the two families `llm.py` compiles the composer's caption for.
  // Hosted: Suno through Atlas, which the plan queues as its own kind of job
  // and which reads a caption the way Music 3 does.
  const isSuno = (m: ModelCatalogRow) => m.provider === "atlas" && m.family === "suno";
  const rows = useMemo(() => models.filter((m) => m.kind === "audio" && m.enabled
    && (m.modes?.includes("t2m") || !m.modes?.length)
    && ((m.provider === "local" && (m.family === "minimax-music3" || m.family === "acestep"))
        || (hostedOk && isSuno(m)))), [models, hostedOk]);
  const picked = rows.find((m) => (score.hosted ? m.id === score.hosted
    : modelKeyOf(m.id) === score.model)) ?? null;
  const [busy, setBusy] = useState<"style" | "lyrics" | null>(null);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);

  // One cheap model call per press; the text lands in the box for review, and
  // a failure says why rather than leaving a dead button.
  const write = async (which: "style" | "lyrics") => {
    if (busy) return;
    const own = (which === "style" ? score.prompt : score.lyrics).trim();
    const source = own || seed.trim();
    if (!source) {
      setNote({ text: "Describe the episode in the interview first, or type a few words here.", bad: true });
      return;
    }
    setBusy(which); setNote(null);
    try {
      const res = await enhancePrompt({
        prompt: source, kind: "music", mode: "t2m",
        family: picked?.family ?? (ace ? "acestep" : "minimax-music3"),
        model_label: picked?.display_name ?? null,
        project_id: projectId, backend,
        duration_ms: lengthS * 1000,
        ...(which === "lyrics" ? { shape: "lyrics" as const, lyrics_style: score.prompt.trim() || null } : {}),
      });
      if (res.warning) { setNote({ text: res.warning, bad: true }); return; }
      set(which === "style" ? { prompt: res.prompt } : { lyrics: res.prompt, instrumental: false });
      setNote({ text: `${own ? "Refined" : "Written"} by ${res.backend} — edit it freely.` });
    } catch (e) {
      setNote({ text: `Could not write it: ${describeDirectorError(String((e as Error).message || e))}`, bad: true });
    } finally {
      setBusy(null);
    }
  };
  const WriteBtn = ({ which, has }: { which: "style" | "lyrics"; has: boolean }) => (
    <button type="button" className="ws-microbtn" disabled={!!busy}
            title={has ? "Rewrite what is in the box for this model"
              : "Write one from what the episode is about"}
            onClick={() => void write(which)}>
      {busy === which ? <Loader2 size={11} className="ns-spin" /> : <Sparkles size={11} />}
      {has ? "Refine" : "Write"}
    </button>
  );

  return (
    <div className="wz-score">
      <div className="wz-score-head">
        <Music size={12} style={{ color: "var(--acc-t)", flexShrink: 0 }} />
        <span className="ws-mlabel" style={{ fontSize: 11, color: "var(--ink2)", flex: 1 }}>
          {isMV ? "Original master track" : "Original score"}
        </span>
        <button style={{ color: "var(--ink3)" }} title="Don't generate a track" aria-label="Remove the score"
                onClick={() => setScore(null)}><X size={11} /></button>
      </div>

      {/* The model, picked the way every other model here is: by name, with
          the note that says what it is good at. */}
      <Dropdown
        width={330}
        trigger={({ open, toggle }) => (
          <button className={`av-modelline ${open ? "on" : ""}`} onClick={toggle} type="button">
            <span className="ic">{picked ? <TierIcon tier={tierOf(picked)} /> : <Music size={12} />}</span>
            <span className="nm">{picked?.display_name ?? "Pick a model"}</span>
            <ChevronDown size={12} />
          </button>
        )}
      >
        {(close) => (
          <TieredModelMenu
            models={rows} value={picked?.id ?? null} close={close}
            onPick={(id: string) => {
              const m = rows.find((r) => r.id === id);
              if (!m) return;
              // a hosted row is named by its catalog id; a GPU row by its map key
              if (isSuno(m)) set({ hosted: m.id, model: "suno" });
              else { const k = modelKeyOf(id); if (k) set({ model: k, hosted: null }); }
            }} />
        )}
      </Dropdown>

      <div className="wz-score-field">
        <div className="wz-score-row">
          <span className="ws-mlabel">Style</span>
          <WriteBtn which="style" has={!!score.prompt.trim()} />
        </div>
        <textarea className="ws-input ns-scroll" rows={3} value={score.prompt}
                  placeholder="Leave empty to use the score the writer plans for this episode"
                  onChange={(e) => set({ prompt: e.target.value })} />
      </div>

      <div className="wz-score-field">
        <div className="wz-score-row wz-score-wrap">
          <span className="ws-mlabel">Lyrics</span>
          <div className="ws-seg wz-score-seg" role="group" aria-label="Vocals">
            <button type="button" className={score.instrumental ? "on" : ""}
                    onClick={() => set({ instrumental: true })}>Instrumental</button>
            <button type="button" className={!score.instrumental ? "on" : ""}
                    onClick={() => set({ instrumental: false })}>Sung</button>
          </div>
          {!score.instrumental && <WriteBtn which="lyrics" has={!!score.lyrics.trim()} />}
        </div>
        {!score.instrumental && (
          <textarea className="ws-input ns-scroll" rows={5} value={score.lyrics}
                    placeholder={"[Verse]\nthe words it sings\n\n[Chorus]\n…"}
                    onChange={(e) => set({ lyrics: e.target.value })} />
        )}
      </div>

      {ace && (
        <div className="wz-score-row">
          <span className="mono" style={{ fontSize: 11, color: "var(--ink3)", width: 54 }}>
            {score.bpm} BPM
          </span>
          <input type="range" min={50} max={180} step={1} value={score.bpm} aria-label="Tempo"
                 onChange={(e) => set({ bpm: +e.target.value })} style={{ flex: 1 }} />
        </div>
      )}
      {note && (
        <span className="wz-score-note" data-bad={note.bad ? "" : undefined} role="status">{note.text}</span>
      )}
      <span className="wz-score-foot">
        {isMV
          ? (ace
              ? "Renders while the episode plans; the blocks are then cut to its beat grid."
              : "Renders while the episode plans. Music 3 has no BPM input, so blocks "
                + "are not beat-locked — pick ACE-Step if you want them cut to the beat.")
          : "Renders in the background and lands on the storyboard page."}
      </span>
    </div>
  );
}

/** The brief as the model currently holds it — chat_threads.brief, live, in
 *  the right-hand pane of step 1. Every entry is droppable: a weaker model
 *  writes down a character twice under two names, and the user shouldn't have
 *  to argue it out of that.
 *
 *  It used to be a drawer under the transcript with a collapse and a "full
 *  size" toggle, because it shared a column with the conversation; the pane
 *  beside the chat is its own now, so it is simply always open. */
function BriefBody({ brief, onDrop, pictures }:
  { brief: Brief;
    onDrop: (key: keyof Brief, name: string) => void;
    pictures?: Map<string, { url: string | null; label: string | null }> }) {
  const empty = briefIsEmpty(brief);
  const notes = Object.entries(brief.expert_notes ?? {});
  const shape = [
    brief.shape?.length_s ? `${brief.shape.length_s}s` : "",
    brief.shape?.structure ?? "",
    (brief.shape?.sections ?? []).join(" / "),
  ].filter(Boolean).join(" — ");

  if (empty) {
    return (
      <div className="qs-wiz-briefempty">
        <span className="qs-wiz-serif">Nothing yet</span>
        <p>This fills in as you talk, and it is exactly what gets handed to the planner.
          Say who it is about, where it happens and how it should feel.</p>
      </div>
    );
  }
  return (
    <div className="qs-wiz-briefbody">
      {(brief.title || brief.logline) && (
        <div className="qs-wiz-btitle">
          {brief.title && <h2 className="qs-wiz-serif">{brief.title}</h2>}
          {brief.logline && <p>{brief.logline}</p>}
        </div>
      )}
      <div className="qs-wiz-fields">
        <Field label="The turn" value={brief.turn} />
        <Field label="Premise" value={brief.premise} />
        <Field label="Ending" value={brief.ending} />
        <Field label="Tone" value={brief.tone} />
        <Field label="Palette and light" value={brief.palette} />
        <Field label="Shape" value={shape} />
        <Field label="Audience" value={brief.audience} />
      </div>
      <NamedCards label="Cast" items={brief.cast} pictures={pictures}
                  onDrop={(n) => onDrop("cast", n)} />
      <NamedCards label="Places" items={brief.world} pictures={pictures}
                  onDrop={(n) => onDrop("world", n)} />
      <NamedCards label="Props" items={brief.props} pictures={pictures}
                  onDrop={(n) => onDrop("props", n)} />
      {/* Folded the way the planner will read them (tidyBrief):
          rewordings merged, answered questions gone. */}
      <div className="bp-listwrap">
        {/* The rules and the gaps first — what the planner must obey and
            what it will otherwise decide alone — then the flavour. */}
        <div className="bp-lists">
          <BriefList label="Constraints" kind="rules" groups={briefListGroups(brief, "constraints")}
                     onDrop={(n) => onDrop("constraints", n)} />
          <BriefList label="Still open" kind="gaps" groups={briefListGroups(brief, "open_questions")}
                     onDrop={(n) => onDrop("open_questions", n)} />
          <BriefList label="Motifs" kind="tags" groups={briefListGroups(brief, "motifs")}
                     onDrop={(n) => onDrop("motifs", n)} />
          <BriefList label="References" kind="tags" groups={briefListGroups(brief, "references")}
                     onDrop={(n) => onDrop("references", n)} />
        </div>
      </div>
      <RoomNotes notes={notes as [string, string][]} />
    </div>
  );
}

const Aside: React.CSSProperties = {
  flex: "0 0 auto", width: 290, padding: "22px 20px", background: "rgba(19, 19, 21, 0.4)",
  borderLeft: "1px solid rgba(255,255,255,.07)", display: "flex", flexDirection: "column", gap: 16,
  maxHeight: "100%", minHeight: 0, overflowY: "auto", boxSizing: "border-box",
};

/** Render size per resolution tier. 480p is 864x480 — an actual entry in
 * H3_NATIVE_DIMS (worker/graphs.py), not a downscale of 720p, so it costs no
 * quality snap; it is simply the smallest native widescreen size H3 has. */
const RES_DIMS: Record<"480p" | "704p" | "720p" | "1080p", { w: number; h: number }> = {
  "480p": { w: 864, h: 480 },
  "704p": { w: 1280, h: 704 },
  "720p": { w: 1280, h: 704 },
  "1080p": { w: 1920, h: 1088 },
};
/** The episode's target length, in seconds, as the Duration slider offers it:
 * 90s to 15 minutes in 30-second steps. It is a TARGET rather than a limit —
 * the writer's beats are what decide the real length, and the measured-dialogue
 * pass only ever GROWS a shot — a 5-minute brief came back as a 7.8-minute
 * episode that way — so the grid exists to keep the control and the value
 * agreeing, not to constrain the plan.
 *
 * A saved draft can carry a length from before this grid (the old slider ran
 * 15-240s by 5s), and a range input renders an off-grid value happily and then
 * snaps it on the first drag — so the thumb would sit somewhere the number does
 * not. `snapDuration` is applied wherever a stored value comes back in. */
const DUR_MIN_S = 30;
const DUR_DEFAULT_S = 90;
const DUR_MAX_S = 900;
const DUR_STEP_S = 30;
const snapDuration = (s: number, maxS = DUR_MAX_S) => {
  const clamped = Math.min(maxS, Math.max(DUR_MIN_S, Math.round(s)));
  return DUR_MIN_S + Math.round((clamped - DUR_MIN_S) / DUR_STEP_S) * DUR_STEP_S;
};
/** m:ss. Every value on this grid is over a minute, so "900s" would be
 * arithmetic the reader has to do; the summary rows keep quoting raw seconds
 * because those report the PLAN rather than what was asked for. */
const durLabel = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

const RES_HINT: Record<keyof typeof RES_DIMS, string> = {
  "480p": "Fastest and cheapest — good for blocking out a draft before committing to a full pass.",
  "704p": "Generate at 720p, upscale in post — cheaper than native and usually sharper.",
  "720p": "Generate at 720p, upscale in post — cheaper than native and usually sharper.",
  "1080p": "Native 1080p — no upscale pass needed, at H3's own per-second render cost.",
};

/** The pipeline model a queued plan should carry, given the backend it will
 *  run on — and NOTHING when that backend cannot resolve the name.
 *
 *  `llm_model` used to be an openai-compat-only knob, so sending it beside any
 *  backend was harmless. It is not any more: `_complete_backend`'s Claude
 *  branch reads the same argument (`model or ANTHROPIC_MODEL`) so the take
 *  reviewer can run on Haiku — which makes an OpenAI model name sent with a
 *  Claude backend a 404 on the plan's FIRST call, and an absent `backend`
 *  resolves through `pick_backend` to Claude whenever the worker holds an
 *  Anthropic key. That is the "backend and llm_model must be set TOGETHER"
 *  rule, which the Haiku default made sharper rather than moot.
 *  Ollama ignores it either way (its branch sends `OLLAMA_MODEL`). */
//
// GPT-6 LUNA since COSTU-60 (2026-09-23): measured equal to GPT-5.6 Luna on a
// real script import at half its price (and a twentieth of GPT-5.6 Terra,
// which this named until then), and the worker re-runs any stage whose
// answer is not readable JSON once on GPT-5.6 Luna (`llm.complete_stage`).
// Keep it in step with the worker's DEFAULT_PIPELINE_MODEL.
const PIPELINE_MODEL = "gpt-6-luna";
const pipelineModel = (id: string | undefined): string | undefined =>
  (id ?? "").startsWith("openai-compat") ? PIPELINE_MODEL : undefined;


/** DEV fixture only: mounts the real render step over an already seeded local
 * storyboard. Production ignores this prop, and no fixture may enqueue work. */
/** `queuedAt` opens step 4 as an episode already queued (the harness's mid-render fixture). */
export type WizardRenderFixture = { initialStep: 4; queuedAt?: string };

export type WizardOpener = Extract<Modal, { kind: "wizard" }>;

export default function WizardModal({
  project, episode, renderFixture, frame = "modal", opener: openerProp, routeStep, onRouteStep, onExit,
}: {
  project: Project; episode: Episode | null; renderFixture?: WizardRenderFixture;
  /** "modal" is the old overlay. "page" is the workspace's GUIDE: no scrim, no
   *  dialog semantics, the step tabs and a guide strip at the head of the step
   *  work, and the ROUTE says which step is on screen. */
  frame?: "modal" | "page";
  /** the guide's opener (the store's `wizardOpener`); the modal reads `ws.modal` */
  opener?: WizardOpener | null;
  routeStep?: GuideStep | null;
  onRouteStep?: (s: GuideStep) => void;
  onExit?: () => void;
}) {
  const ws = useWorkspaceStore();
  const nav = useNavigate();
  const page = frame === "page";
  /** What the projects page's composer chose before the wizard existed —
   *  read ONCE, into the initial state below, so it seeds the pickers and is
   *  then the user's to change like any other value. */
  const [opener] = useState(() => (openerProp !== undefined ? openerProp
    : ws.modal?.kind === "wizard" ? ws.modal : null));
  /** The step the URL asked for when the guide opened — read by `hydrate`, so
   *  a link to /guide/brief is not overruled by the draft's saved step. */
  const requestedStep = useRef<GuideStep | null>(page ? (routeStep ?? null) : null);
  /** The project's look; the composer's chip only where the row has none
   *  (the row is the truth once it is set — it is what every later redraw
   *  on the storyboard page reads). */
  const projStyle = project.style || opener?.style || null;
  /** The frame, the same way. */
  const projAspect = project.aspect || opener?.aspect || null;
  const openerMedium = opener?.medium && (MEDIA as { id: string }[]).some((m) => m.id === opener.medium)
    ? opener.medium
    // The song door is the music-video path: a song brought in is cut to.
    : opener?.start === "song" && project.medium !== "music_video" ? "music_video" : null;
  /** Plan into a NEW episode of a series: asked for outright, or implied by
   *  the project home's "what happens next" (which is what sends a length). */
  const wantsNewEpisode = project.medium === "series"
    && !!(opener?.newEpisode ?? (opener?.lengthSec != null));
  const fixtureMode = import.meta.env.DEV && renderFixture?.initialStep === 4;
  const [step, setStep] = useState(fixtureMode ? 4 : 1);
  // Step 4 has two decisions with different stakes. Keep the render action out
  // of the model comparison phase, while retaining every choice when moving
  // back from review.
  const [finalPhase, setFinalPhase] = useState<"models" | "review" | "progress">(
    fixtureMode && renderFixture?.queuedAt ? "progress" : "models");
  const [briefReview, setBriefReview] = useState(false);
  // Opening the review moves focus into it, so a keyboard user lands on what
  // they asked to see rather than staying on a button that no longer leads.
  const briefReviewRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (briefReview) requestAnimationFrame(() => briefReviewRef.current?.focus({ preventScroll: false }));
  }, [briefReview]);

  // A REAL DIALOG. The wizard is its own scrim rather than a ModalShell, so it
  // had none of the shell's behaviour: Escape did nothing, Tab walked out
  // into the workspace behind the scrim, and focus stayed wherever the click
  // that opened it had been. Drafts save themselves, so closing on Escape
  // loses nothing — but a dialog OPENED FROM the wizard (a nested ModalShell,
  // portalled after it) owns Escape while it is up, and a field being typed in
  // is left first, the shell's rule.
  const frameRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The guide is a page: it neither takes focus on arrival nor traps Tab, and
    // Escape is not a way out of a page.
    if (page) return;
    const opener = document.activeElement as HTMLElement | null;
    const frame = frameRef.current;
    if (frame && !frame.contains(document.activeElement)) frame.focus({ preventScroll: true });
    const topmost = () => {
      const all = document.querySelectorAll('[aria-modal="true"]');
      return all.length ? all[all.length - 1] === frameRef.current : false;
    };
    const onKey = (e: KeyboardEvent) => {
      const root = frameRef.current;
      if (!root || !topmost()) return;
      if (e.key === "Escape") {
        if (e.defaultPrevented) return;
        const a = document.activeElement as HTMLElement | null;
        if (a && root.contains(a) && (a instanceof HTMLTextAreaElement
            || (a instanceof HTMLInputElement && !["checkbox", "radio", "range", "button"].includes(a.type))
            || a.isContentEditable)) {
          // Focus the frame rather than blur(): the field still commits, and
          // focus stays inside the dialog instead of falling to <body>.
          root.focus({ preventScroll: true }); e.preventDefault(); return;
        }
        e.preventDefault();
        useWorkspaceStore.getState().closeModal();
        return;
      }
      if (e.key !== "Tab" || !root.contains(document.activeElement)) return;
      const items = [...root.querySelectorAll<HTMLElement>(
        'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
      )].filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === root)) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault(); first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener && document.contains(opener)
          && (!document.activeElement || document.activeElement === document.body)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [launchJobId, setLaunchJobId] = useState<string | null>(null);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => getWizardDraft(project.id, threadId));
  const [sideDraft, setSideDraft] = useState(() => getWizardSideDraft(project.id, threadId));
  const activeWizardKeyRef = useRef(`${project.id}:${threadId}`);
  const activeWizardSideKeyRef = useRef(`${project.id}:${threadId}`);

  // Restore drafts whenever project or threadId changes
  useEffect(() => {
    const key = `${project.id}:${threadId}`;
    activeWizardKeyRef.current = key;
    activeWizardSideKeyRef.current = key;
    setDraft(getWizardDraft(project.id, threadId));
    setSideDraft(getWizardSideDraft(project.id, threadId));
  }, [project.id, threadId]);

  // Persist draft to storage whenever draft changes
  useEffect(() => {
    const key = `${project.id}:${threadId}`;
    if (activeWizardKeyRef.current !== key) return;
    setWizardDraft(project.id, threadId, draft);
  }, [draft, project.id, threadId]);

  // Persist sideDraft to storage whenever sideDraft changes
  useEffect(() => {
    const key = `${project.id}:${threadId}`;
    if (activeWizardSideKeyRef.current !== key) return;
    setWizardSideDraft(project.id, threadId, sideDraft);
  }, [sideDraft, project.id, threadId]);

  const [experts, setExperts] = useState<string[]>(["writing", "directing", "vfx"]);
  // A row the menu LISTS: this machine's own model when there is one. It was
  // the studio's GPT-6 Luna, which this build does not offer.
  const [backend, setBackend] = useState("auto");
  /** Where the plan will run — see the effect beside `imageModel`. */
  const [planWhere, setPlanWhere] = useState<{ why: string; pod: string[] } | null>(null);
  /** This project's rows are a file on this machine, so nothing it queues can
   *  reach the pod. Read once — it cannot change while the modal is open. */
  const localProject = useMemo(() => isLocalProject(project.id), [project.id]);
  /** Null until asked: "not installed" and "not asked yet" look identical on
   *  a gate, and showing the refusal on the first frame would flash it at
   *  every desktop user with a local project. */
  const [canPlanHere, setCanPlanHere] = useState<boolean | null>(null);
  useEffect(() => {
    if (!localProject) { setCanPlanHere(true); return; }
    let live = true;
    void plannerInstalled().then((ok) => { if (live) setCanPlanHere(ok); });
    return () => { live = false; };
  }, [localProject]);
  const isAdmin = useIsAdmin();
  // The pickers' "is the studio's own tier offered" input. There is no account
  // here to ask about, so it is the same answer as `useIsAdmin()`.
  const cloudOpen = isAdmin;
  // the interview: one wizard thread, its live turn, and the brief it fills in
  const [live, setLive] = useState<{ text: string; tools: { name: string; status: string }[] } | null>(null);
  const [brief, setBrief] = useState<Brief>({});
  const [sent, setSent] = useState(false);
  const [chatErr, setChatErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** which backend actually answered — "auto" and fallbacks both land here */
  const [ranOn, setRanOn] = useState<string | null>(null);
  /** The session lapsed mid-turn — a notice, not a key prompt. */
  const pendingRef = useRef("");
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const preEditDraftRef = useRef<{ text: string; sideText: string; attachments: ChatAttachment[] } | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const [listening, setListening] = useState(false);
  const recRef = useRef<{ stop(): void } | null>(null);
  const [medium, setMedium] = useState<string>(openerMedium ?? project.medium);
  const [lengthS, setLengthS] = useState(() => (opener?.lengthSec && opener.lengthSec > 0
    ? snapDuration(opener.lengthSec)
    : (openerMedium ?? project.medium) === "music_video" ? 120 : DUR_DEFAULT_S));
  const [audio, setAudio] = useState<{ id: string; name: string } | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  /** Generate the track instead of bringing one. Null = don't.
   *
   *  `prompt` empty is not "no prompt" — the planner falls back to the WRITER's
   *  own `music` field, a score description for this episode written by the
   *  same pass that wrote the scenes. So the useful default is to leave it
   *  blank, and the placeholder says so. */
  const [score, setScore] = useState<ScoreSpec | null>(null);
  const [musicSourceChoice, setMusicSourceChoice] = useState<"uploaded" | "generated" | null>(null);
  const [planJobId, setPlanJobId] = useState<string | null>(null);
  const planningRef = useRef(false);
  const [tier, setTier] = useState<1 | 2>(2);
  /**
   * What the plan draws for you the moment it lands — see `src/lib/planAuto.ts`.
   *
   * EMPTY BY DEFAULT, which is a change of position rather than a tweak.
   * `plan_storyboard` queued sheets, panels and a voice per speaking character
   * unconditionally, on the reasoning that the references are cheap against
   * the render — true, and it costs the review: a one-shot whose image model
   * cannot render on this machine spends every one of those jobs before a
   * single sheet has been looked at. The storyboard is what you came to read;
   * the two steps after it already carry the buttons that draw the rest.
   */
  const [auto, setAuto] = useState<Set<AutoKey>>(() => new Set());
  // A distilled H3 by default: an episode is many blocks, so the default is
  // where the step count compounds, and the full 20-step pass is one click
  // away for a final master. PDD rather than Turbo, because PDD is the one
  // this build can render: Turbo needs a node pack the engine window does not
  // install.
  const [videoModel, setVideoModel] = useState(
    () => (opener?.model && VIDEO_CHOICES.some((c) => c.id === opener.model) ? opener.model : "h3-pdd-local"));
  /**
   * WHERE the picked model renders — the other half of a step-4 card.
   *
   * Separate state rather than a composite `videoModel`, because everything
   * downstream wants the MODEL: `episodeParams.model_key`, `modelKeyOf`, the
   * ETA's `model_id`, the session's `video_model`. The plane rides beside it
   * and reaches exactly one place, `planLanesHere`, which is what decides the
   * lane the blocks are queued on.
   */
  const [videoPlane, setVideoPlane] = useState<"local" | "cloud">(
    () => (opener?.place === "local" ? "local" : "cloud"));
  /** Where the dialogue is RECORDED — `dialogueProvider`'s other half, and up
   *  here beside its twin because the plan-where effect below reads both in
   *  its dependency list, which a `const` declared later cannot be in.
   *  `local` is this machine's Breeze and `byok` a key of your own — both put
   *  the `tts` jobs on this machine — where `cloud` is the studio's queue on
   *  the studio's bill. */
  const [voicePlane, setVoicePlane] = useState<ModelTier>("cloud");
  /** Which model draws the sheets, panels and stills.
   *
   *  It was the literal string "krea2" — on the plan payload AND on every regen
   *  button here — so a project that had chosen an image model was ignored by
   *  the one screen that draws its whole bible. Measured on a project set to
   *  `h3-image-turbo-local`: all 14 cast sheets, 4 locations and 8 props
   *  rendered on krea2.
   *
   *  Worse on the regen path, and worth keeping in mind if a `model_id` shows
   *  up in another payload: `handle_image_gen` reads `payload.model_key` and
   *  NOTHING reads `payload.model_id`, so those buttons were not overriding
   *  anything — they fell through to the worker's own default, which for a job
   *  carrying anchors is qwen-edit. So "regenerate this sheet" quietly redrew
   *  on a different family from the one that drew the set. */
  const [imageModel, setImageModel] = useState(
    () => resolveDefaults(project.settings as never).image_model);
  // WHERE THE PLAN WILL RUN, resolved when step 4 opens rather than at queue
  // time: the answer decides what the card there promises, and a promise made
  // after the click is not one.
  useEffect(() => {
    if (step !== 4) return;
    let live = true;
    void (async () => {
      const here = await planHere(backend);
      const key = modelKeyOf(videoModel);
      if (!live) return;
      setPlanWhere(here
        ? {
          why: here.why,
          pod: podStillNeeded(await planLanesHere(
            imageModel, project.id, key,
            { render: videoPlane, speech: voicePlane === "cloud" ? "cloud" : "local" })),
        }
        : null);
    })();
    return () => { live = false; };
    // THE PLANES ARE DEPS. `podStillNeeded` reports which kinds still wait for
    // the studio's box, and both of them move that answer — a card switched to
    // the cloud puts the blocks back on the pod, and the sentence has to say
    // so before the queue does.
  }, [step, backend, imageModel, videoModel, videoPlane, voicePlane]);
  const [res, setRes] = useState<keyof typeof RES_DIMS>("720p");
  // The project's video LoRA stack, pruned to what the CHOSEN model declares.
  // Set in the project panel; the wizard only carries it onto the render, the
  // same way it carries the model key — an episode must not gain or lose an
  // adapter shot to shot. Pruning here rather than trusting the saved value
  // because the wizard's model choice is independent of the project default.
  // No tables: `model_catalog` is not in the realtime publication (and must not
  // be bound — see realtimeTables.ts), so naming it only logged a refusal on
  // every open. The catalog is cached per session anyway.
  const { data: catalogRows } = useLiveQuery(() => loadCatalog(), [], []);
  const engine = useLocalEngine();
  const sheetModels = useSheetModels(catalogRows, imageModel, engine.rows);
  /** The render quality of every sheet, panel and still, on the models that
   *  take one (OpenAI's). Null is the model's own default. */
  const [sheetQuality, setSheetQuality] = useState<Quality | null>(null);
  const imageQTiers = qualityTiers(sheetModels.find((m) => m.id === imageModel));
  const imageQuality: Quality | undefined = imageQTiers.length
    ? (sheetQuality ?? undefined) : undefined;
  // Wrapped so a hub-downloaded adapter on this machine survives `validLoras`,
  // which drops any key the row does not declare — see `useVideoLoras`.
  const videoRow = useVideoLoras(
    useMemo(() => (catalogRows ?? []).find((m) => m.id === videoModel), [catalogRows, videoModel]));
  const episodeLoras = useMemo(() => {
    const want = resolveDefaults(project.settings as never).video_loras ?? [];
    if (!videoRow) return [];
    const kept = validLoras(videoRow, want);
    // A HUB PICK CARRIES ITS OWN TRIGGER. The studio's adapters declare theirs
    // in model_map's `lora_triggers`, keyed by an adapter name; a filename key
    // is in no map, so the token can only travel on the pick — which is what
    // `resolve.lora_triggers` reads it off. Without it the adapter loads,
    // logs nothing and does nothing.
    const defs = new Map(styleLoras(videoRow).map((d) => [d.key, d]));
    return kept.map((p) => {
      const t = defs.get(p.key)?.trigger;
      return t && p.key.endsWith(".safetensors") ? { ...p, trigger: t } : p;
    });
  }, [videoRow, project.settings]);
  // Does the chosen video model declare a refine recipe? Read off the catalog
  // row rather than a list of ids here: `resolve()` RAISES on a model with no
  // recipe, so a hardcoded set that fell behind model_map would fail every
  // block of an episode. Today that means the two local H3 rows on this
  // picker — not the hosted one (a different adapter entirely) and not LTX.
  const refineOk = useMemo(
    () => takesRefine((catalogRows ?? []).find((m) => m.id === videoModel)),
    [catalogRows, videoModel]);
  const [post, setPost] = useState<string[]>([]);
  /** Second, higher-resolution sampler pass per block. Off by default: it is
   *  extra GPU time on EVERY block of the episode, and it is only offered on
   *  models that declare a recipe (`takesRefine`) because `resolve()` raises
   *  otherwise. Rides `params` like every other block flag, so an episode
   *  refines consistently or not at all. */
  const [refine, setRefine] = useState(false);
  /** HOW THE DIALOGUE IS MADE (lib/dialogueMode.ts): recorded voices locked
   *  into the take — with or without an effects bed under them — or the
   *  video model re-performing the recording. Seeded from the project's own
   *  setting, saved with the draft, and sent RESOLVED on both launch paths
   *  (`blockParams`), so the episode renders the mode this card showed. */
  const [dialogueMode, setDialogueMode] = useState<DialogueMode>(
    () => resolveDefaults(project.settings as never).dialogue_mode);
  /** Which engine RECORDS the dialogue — the plan casts every character on it
   *  and floors each shot to its recorded lines. Breeze (the pod's own model)
   *  designs a voice per character from the writer's description and performs
   *  the "(sigh)" a line carries; ElevenLabs v3 casts from a curated table.
   *  Rides the PLAN job: casting happens before a single beat is written. */
  const [dialogueProvider, setDialogueProvider] =
    useState<WizardVoiceId>("breeze");
  // WHERE BREEZE WOULD ACTUALLY SPEAK, on THIS machine.
  const [breezeSvc, setBreezeSvc] = useState<BreezeStatus | null | undefined>(undefined);
  const [qwenSvc, setQwenSvc] = useState<QwenStatus | null | undefined>(undefined);
  // ONE POLL PER ENGINE, because they install, start and fail separately — a
  // machine routinely has one and not the other, and the row's whole job is to
  // say which. `undefined` until the answer lands, which `localVoiceReason`
  // reads as "not asked" rather than as "absent".
  useEffect(() => {
    if (!isDesktop()) return;
    void breezeStatus().then(setBreezeSvc);
    void qwenStatus().then(setQwenSvc);
  }, []);
  const byok = useByok();
  /**
   * WHERE EACH PICK WOULD ACTUALLY RUN, on this machine and this account.
   *
   * Gathered in ONE place and handed to both pickers, because the answer is
   * one question asked twice and answering it at each call site is how the
   * video list came to say "studio cloud" on three rows this machine renders
   * itself. `wizardModels.ts` is the decision; this is only its inputs, and
   * every one of them is already polled or already in hand.
   */
  const facts: WizardFacts = useMemo(() => ({
    desktop: engine.desktop,
    models: engine.videoModels,
    planner: engine.planner,
    ffmpeg: !!engine.status?.ffmpeg,
    // WEIGHTS ON DISK IS NOT AVAILABILITY: a quantised rung with no
    // `ComfyUI-GGUF`, or PDD with no accelerator pack, reads as ready off the
    // model map and dies inside ComfyUI on a missing node — after the episode
    // is planned and the block claimed.
    nodes: engine.status?.nodes ?? null,
    nodesBroken: engine.status?.nodes_broken ?? null,
    cloudOpen,
    localProject,
    breeze: breezeSvc,
    qwen: qwenSvc,
    // Only the keys that can RECORD: an OpenAI key says nothing about an
    // ElevenLabs row. Read off the registry rather than listed here —
    // `unlocks: ["speak"]` is the declaration, and `speechProvidersHere`
    // filters the same way for the plan this picker is choosing for.
    speechKeys: providersFor("speak").map((p) => p.id).filter((id) => byok.keyed.has(id)),
  }), [engine.desktop, engine.videoModels, engine.planner, engine.status?.ffmpeg,
       engine.status?.nodes, engine.status?.nodes_broken,
       cloudOpen, localProject, breezeSvc, qwenSvc, byok.keyed]);
  const videoRows = useMemo(() => videoOffers(VIDEO_CHOICES, facts), [facts]);
  const voiceRows = useMemo(() => voiceOffers(VOICE_CHOICES, facts), [facts]);
  const videoValue = pickOf(videoModel, videoPlane);
  const voiceValue = pickOf(dialogueProvider, voicePlane);
  const videoPick = pickedOffer(videoRows, videoValue);
  const voicePick = pickedOffer(voiceRows, voiceValue);
  /**
   * Will THIS machine claim the blocks?
   *
   * The picker's own question, asked of the picked row — so the sections, the
   * card below them and the ETA cannot disagree about where an episode is a
   * click away from rendering. NOT the row's tier: a row is LISTED under "on
   * this machine" from the first launch, weights or no weights, and what
   * decides where it renders today is whether anything is still missing.
   */
  const whyNotHere = videoPick ? localReason(videoPick, facts) : { why: "" };
  const renderHere = videoPlane === "local" && !!videoPick && !videoPick.blocked;
  /**
   * A HARDWARE BLOCK CAP, stated rather than applied silently. On a machine
   * that cannot hold a full 15-second pass at this size, the launch packs
   * shorter blocks (`hw_max_content_ms` -> memory_budget.block_cap_ms at the
   * planner seam): more blocks, same film. Long blocks measured ~35% cleaner
   * per second, so the trade is a real cost and the card says so out loud.
   * Five pictures is what an episode block typically stages.
   */
  const hw = useHardware();
  const hwCap = useMemo(() => {
    if (!renderHere) return null;
    const { w, h } = RES_DIMS[res];
    const cap = blockCap(modelKeyOf(videoModel) ?? videoModel, w, h, hw,
                         { passFrames: MAX_FRAMES, warmupF: DEFAULT_WARMUP_F });
    if (!cap) return null;
    if (cap.ms == null) {
      return { ms: null, note: `This machine cannot hold ${cap.label} at ${w}×${h} — `
        + "pick a lower resolution, a lighter rung, or the studio cloud." };
    }
    return { ms: cap.ms, note: `This machine renders up to ${(cap.ms / 1000).toFixed(1)}s per `
      + `block at ${w}×${h}, so the episode is cut into more, shorter blocks — same film.` };
  }, [renderHere, videoModel, res, hw]);
  /** A VIDEO pick that cannot be queued at all — a member on the studio's
   *  cloud, a project on this disk the pod cannot see, weights that are not
   *  down. Every one of those is an episode whose blocks each fail a minute
   *  apart, so the button refuses rather than the queue discovering it. */
  const queueBlocked = videoPick?.blocked ?? null;
  /**
   * A VOICE pick that cannot be queued DEGRADES rather than failing, so it
   * warns and the button stays live.
   *
   * `dialogue_synth` synthesises every line at plan time to floor its shot —
   * the measurement that replaced the words-per-second guess behind
   * DIALOGUE_CUTOFF — and with no engine and no key the planner simply keeps
   * the guess. A worse storyboard is not a reason to refuse the episode, and
   * refusing one over it would stop a member with a local model and no speech
   * engine from queueing anything at all.
   */
  const voiceBlocked = voicePick?.blocked ?? null;
  /**
   * A PICK THAT CANNOT BE QUEUED MOVES, ONCE THE ANSWER IS IN.
   *
   * The stored default is Turbo, which needs a node pack the desktop
   * installer does not add — so on a member's machine (no pod) it is the one
   * row that can never render, chosen by nobody. Same rule `defaultPlace`
   * follows: a preference is honoured only while it names something that
   * still works, and everything blocked leaves the value alone so the picker
   * shows it refused rather than substituting a model silently.
   */
  useEffect(() => {
    const next = defaultChoice(videoRows, videoValue);
    if (!next || next === videoValue) return;
    const { id, tier } = parsePick(next);
    setVideoModel(id);
    setVideoPlane(tier === "local" ? "local" : "cloud");
  }, [videoRows, videoValue]);
  useEffect(() => {
    const next = defaultChoice(voiceRows, voiceValue);
    if (!next || next === voiceValue) return;
    const { id, tier } = parsePick(next);
    setDialogueProvider(id as WizardVoiceId);
    setVoicePlane(tier);
  }, [voiceRows, voiceValue]);
  /** Segment storyboards: one numbered board per block, composed by the
   *  worker from the block's own panels and staged INTO the render as a
   *  single reference. OFF by default: measured on the renders that used
   *  them, a board steered its take less than an individual panel in the same
   *  slot (opening correlation -0.03 against 0.27; per-shot matches at chance)
   *  though it never reproduced the grid — research/maestro2/references-
   *  storyboards.md §2.2. Rides the plan job AND the launch, because blocks
   *  exist only once launch_render has planned them. */
  const [boards, setBoards] = useState(false);
  // The block-shaping flags, in ONE place. They have to reach two different
  // enqueues (the plan job, which tier 1 forwards to its own launch_render,
  // and the wizard's own launch_render), and keeping two hand-written spread
  // lists in step is exactly how a flag comes to be a no-op on one path.
  // Only non-defaults are sent: an absent key means the worker's own default.
  const blockParams: Record<string, unknown> = {
    // Gated on the MODEL as well as the switch. The card hides itself when the
    // chosen model declares no recipe, but the state survives a model change —
    // and here that is not a harmless no-op the way an unread payload key
    // usually is: `resolve()` raises, so it would fail every block.
    ...(refine && refineOk ? { refine: true } : {}),
    // ALWAYS sent, resolved — unlike the flags above, whose absence means
    // the worker's own default. The worker would resolve an absent mode from
    // the PROJECT row, and this card can differ from it for one session; the
    // episode must render the mode the card showed. A music video ignores
    // it (its blocks lock to the song, never to a dialogue spine).
    ...dialogueModeParams(dialogueMode),
  };
  /** Everything `launch_render` copies onto every generation_block: the
   *  checkpoint, its concept LoRAs, and the block flags.
   *
   *  Built ONCE because there are two launch paths and they had already
   *  drifted. Tier 2 queues `launch_render` from "Queue episode" below; TIER 1
   *  queues its own on the pod out of the PLAN job's payload — and that
   *  payload carried `params: blockParams` and nothing else, so a one-shot
   *  ignored the Video model picker entirely (`_block_model` falls back to
   *  plain `H3_MODEL`, 20 steps) and, with no `dims`, ignored the Resolution
   *  picker too (`handle_master_pass` falls through to its 1280x720 default).
   *  Both are silent: the episode renders, on the wrong checkpoint, at a
   *  resolution nobody chose — the same failure as a re-render silently
   *  changing the resolution, arriving from the other end.
   *
   *  The hosted option has no model_map entry, so it must not send a key the
   *  worker would fail to resolve — hence the `-local` test. `refine` sits
   *  OUTSIDE that branch, because it is a property of the block rather than of
   *  the checkpoint's id space. */
  //  A HUB ADAPTER IS A FILE ON THIS MACHINE, so it cannot ride to the cloud.
  //  `withDesktopVideoLoras` offers this machine's downloaded LoRAs by
  //  FILENAME, which `resolve.lora_stack` resolves against whatever
  //  `models/loras` the engine reading the graph has. That is this machine
  //  when the blocks render here, and the studio's box when they do not —
  //  where the file does not exist and ComfyUI fails the block on an enum.
  //  So they are dropped when the render is not local, and SAID rather than
  //  dropped quietly: a silently weaker episode is the downgrade this codebase
  //  keeps naming.
  const hubLoras = episodeLoras.filter((l) => l.key.endsWith(".safetensors"));
  const sentLoras = renderHere ? episodeLoras
    : episodeLoras.filter((l) => !l.key.endsWith(".safetensors"));
  const droppedLoras = renderHere ? 0 : hubLoras.length;

  const episodeParams: Record<string, unknown> = {
    ...(videoModel.endsWith("-local")
      ? { model_key: modelKeyOf(videoModel),
          ...(sentLoras.length ? { loras: sentLoras } : {}) }
      : {}),
    // This machine's block ceiling, when it has one (see `hwCap`).
    ...(hwCap?.ms ? { hw_max_content_ms: hwCap.ms } : {}),
    ...blockParams,
  };

  const [launching, setLaunching] = useState(false);
  const launchGateRef = useRef(createWizardLaunchGate());
  /** set when the episode is queued — the session is finished, not resumable */
  const [queuedAt, setQueuedAt] = useState<string | null>(
    (fixtureMode && renderFixture?.queuedAt) || null);
  /** The episode has been queued — this screen did it (launchJobId) or a
   *  reopened session says so (queuedAt). Step 4 is then the render itself. */
  const rendering = !!launchJobId || !!queuedAt;
  const finished = step === 4 && finalPhase === "progress" && rendering;
  const [eta, setEta] = useState<EtaEstimate | null>(null);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [uploading, setUploading] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const dragCounter = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const sideInputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isMV = medium === "music_video";

  useEffect(() => {
    // One composer on screen at a time: the interview's on step 1, the side
    // conversation's after it. Both grow with what is typed, up to a cap.
    for (const el of [composerRef.current, sideInputRef.current]) {
      if (!el) continue;
      // Empty is one line: a wrapped placeholder is not content to make room for.
      if (!el.value) { el.style.height = ""; continue; }
      el.style.height = "0px";
      // A script being pasted gets the room of a script (data-long).
      const cap = el.dataset.long ? 360 : 160;
      el.style.height = `${Math.min(cap, Math.max(34, el.scrollHeight))}px`;
    }
  }, [draft, sideDraft, step]);

  const { data: plan } = useLiveQuery(
    async () => {
      if (!planJobId) return null;
      const { data } = await supabase.from("jobs").select("*").eq("id", planJobId).maybeSingle();
      return data as Job | null;
    },
    ["jobs"], [planJobId]);
  const planDone = plan?.status === "done";
  const wizardReady = planDone || fixtureMode;
  // A canceled plan is a STOPPED plan, and until this existed the wizard read it
  // as one that had not started yet: `request_job_cancel` flips a queued row
  // straight to `canceled`, nothing else ever writes to it again, and step 2's
  // only terminal branch was `error` — so cancelling from the queue popover left
  // the spinner saying "waiting for the worker — the studio's cloud must be up"
  // forever, on a job no worker will ever claim. The row is also what a saved
  // session restores, so reopening the draft resumed the same dead spinner.
  const planCanceled = plan?.status === "canceled";
  // Cancelling a RUNNING job only sets the flag; the worker flips the status at
  // its next checkpoint. Say so rather than showing the department list ticking
  // along through a run that is on its way out.
  const planCanceling = plan?.status === "running" && plan.cancel_requested;
  const planRunning = plan?.status === "queued" || plan?.status === "running";
  const planStopped = plan?.status === "error" || planCanceled;

  // If a storyboard plan is actively queued or running for this project — e.g.
  // the user closed One-shot before autosave flushed, or clicked off while
  // planning — reattach straight to it when One-shot reopens so they never
  // lose sight of an in-flight plan.
  const { data: activePlanJob } = useLiveQuery(
    async () => {
      if (fixtureMode) return null;
      const { data } = await supabase.from("jobs")
        .select("id,status,payload,created_at")
        .eq("project_id", project.id)
        .eq("kind", "llm_task")
        .in("status", ["queued", "running"])
        .order("created_at", { ascending: false })
        .limit(10);
      return ((data ?? []) as Job[]).find((j) =>
        (j.payload as { task?: string } | null)?.task === "plan_storyboard"
      ) ?? null;
    },
    ["jobs"], [project.id, fixtureMode], 1200,
  );
  useEffect(() => {
    if (!activePlanJob) return;
    if (planJobId === activePlanJob.id) {
      if (step < 2) setStep(2);
      return;
    }
    if (!planJobId || (!planRunning && !planDone)) {
      setPlanJobId(activePlanJob.id);
      setStep((s) => Math.max(s, 2));
    }
  }, [activePlanJob, planJobId, planRunning, planDone, step]);

  // ---- re-planning ------------------------------------------------------
  // A SECOND plan job, tracked apart from `planJobId` on purpose. `planDone`
  // gates the whole of steps 2-4, so re-using that state would take the wizard
  // back to "the storyboard isn't planned yet" and hide the plan the user is
  // deciding about for the length of the run.
  const [replanOpen, setReplanOpen] = useState(false);
  const [replanJobId, setReplanJobId] = useState<string | null>(null);
  const [replanBusy, setReplanBusy] = useState(false);
  const [replanErr, setReplanErr] = useState<string | null>(null);
  // The board on screen when the re-plan was queued. `plan_storyboard` inserts
  // its storyboards row at the "writing storyboard" stage and fills the scenes
  // and beats AFTER — so for a second or two the newest board is an empty one,
  // and the step-3 list (which always reads the newest) would blank itself
  // mid-write. Pinning holds this version until the job says done.
  const [pinnedBoard, setPinnedBoard] = useState<string | null>(null);
  const { data: replan } = useLiveQuery(
    async () => {
      if (!replanJobId) return null;
      const { data } = await supabase.from("jobs").select("*").eq("id", replanJobId).maybeSingle();
      return data as Job | null;
    },
    ["jobs"], [replanJobId]);
  const replanRunning = replan?.status === "queued" || replan?.status === "running";
  const maxStep = wizardReady ? 4 : 1;
  // Local to the waiting panel: `chatErr` renders in the side chat, which is
  // only mounted once the plan is done — i.e. never while this button exists.
  const [canceling, setCanceling] = useState<false | true | string>(false);

  // Opened from a project route there is no episode prop, and step 2 then
  // rendered "Cast · 0" — an empty bible rather than an unloaded one, which
  // reads as "the planner produced nothing".
  const { data: resolvedEp } = useLiveQuery(
    () => (episode ? Promise.resolve(episode) : mainEpisode(project.id)),
    ["episodes"], [episode?.id, project.id]);
  /** An episode this session created (a series planned from its home page)
   *  or the one the plan job names (a resumed draft of such a session). Both
   *  outrank the route's, or the steps after the plan would read the episode
   *  the plan did NOT write into. */
  const [newEp, setNewEp] = useState<Episode | null>(null);
  const { data: planEpRow } = useLiveQuery(async () => {
    const id = plan?.episode_id;
    if (!id || id === (episode ?? resolvedEp)?.id) return null;
    const { data } = await supabase.from("episodes").select("*").eq("id", id).maybeSingle();
    return (data as Episode | null) ?? null;
  }, ["episodes"], [plan?.episode_id, episode?.id, resolvedEp?.id]);
  const ep = newEp ?? planEpRow ?? episode ?? resolvedEp;

  // Set from the previous pass of the same query — enough to keep the poll on
  // while sheets render, and off the moment they land.
  const [sheetsInFlight, setSheetsInFlight] = useState(false);
  /** the open reference viewer: every ref of one entry, or one scene still */
  const [viewing, setViewing] = useState<{ assets: Asset[]; i: number } | null>(null);
  /** A cast or world card opened as its full bible entry. Kept as local state
   *  rather than `ws.openModal`, because the store holds ONE modal and that
   *  slot is the wizard — routing through it would close the wizard to show a
   *  character. BibleEntryModal takes an `onClose` for exactly this. */
  const [entryModal, setEntryModal] = useState<string | null>(null);
  /** Same story for a scene on step 3 — see `entryModal`. */
  const [sceneModal, setSceneModal] = useState<string | null>(null);
  /** Step 3's per-scene delete and per-panel redraw, the storyboard page's
   *  twins (DeleteSceneDialog, PanelRegenModal). */
  const [delScene, setDelScene] = useState<Scene | null>(null);
  const [regen, setRegen] = useState<{
    asset: Asset; prompt: string; refs: Asset[]; label: string | null; beatId: string;
  } | null>(null);
  const [drawingBeat, setDrawingBeat] = useState<string | null>(null);
  /** Scenes whose shot list is open on step 3. A set rather than one id: the
   *  reason to open them is to compare, and the storyboard chat edits a beat at
   *  a time — collapsing the scene you are not looking at would hide the change
   *  you just asked for. `beats` is in the realtime publication, so an open list
   *  updates in place when the director writes to it. */
  const [openShots, setOpenShots] = useState<Set<string>>(new Set());
  const toggleShots = (id: string) => setOpenShots((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  // Disables "generate storyboard panels" for the length of the batch insert
  // (one enqueueJob per SHOT, so a whole board is dozens in flight at once) —
  // without it a slow connection invites a second click that doubles every job.
  const [panelsQueuing, setPanelsQueuing] = useState(false);
  /** A scene currently having its panels enqueued, for instant redraw feedback */
  const [queuingSceneId, setQueuingSceneId] = useState<string | null>(null);
  // Same, for the missing reference sheets — see `generateMissingRefs`, where
  // a second press is a second sheet per entry rather than a no-op.
  const [refsQueuing, setRefsQueuing] = useState(false);
  /** The redraw-everything confirmation. It is a pop-up rather than an inline
   *  chip because what it spends is not small — a sheet per character, per
   *  location and per prop, each one a render — and because it UNLINKS what is
   *  already there, which is the kind of thing that should be said before
   *  rather than discovered after. */
  const [redrawAsk, setRedrawAsk] = useState(false);
  // Which kind the nested "new bible entry" modal is open for, or null. Nested
  // rather than routed: `ws.openModal` REPLACES the one modal the store holds,
  // and that modal is this wizard — so opening it the ordinary way would close
  // the wizard and lose the draft. See the render at the bottom of this file.
  const [addKind, setAddKind] = useState<AddKind | null>(null);
  /** The cast-and-world entry shown in full under the strip. Null is "the
   *  first character", resolved at render so a fresh plan opens on someone. */
  const [selEntry, setSelEntry] = useState<string | null>(null);
  /** Steps 2-4 fold the interview behind one button, the Chat board's own
   *  "show the earlier conversation" — the step's own exchange is what is
   *  being worked on, and the brief is in the pane on step 1. */
  const [showAll, setShowAll] = useState(false);
  /** Phone only: which half of the two-column layout is on screen. A step
   *  change shows that step's work; the conversation is one tap away. */
  const [phonePane, setPhonePane] = useState<"chat" | "step">(
    () => (opener?.start === "song" ? "step" : "chat"));
  /** The door the user came through, when nothing was typed on the way in:
   *  a script to paste, a song to bring, or a conversation to start. */
  const scriptDoor = opener?.start === "script" && !opener.seed?.trim();
  const songRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const go = () => {
      if (opener?.start === "song") {
        songRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
        songRef.current?.querySelector<HTMLElement>("label, button")?.focus({ preventScroll: true });
      } else if (opener?.start === "script" || opener?.start === "talk") {
        composerRef.current?.focus();
      }
    };
    const id = requestAnimationFrame(go);
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const firstStep = useRef(true);
  useEffect(() => {
    // The opening pane is the door's (a song opens on the brief's music);
    // after that a step change shows that step's work.
    if (firstStep.current) { firstStep.current = false; return; }
    setPhonePane(step === 1 ? "chat" : "step");
  }, [step]);

  const { data: world, reload: reloadWorld } = useLiveQuery(
    async () => {
      if (!wizardReady || !ep) return null;
      const sbs = await storyboardsForEpisode(ep.id);
      // Newest, unless a re-plan is mid-write — see `pinnedBoard`. A pin that
      // names a board this episode no longer has falls back rather than
      // rendering nothing.
      const sb = (pinnedBoard && sbs.find((b) => b.id === pinnedBoard)) || sbs[0];
      if (!sb) return null;
      // Six sequential round trips put the cast on screen about eight seconds
      // after the step opened. Only the asset fetch genuinely depends on the
      // other two.
      const [full, bible, sheetJobsRes] = await Promise.all([
        loadStoryboardFull(sb.id),
        loadBible(project.id),
        // 200, not the 60 this shared with the sheet bar: one press of
        // "generate storyboard panels" queues a job per SHOT, so a board of
        // eight scenes is comfortably past sixty in flight at once — and a
        // truncated read is not a cosmetic one. `scenesNeedingPanels` asks
        // this list whether a scene is already drawing, so a scene whose jobs
        // fell off the end reads as blank, keeps the button on screen, and a
        // second press is a second render of every shot in it.
        // `tts` rides along rather than in a query of its own: the voices bar
        // asks the same question the sheets bar does — is one already in
        // flight — and a second round trip on a step that already made six
        // buys nothing. Split by `kind` below.
        // `orbit_sheet` rides along for the SAME reason `tts` does: the bar
        // asks "is one already in flight" and a take is a sheet in flight. It
        // outlives its anchor by minutes (it waits on `depends_on`, then
        // renders a whole take), so a query that could not see it would report
        // a character mid-draw as un-drawn and a second press would queue a
        // second take of everybody.
        supabase.from("jobs").select("id,kind,status,payload")
          .in("kind", ["image_gen", "tts", "orbit_sheet"]).eq("project_id", project.id)
          .in("status", ["queued", "running"]).limit(200),
      ]);
      const links = await loadBibleAssets(bible.map((b) => b.id));
      // The scene column is the storyboard PANELS now, one per shot, so the
      // pictures a beat resolves to have to be in this map — `beatImageId`'s
      // two slots, exactly as the storyboard page fetches them. Without the
      // beat ids here every panel renders as an empty tile on a scene that
      // has already been drawn.
      const beatPics = [...full.beats.values()].flat()
        .flatMap((b) => [b.meta?.still_asset_id as string | undefined,
                         b.meta?.panel_asset_id as string | undefined]);
      const ids = [...new Set([
        ...links.map((l) => l.asset_id),
        ...full.scenes.map((s) => s.still_asset_id),
        ...beatPics,
        // The cast's timbre clips. The voices bar reads the PRESET off each
        // one's meta to seed `assignVoices` — without them here that set is
        // empty and a newly recorded character can be handed a voice a
        // returning one already speaks in, which is the collision `taken`
        // exists for and which nothing on screen would show.
        ...bible.map((b) => b.voice_ref_asset_id),
      ].filter(Boolean) as string[])];
      const { data: assets } = ids.length
        ? await supabase.from("assets").select("*").in("id", ids) : { data: [] };
      const inFlight = (sheetJobsRes.data ?? []) as Job[];
      const sheetJobs = inFlight.filter(
        (j) => j.kind === "image_gen" || j.kind === "orbit_sheet");
      const voiceJobs = inFlight.filter((j) => j.kind === "tts");
      setSheetsInFlight(!!inFlight.length);
      return { ...full, bible, links, sheetJobs, voiceJobs,
               assets: new Map(((assets ?? []) as Asset[]).map((a) => [a.id, a])) };
    },
    ["bible_entries", "bible_assets", "scenes", "beats", "jobs", "assets"],
    [wizardReady, ep?.id, pinnedBoard], 400,
    // Realtime is the fast path, not the only one: a sheet landing while the
    // socket is asleep otherwise leaves the card saying "generating" forever.
    // Costs nothing when nothing is rendering.
    sheetsInFlight ? 4000 : 0);

  // The pin comes off when the re-plan SETTLES, not when the new board row
  // appears — the row is inserted with no scenes in it. A finished run clears
  // the job too: the new version on screen is the receipt. A failed one keeps
  // it, because the strip is the only thing that says why.
  useEffect(() => {
    if (!replan || replanRunning) return;
    setPinnedBoard(null);
    if (replan.status === "done") setReplanJobId(null);
  }, [replan, replanRunning]);
  // Which board to hold is read off the RUNNING job, not remembered — so a
  // draft reopened mid-revision pins the same version this session pinned, and
  // there is no second copy of the answer to go stale.
  useEffect(() => {
    if (!replanRunning) return;
    const of = (replan?.payload as { revise_of?: string } | null)?.revise_of;
    if (of) setPinnedBoard(of);
  }, [replanRunning, replan]);

  // ---- saved sessions --------------------------------------------------
  // Every wizard thread is a saved draft, whether it reached the planner or
  // stopped after one sentence. The modal restores one on open so closing it
  // (or reloading while cast & world generate) costs nothing.
  const { data: sessions, error: sessionsErr, reload: reloadSessions } = useLiveQuery(
    () => loadWizardSessions(project.id), ["chat_threads", "chat_messages"], [project.id]);

  const hydrate = (t: ThreadSummary) => {
    const s = wizardStateFrom(t);
    setThreadId(t.id);
    setDraft(getWizardDraft(project.id, t.id));
    setSideDraft(getWizardSideDraft(project.id, t.id));
    setBrief((t.brief ?? {}) as Brief);
    setPlanJobId(s.planJobId);
    setReplanJobId(s.replanJobId);
    // On the guide, a step named in the URL wins over the saved one when the
    // draft can reach it: the Brief always, the rest once a plan exists.
    const asked = requestedStep.current ? stepNumber(requestedStep.current) : null;
    requestedStep.current = null;
    setStep(asked && (asked === 1 || s.planJobId) ? asked : s.step);
    if (s.medium) setMedium(s.medium);
    setSent(true);
    if (s.tier) setTier(s.tier === 1 ? 1 : 2);
    if (s.lengthS) setLengthS(snapDuration(s.lengthS));
    if (s.experts) setExperts(s.experts);
    if (s.backend) setBackend(s.backend);
    if (s.res) setRes(s.res);
    if (s.post) setPost(s.post);
    // Null is "saved before this switch existed", which takes the default
    // (draw nothing) rather than reading as a deliberate empty set — and an
    // empty ARRAY is a real answer somebody gave, so the two cannot collapse.
    if (s.auto) setAuto(new Set(s.auto as AutoKey[]));
    if (s.refine != null) setRefine(s.refine);
    if (s.videoModel) setVideoModel(s.videoModel);
    if (s.videoPlane) setVideoPlane(s.videoPlane);
    if (s.dialogueProvider) setDialogueProvider(s.dialogueProvider as WizardVoiceId);
    if (s.voicePlane) setVoicePlane(s.voicePlane as ModelTier);
    if (s.dialogueMode) setDialogueMode(s.dialogueMode as DialogueMode);
    if (s.imageModel) setImageModel(s.imageModel);
    setSheetQuality((s.imageQuality as Quality | null) ?? null);
    setAudio(s.audio);
    setScore(s.score ?? null);
    // A queued session reopens on its render, never on a second Queue button.
    setQueuedAt(s.queuedAt ?? null);
    if (s.queuedAt) setFinalPhase("progress");
    setMusicSourceChoice(null);
    setEditingMsgId(null); preEditDraftRef.current = null;
    setChatErr(null); setNotice(null); setLive(null);
  };

  /** The interview's song becomes the score card, once.
   *
   *  Without this the two halves never met: `note_brief` could write down a
   *  whole lyric sheet and the wizard would still queue no track, because the
   *  planner reads `brief.music` and only the score card wrote it. "Okay,
   *  generate it for me" in the interview then produced an apology and a saved
   *  note — the exact failure this closes.
   *
   *  One-shot and non-destructive: seeded only while the card is untouched, so
   *  a later turn refining the lyric updates it and a user who edited the card
   *  by hand keeps their version. */
  const songSeeded = useRef<string | null>(null);
  useEffect(() => {
    const song = (brief as Brief & { song?: {
      lyrics?: string; style?: string; instrumental?: boolean;
      length_s?: number; bpm?: number;
    } }).song;
    if (!song || (!song.lyrics && !song.style)) return;
    const sig = JSON.stringify(song);
    if (songSeeded.current === sig) return;
    songSeeded.current = sig;
    setScore((cur) => ({
      // The style prose IS the caption/tags — it is what the interview and the
      // user actually agreed the record sounds like, so it beats the writer's
      // later one-line `music` field that an empty prompt would fall back to.
      prompt: cur?.prompt?.trim() ? cur.prompt : (song.style ?? ""),
      lyrics: cur?.lyrics?.trim() ? cur.lyrics : (song.lyrics ?? ""),
      instrumental: song.instrumental ?? cur?.instrumental ?? !song.lyrics,
      model: cur?.model ?? "minimax-music3",
      bpm: song.bpm ?? cur?.bpm ?? 100,
    }));
    if (song.length_s && song.length_s > 0) setLengthS(song.length_s);
  }, [brief]);   // eslint-disable-line react-hooks/exhaustive-deps

  const startFresh = () => {
    clearWizardDraft(project.id, threadId);
    clearWizardSideDraft(project.id, threadId);
    clearWizardDraft(project.id, null);
    clearWizardSideDraft(project.id, null);
    setThreadId(null); setBrief({}); setPlanJobId(null); setReplanJobId(null); setStep(1);
    setSent(false); setDraft(""); setSideDraft(""); setAttachments([]); setChatErr(null); setNotice(null); setRanOn(null);
    setEditingMsgId(null); preEditDraftRef.current = null;
    setAudio(null); setScore(null); setMusicSourceChoice(null); setMedium(project.medium);
  };

  const onUploadFiles = async (files: FileList | File[] | null) => {
    if (!files) return;
    const fileList = Array.from(files);
    if (!fileList.length) return;

    for (const file of fileList) {
      setUploading(0);
      try {
        const isImg = file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(file.name);
        const folder = isImg ? "wizard/images" : "wizard/docs";
        const cleanName = file.name.replace(/[^\w.-]+/g, "_");
        const key = `${folder}/${project.id}/${Date.now()}_${cleanName}`;

        await uploadMedia(file, key, (p: number) => setUploading(p));

        let docText = "";
        if (/\.(md|markdown|txt|text|json|csv|yaml|yml|tsv|xml|html|js|ts|py)$/i.test(file.name) || file.type.startsWith("text/")) {
          try {
            docText = await file.text();
          } catch { /* ignore text read fail */ }
        }

        const asset = await registerAsset({
          b2_key: key,
          kind: isImg ? "image" : "file",
          project_id: project.id,
          content_type: file.type || (isImg ? "image/jpeg" : "application/octet-stream"),
          bytes: file.size,
          origin: "uploaded",
          tags: ["wizard-attachment"],
          meta: {
            original_name: file.name,
            size: file.size,
            ...(docText ? { text_content: docText.slice(0, 100000), text_preview: docText.slice(0, 3000) } : {}),
          },
        });

        if (isImg) {
          await enqueueJob({
            kind: "asset_ingest", lane: "cpu", priority: 60,
            payload: { asset_id: asset.id },
          }).catch(() => {});
        }

        const newAttachment: ChatAttachment = {
          kind: "asset",
          id: asset.id,
          b2_key: asset.b2_key,
          media: isImg ? "image" : "file",
          label: file.name,
          ...(docText ? { text_content: docText } : {}),
          ...(asset.width ? { width: asset.width } : {}),
          ...(asset.height ? { height: asset.height } : {}),
          ...(file.size ? { bytes: file.size } : {}),
        };

        setAttachments((cur) => [...cur, newAttachment]);
      } catch (e) {
        setChatErr(`Upload failed for ${file.name}: ${String((e as Error).message || e).slice(0, 100)}`);
      } finally {
        setUploading(null);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    }
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    dragCounter.current = 0;
    setDragOver(false);
    if (e.dataTransfer.files?.length) {
      void onUploadFiles(e.dataTransfer.files);
      return;
    }
    const raw = e.dataTransfer.getData("application/x-qamba-asset");
    if (raw) {
      let id = raw;
      try { id = (JSON.parse(raw) as { id: string }).id ?? raw; } catch { /* bare id */ }
      try {
        const { data: asset } = await supabase.from("assets").select("*").eq("id", id).maybeSingle();
        if (asset) {
          const isImg = asset.kind === "image";
          setAttachments((cur) => cur.some((x) => x.id === asset.id) ? cur : [...cur, {
            kind: "asset",
            id: asset.id,
            b2_key: asset.b2_key,
            media: isImg ? "image" : "file" as never,
            label: asset.b2_key.split("/").pop() ?? asset.id,
            ...(asset.width ? { width: asset.width } : {}),
            ...(asset.height ? { height: asset.height } : {}),
            ...(asset.bytes ? { bytes: asset.bytes } : {} as never),
          }]);
        }
      } catch { /* ignore */ }
    }
  };

  // Resume once, on open. After that the user's choice wins — re-running this
  // would yank them out of a session they deliberately started. The same goes
  // for a *slow* resume: the sessions query is a round trip, and if the user
  // has started typing by the time it lands, restoring the old draft over the
  // top of them is worse than not restoring at all.
  const resumed = useRef(false);
  // The same fact as STATE, for the URL sync below. `resumed` flips inside the
  // resume effect, i.e. in the same effect flush as the sync, before the
  // hydrated step has rendered. Read there, the sync saw "restored, still on
  // step 1", rewrote /guide/render to /guide/brief, and on the next render
  // took that URL change as a request for the Brief: the reopened session
  // landed on step 1 and saved it. State set beside `hydrate` arrives in the
  // same render as the restored step.
  const [routeReady, setRouteReady] = useState(false);
  // A wizard opened WITH a sentence (the projects page's composer, for a brand
  // new project) starts that interview rather than resuming an older draft:
  // the sentence is what the user just asked for.
  const seedModal = opener?.seed?.trim() ? opener : null;
  const pendingSeed = seedModal && !consumedSeeds.has(seedModal) ? seedModal.seed!.trim() : null;
  const restoring = !sessions && !threadId && !resumed.current && !pendingSeed;
  useEffect(() => {
    if (fixtureMode) { resumed.current = true; return; }
    if (resumed.current || (!sessions && !pendingSeed)) return;
    resumed.current = true;
    setRouteReady(true);
    if (pendingSeed && seedModal) {
      // Once per opening, whatever re-renders or remounts follow.
      consumedSeeds.add(seedModal);
      if (threadId || sent) return;
      const ids = seedModal.seedAssets ?? [];
      void (async () => {
        // The files the user attached on the way in ride the first message,
        // exactly as if they had been dropped on the composer.
        let seedAttach: ChatAttachment[] = [];
        if (ids.length) {
          const { data } = await supabase.from("assets").select("*").in("id", ids);
          const rows = (data ?? []) as Asset[];
          // A song brought in through the song door IS the music video's
          // master track — the same thing "Bring the song" sets.
          const song = seedModal.start === "song" ? rows.find((a) => a.kind === "audio") : undefined;
          if (song) {
            setAudio({ id: song.id, name: (song.meta as { original_name?: string } | null)?.original_name
              ?? song.b2_key.split("/").pop() ?? "song" });
          }
          seedAttach = rows.map((a) => ({
            kind: "asset" as const,
            id: a.id,
            b2_key: a.b2_key,
            media: (a.kind === "image" ? "image" : "file") as never,
            label: (a.meta as { original_name?: string } | null)?.original_name
              ?? a.b2_key.split("/").pop() ?? a.id,
            ...(a.width ? { width: a.width } : {}),
            ...(a.height ? { height: a.height } : {}),
            ...(a.bytes ? { bytes: a.bytes } : {} as never),
          }));
        }
        await sendTurn(undefined, false, pendingSeed, seedAttach);
      })();
      return;
    }
    if (threadId || sent || draft.trim()) return;   // they got here first
    // On the guide, a URL naming a step past the Brief reopens the session that
    // can show it, a queued one included (see pickGuideSession).
    const t = page
      ? pickGuideSession(sessions ?? [], requestedStep.current, episode?.id ?? null)
      : pickResumeSession(sessions ?? []);
    if (t) hydrate(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, fixtureMode, pendingSeed]);

  const flushWizardState = (overrides: { step?: number; planJobId?: string | null } = {}) => {
    if (!threadId) return;
    void saveWizardState(threadId, wizardStateTo({
      step: overrides.step ?? step,
      planJobId: overrides.planJobId !== undefined ? overrides.planJobId : planJobId,
      replanJobId, medium, tier, lengthS, experts, backend, res, post,
      auto: [...auto],
      refine, videoModel, videoPlane, imageModel, imageQuality: sheetQuality, audio, score, queuedAt,
      dialogueProvider, voicePlane, dialogueMode,
    })).catch(() => { /* a lost autosave is not worth interrupting the draft */ });
  };

  const closeWizard = () => {
    flushWizardState();
    if (page) onExit?.();
    else ws.closeModal();
  };

  // Write the session back whenever it moves. Nothing to save before the first
  // turn creates the thread — and nothing worth saving either.
  useEffect(() => {
    if (!threadId) return;
    const id = setTimeout(() => { flushWizardState(); }, 400);
    return () => clearTimeout(id);
  }, [threadId, step, planJobId, replanJobId, medium, tier, lengthS, experts, backend,
      res, post, auto, refine, videoModel, videoPlane, imageModel, sheetQuality, audio, score, queuedAt,
      dialogueProvider, voicePlane, dialogueMode]);

  // The transcript is the thread's own rows, so the local backend (which
  // pseudo-streams into chat_messages from the pod) and the hosted stream land
  // in the same place.
  const { data: messages, reload: reloadMessages } = useLiveQuery(
    () => (threadId ? loadMessages(threadId) : Promise.resolve([] as ChatMessage[])),
    ["chat_messages"], [threadId]);
  // The turn resolves in a closure created before `thread` came back, so the
  // reload it captured still loads "no thread → no messages" and blanks the
  // transcript it was meant to refresh. Always call the current one.
  const reloadRef = useRef(reloadMessages);
  reloadRef.current = reloadMessages;
  const { data: threadRow } = useLiveQuery(
    async () => {
      if (!threadId) return null;
      const { data } = await supabase.from("chat_threads")
        .select("id,brief").eq("id", threadId).maybeSingle();
      return data as { id: string; brief: Brief } | null;
    },
    ["chat_threads"], [threadId]);

  /** Thumbnails for the brief's `ref_asset_ids`, off the thread's own rows. */
  const briefPictures = useMemo(() => attachedPictures(messages), [messages]);

  // chat_threads.brief is the source of truth; the SSE `brief` event is just
  // the same write arriving sooner. Only take the row between turns, so a
  // realtime message that predates the current turn can't roll the panel back.
  useEffect(() => {
    if (!live && threadRow?.brief && Object.keys(threadRow.brief).length) setBrief(threadRow.brief);
  }, [threadRow, live]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages, live]);

  const readiness = briefReadiness(brief);
  const interpretedBrief = briefToPlan(brief, { lengthS, experts, medium });
  // Local flag first: the hosted path writes the user row server-side, so
  // waiting for chat_messages to come back left the draft button dead for a
  // second after every turn — exactly when people reach for it.
  const hasSaid = sent || !!messages?.some((m) => m.role === "user");

  const editFromRow = (m: ChatMessage) => {
    const t = turnFromRow(m.content);
    if (!editingMsgId) preEditDraftRef.current = { text: draft, sideText: sideDraft, attachments };
    setEditingMsgId(m.id);
    if (step === 1) {
      setDraft(t.text);
      setWizardDraft(project.id, threadId, t.text);
      setAttachments(t.attachments as ChatAttachment[]);
      requestAnimationFrame(() => composerRef.current?.focus());
    } else {
      setSideDraft(t.text);
      setWizardSideDraft(project.id, threadId, t.text);
      requestAnimationFrame(() => sideInputRef.current?.focus());
    }
    setChatErr(null);
  };

  const cancelEdit = () => {
    const prev = preEditDraftRef.current;
    setEditingMsgId(null);
    preEditDraftRef.current = null;
    if (prev) {
      setDraft(prev.text);
      setWizardDraft(project.id, threadId, prev.text);
      setSideDraft(prev.sideText);
      setWizardSideDraft(project.id, threadId, prev.sideText);
      setAttachments(prev.attachments);
    }
  };

  /** `retry` re-runs the turn already posted (after a provider failure);
   *  `studioKey` re-runs the one held back while we asked for a key. */
  const sendTurn = async (studioKey?: string, retry = false, seedText?: string,
                          seedAttach?: ChatAttachment[], seedBackend?: string, seedLengthS?: number) => {
    const held = studioKey || retry;
    // A seed is the sentence the user typed on the projects page before the
    // wizard existed: it is sent as their first message, and it is not the
    // composer's text, so the composer is left alone.
    const text = seedText?.trim() || (held ? pendingRef.current : draft.trim());
    if ((!text && !attachments.length) || (live && !held)) return;
    const sendingText = text || (attachments.length === 1
      ? `I've attached ${attachments[0].label || "a file"} for this project.`
      : `I've attached ${attachments.length} files for this project.`);
    pendingRef.current = sendingText;
    if (!held && !seedText) {
      setDraft("");
      clearWizardDraft(project.id, threadId);
    }
    const curAttachments = seedText ? (seedAttach ?? []) : attachments;
    if (!held && !seedText) setAttachments([]);
    setSent(true);
    setChatErr(null); setNotice(null); setLive({ text: "", tools: [] });
    if (!held && !seedText && editingMsgId && threadId) {
      const editId = editingMsgId;
      setEditingMsgId(null);
      preEditDraftRef.current = null;
      try {
        await truncateThreadFrom(threadId, editId);
        reloadRef.current();
      } catch (e) {
        setLive(null);
        setChatErr(describeDirectorError(String((e as Error).message || e)));
        return;
      }
    }
    const req = {
      project_id: project.id, episode_id: episode?.id, thread_id: threadId, text: sendingText,
      backend: seedBackend ?? backend,
      experts, length_s: seedLengthS ?? lengthS,
      // A retry answers the message already in the thread rather than posting
      // it again — nobody said it twice.
      resume: retry && !!threadId,
      persona: { medium, extra: "" },
      attachments: curAttachments,
    };
    const onEv = (ev: DirectorEvent) => {
      if (ev.t === "thread") {
        clearWizardDraft(project.id, null);
        setThreadId(ev.id);
      }
      else if (ev.t === "delta") setLive((s) => s && { ...s, text: s.text + ev.text });
      else if (ev.t === "tool") {
        setLive((s) => s && {
          ...s,
          tools: ev.status === "run"
            ? [...s.tools, { name: ev.name, status: "run" }]
            : s.tools.map((t) => (t.name === ev.name ? { ...t, status: ev.status } : t)),
        });
      } else if (ev.t === "brief") setBrief(ev.brief as Brief);
      else if (ev.t === "fallback") {
        // The turn is still running on the next provider — a notice, not an error.
        setNotice(`${backendLabel(ev.from)} was ${ev.reason} — continuing on ${backendLabel(ev.to)}.`);
        setRanOn(ev.to);
      } else if (ev.t === "done") { if (ev.backend) setRanOn(ev.backend); }
      else if (ev.t === "error") setChatErr(describeDirectorError(ev.message));
    };
    try {
      await queueLocalBriefTurn({ ...req, project }, onEv);
    } catch (e) {
      setChatErr(describeDirectorError(String((e as Error).message || e)));
    } finally {
      setLive(null); reloadRef.current();
    }
  };

  // ---- cast & world side chat -------------------------------------------
  // The same thread as the interview, so the director already remembers what
  // the piece is; what it cannot see is what the planner wrote into the bible
  // afterwards, which is this whole step — that goes in as persona.extra.
  const castWorldState = () => {
    const refsOf = (id: string) => (world?.links ?? []).filter((l) => l.entry_id === id).length;
    const asRow = (b: { id: string; name: string; identity_line: string | null; status: string }) => ({
      name: b.name, identity_line: b.identity_line, status: b.status, refs: refsOf(b.id),
    });
    return {
      brief, medium, lengthS,
      cast: (world?.bible ?? []).filter((b) => b.kind === "character").map(asRow),
      world: (world?.bible ?? []).filter((b) => b.kind === "environment").map(asRow),
      props: (world?.bible ?? []).filter((b) => b.kind === "prop").map(asRow),
    };
  };

  const askDirectorHere = async (contextFor: () => string, studioKey?: string) => {
    const text = studioKey ? pendingRef.current : sideDraft.trim();
    if (!text || (live && !studioKey)) return;
    pendingRef.current = text;
    if (!studioKey) {
      setSideDraft("");
      clearWizardSideDraft(project.id, threadId);
    }
    setChatErr(null); setLive({ text: "", tools: [] });
    if (!studioKey && editingMsgId && threadId) {
      const editId = editingMsgId;
      setEditingMsgId(null);
      preEditDraftRef.current = null;
      try {
        await truncateThreadFrom(threadId, editId);
        reloadRef.current();
      } catch (e) {
        setLive(null);
        setChatErr(describeDirectorError(String((e as Error).message || e)));
        return;
      }
    }
    const req = {
      project_id: project.id, episode_id: episode?.id, thread_id: threadId, text,
      backend,
      persona: { medium, extra: contextFor() },
    };
    const onEv = (ev: DirectorEvent) => {
      if (ev.t === "thread") {
        clearWizardSideDraft(project.id, null);
        setThreadId(ev.id);
      }
      else if (ev.t === "delta") setLive((s) => s && { ...s, text: s.text + ev.text });
      else if (ev.t === "tool") {
        setLive((s) => s && {
          ...s,
          tools: ev.status === "run"
            ? [...s.tools, { name: ev.name, status: "run" }]
            : s.tools.map((t) => (t.name === ev.name ? { ...t, status: ev.status } : t)),
        });
      } else if (ev.t === "fallback") {
        setNotice(`${backendLabel(ev.from)} was ${ev.reason} — continuing on ${backendLabel(ev.to)}.`);
      } else if (ev.t === "error") setChatErr(describeDirectorError(ev.message));
    };
    try {
      // The full director toolset, not the interview's: this is where
      // "add a costume" has to become a bible row.
      await queueLocalDirectorTurn({ ...req, project }, onEv);
    } catch (e) {
      setChatErr(describeDirectorError(String((e as Error).message || e)));
    } finally {
      setLive(null); reloadRef.current(); reloadWorld();
    }
  };

  const askAboutCast = (studioKey?: string) =>
    askDirectorHere(() => castWorldContext(castWorldState()), studioKey);

  /** The storyboard, with the ids update_scene/update_beat need. */
  const askAboutStoryboard = (studioKey?: string) =>
    askDirectorHere(() => storyboardContext({
      blocks: blockCount, totalS, medium,
      video: activeVideoModel(videoRow ?? null),
      scenes: (world?.scenes ?? []).map((sc) => ({
        id: sc.id, idx: sc.idx, slug: sc.slug, duration_ms: sc.duration_ms,
        scene_prompt: sc.scene_prompt,
        environment: world?.bible.find((b) => b.id === sc.environment_id)?.name ?? null,
        cast: (sc.cast_ids ?? []).map((id) => world?.bible.find((b) => b.id === id)?.name)
          .filter(Boolean) as string[],
        beats: (world?.beats.get(sc.id) ?? []).map((b) => ({
          id: b.id, idx: b.idx, action: b.action, camera: b.camera,
          duration_ms: b.duration_ms,
          dialogue: (b.dialogue ?? []).map((d) => ({
            speaker: world?.bible.find((x) => x.id === d.speaker_id)?.name ?? d.speaker,
            line: d.line,
          })),
        })),
      })),
    }), studioKey);

  // Dropping an entry writes the row, not just local state: the next turn reads
  // chat_threads.brief for its context, so a correction the model can't see
  // would come straight back.
  const dropFromBrief = async (key: keyof Brief, name: string) => {
    const list = brief[key];
    if (!Array.isArray(list)) return;
    // A string list drops every phrasing the shown entry stood for — the panel
    // folds rewordings into one entry (`tidyBrief`), and leaving the hidden
    // twin behind would bring it straight back as the next in line. A named
    // list (cast, world, props) drops by name.
    const kept = BRIEF_STRING_LISTS.has(key)
      ? dropFromBriefList(brief, key, name)
      : (list as { name?: string }[]).filter(
          (x) => (x?.name ?? "").toLowerCase() !== name.toLowerCase());
    const next = { ...brief, [key]: kept } as Brief;
    setBrief(next);
    if (threadId) await supabase.from("chat_threads").update({ brief: next }).eq("id", threadId);
  };

  // Dictation straight into the composer — the wizard used to punt "voice mode"
  // at the dock, which meant leaving the brief you were in the middle of.
  const toggleMic = () => {
    if (listening) { recRef.current?.stop(); return; }
    const w = window as unknown as Record<string, unknown>;
    const Ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as
      (new () => { lang: string; continuous: boolean; interimResults: boolean;
                   onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>>;
                                    resultIndex: number }) => void) | null;
                   onend: (() => void) | null; start(): void; stop(): void }) | undefined;
    if (!Ctor) { setChatErr("Voice input needs Chrome or Edge"); return; }
    const rec = new Ctor();
    rec.lang = "en-US"; rec.continuous = true; rec.interimResults = false;
    // Into whichever composer is on screen: the interview on step 1, the
    // side conversation after it. Decided when dictation starts.
    const into = step === 1 ? setDraft : setSideDraft;
    rec.onresult = (ev) => {
      let t = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) t += ev.results[i][0].transcript;
      into((d) => (d ? `${d} ` : "") + t.trim());
    };
    rec.onend = () => setListening(false);
    recRef.current = rec; rec.start(); setListening(true);
  };
  useEffect(() => () => recRef.current?.stop(), []);

  // The picked model's own block limits (COSTU-20): an LTX 2.5 episode packs
  // into 9.125 s blocks, H3 into 14.292 s ones. Before anything is planned the
  // count is an estimate at the planner's typical fill (13 s of H3's 14.292 s),
  // scaled to the model's ceiling.
  const blockLim = useMemo(() => blockLimits(videoRow ?? null) ?? gridLimits("h3")!, [videoRow]);
  const blockCount = useMemo(() => {
    if (world?.blocks.length) return world.blocks.length;
    const dur = world?.scenes.reduce((s, x) => s + x.duration_ms, 0) ?? lengthS * 1000;
    return Math.max(1, Math.ceil(dur / (blockLim.block_max_ms * (13000 / 14292))));
  }, [world, lengthS, blockLim]);
  const totalS = (world?.scenes.reduce((s, x) => s + x.duration_ms, 0) ?? lengthS * 1000) / 1000;
  // Which family is rendering — a turbo model samples 6 steps instead of 20,
  // and LTX 2.5 measured 79s warm for a 6.4s shot where H3 turbo took ~220s.
  // Both feed the ETA below (and its fallback strings); the dollar figure they
  // used to scale is gone with the rest of the estimate card.
  const isTurbo = videoModel.includes("turbo");
  const isLtx = videoModel.startsWith("ltx");

  useEffect(() => {
    if (step !== 4) return;
    let live = true;
    // ONE ESTIMATE PER BLOCK, sized from the storyboard's own length. The
    // constants this replaced ("~45m", "~18m") said the same thing for three
    // blocks and for thirty. Each block renders its content plus the warmup
    // the pass trims off its head, on H3's frame grid (LTX's 8n+1 lands within
    // a frame of it).
    const blockMs = (totalS * 1000) / Math.max(1, blockCount);
    const frames = padFrames(blockLim.grid, msToFramesCeil(blockMs) + blockLim.warmup_frames);
    const qs = Array.from({ length: blockCount }, () => ({
      kind: "master_pass", modelId: videoModel, mode: "r2v",
      width: RES_DIMS[res].w, height: RES_DIMS[res].h, frames,
      // Only an UNKNOWN model's pace is scaled by steps (against the studio
      // prior); a known one is learned per model, because turbo and PDD
      // measured a 2x difference that their step counts do not predict.
      steps: isTurbo || isLtx ? 6 : 20, coldLoad: true,
      plane: renderHere ? ("desktop" as const) : ("pod" as const),
    }));
    // The desktop learns from THIS machine's renders only: a pod's pace says
    // nothing about a laptop's, and the estimate says "calibrating" instead.
    const rows = renderHere
      ? detectHardware().then((hw) => localTimingRows(hw)).catch(() => [])
      : loadTimings();
    rows.then((ts) => { if (live) setEta(estimateBatch(ts, qs)); })
      .catch(() => { if (live) setEta(estimateBatch([], qs)); });
    return () => { live = false; };
  }, [step, blockCount, totalS, res, videoModel, isTurbo, isLtx, renderHere, blockLim]);

  const launchPlan = async () => {
    if (planningRef.current) return;
    if (audio && score && !musicSourceChoice) {
      throw new Error("Choose the uploaded track or generated score before planning.");
    }
    planningRef.current = true;
    try {
    const planAudio = audio && (!score || musicSourceChoice === "uploaded") ? audio : null;
    const planScore = score && (!audio || musicSourceChoice === "generated") ? score : null;
    let target = ep ?? (await mainEpisode(project.id));
    if (!target) return;
    // A series planned from its home page goes into a NEW episode, made the way
    // the top bar's "New episode" makes one — unless the episode in hand has no
    // storyboard yet, in which case it IS the new one and a second would be an
    // empty episode nobody asked for.
    if (wantsNewEpisode && !newEp && !planEpRow) {
      const used = (await storyboardsForEpisode(target.id)).length > 0;
      if (used) {
        const n = (await loadEpisodes(project.id)).length + 1;
        target = await createEpisode(project.id, `EP${String(n).padStart(2, "0")}`, `Episode ${n}`);
        setNewEp(target);
        // The guide follows the session to its new episode; the modal sat
        // over that episode's storyboard.
        nav(page ? guideHref(project.id, target.id)
          : `/project/${project.id}/ep/${target.id}/storyboard`);
      }
    }
    // Hand over the structured brief, not a transcript: the planner reads
    // logline + notes, and briefToPlan is what keeps every fact the interview
    // established (cast looks, palette, expert calls) from evaporating here.
    const said = (messages ?? []).filter((m) => m.role === "user")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []) as { type?: string; text?: string }[])
      .filter((b) => b.type === "text").map((b) => b.text?.trim()).filter(Boolean).join("\n");
    const compiled = briefToPlan(brief, { lengthS, experts, medium });
    const logline = compiled.logline || said || project.logline || project.title;
    const notes = [compiled.notes, said && `In the user's own words:\n${said}`]
      .filter(Boolean).join("\n\n");
    // WHERE THE PLAN RUNS, decided before the row is written.
    //
    // `lane: "llm"` is the POD's queue and was unconditional, which made the
    // pod mandatory for the one thing a first-time user does first. `planHere`
    // answers whether THIS machine can run the same Python instead — engine
    // Python on disk, pipeline source bundled, and a backend it can serve — and
    // the row then lands on `local`, which only this machine claims.
    //
    // The LANES the plan emits are a separate question and are answered per
    // KIND: sheets and panels render here when the wizard picked a model this
    // machine has, voice references when there is a speech key of the user's
    // own, and a LOCAL project routes both regardless because the pod cannot
    // see its rows at all. `podStillNeeded` is what the step-4 copy says out
    // loud rather than leaving a job kind queued for a box nobody started.
    const here = await planHere(backend);
    // THE PLANE IS THE USER'S NOW, so it is passed rather than re-derived:
    // the picker offers a model on each plane that could serve it, and a lane
    // computed from `renderableHere` alone would overrule the card they chose.
    const lanes = here
      ? await planLanesHere(imageModel, project.id, modelKeyOf(videoModel),
                            { render: videoPlane,
                              speech: voicePlane === "cloud" ? "cloud" : "local" })
      : {};
    // A SPEECH KEY IS SPENT BY THE PLAN ITSELF, not only by the voice jobs it
    // queues: `dialogue_synth` synthesizes every line here to floor its shot's
    // duration, which is the measurement that replaced the words-per-second
    // guess behind DIALOGUE_CUTOFF. Without it the plan keeps the guess — a
    // worse storyboard, silently — so it is unioned into the spendable set
    // rather than left to the backend picker, which is about text.
    const providers = here
      ? [...new Set([...here.providers, ...(await speechProvidersHere())])] : [];
    const planBackend = pipelineBackendId(backend);
    const planModel = pipelineModel(planBackend);
    // WHAT THIS PLAN DRAWS ON ITS OWN. Split across the payload and the brief
    // because that is where the worker reads each one — see `planAutoFlags`,
    // which is pinned against `llm.py` precisely because a flag on the wrong
    // object is not an error: the default is TRUE, so it generates anyway and
    // nothing says so. Tier 1 prepares references but waits for render review.
    const autoFlags = planAutoFlags(autoForTier(tier, auto));
    const j = await enqueueJob({
      kind: "llm_task", lane: here ? "local" : "llm", priority: 20,
      project_id: project.id, episode_id: target.id,
      payload: {
        task: "plan_storyboard", project_id: project.id, episode_id: target.id,
        ...(here ? { lanes, byok_providers: providers } : {}),
        ...(imageQuality ? { image_quality: imageQuality } : {}),
        brief: {
          logline, notes, medium,
          duration_target_ms: (brief.shape?.length_s ?? lengthS) * 1000,
          audio_asset_id: planAudio?.id ?? null,
          // Generated in the BACKGROUND, alongside the sheets and voices, and
          // depended on by launch_render — so a music video's blocks are still
          // planned against a real track and its beat grid rather than against
          // silence. See llm.py's score section.
          ...(planScore ? {
            music: {
              generate: true,
              prompt: planScore.prompt.trim() || undefined,
              lyrics: planScore.instrumental ? undefined : planScore.lyrics.trim() || undefined,
              instrumental: planScore.instrumental,
              model_key: planScore.hosted ? undefined : planScore.model,
              // a hosted model (Suno) is queued by its catalog id instead
              ...(planScore.hosted ? { model_id: planScore.hosted } : {}),
              // ACE-Step only — Music 3 has no BPM input, and sending one
              // would be a payload key nothing reads.
              ...(planScore.model.startsWith("acestep") ? { bpm: planScore.bpm } : {}),
            },
          } : {}),
          experts,
          structured: brief,
          thread_id: threadId,
          ...autoFlags.brief,
        },
        ...autoFlags.payload,
        // Every path waits for the separate model and render review. Tier 1
        // can still prepare references automatically; launch_render is queued
        // only by queueEpisode after the user confirms its actual settings.
        // The worker also auto-launches whenever tier == 1, regardless of
        // auto_launch. Preserve the user's tier in wizard state and the final
        // approval, but send tier 2 for this review-first planning pass.
        ...reviewFirstPlanMode(),
        ...(Object.keys(episodeParams).length ? { params: episodeParams } : {}),
        dims: RES_DIMS[res],
        video_model: videoModel,
        // v4 is ElevenLabs plus a model; Drama is its own provider
        ...voicePlanFields(dialogueProvider),
        // Sent BOTH ways: the worker composes boards unless told not to.
        block_sheets: boards,
        // The planner runs on whatever model ran the interview — picking a
        // backend for the brief and then having the plan land on a different
        // one (with different limits and a different bill) is a surprise.
        // A specific CHAT model (Sonnet, Sol, Terra, …) has no counterpart in
        // the worker's own backend selection — `pipelineBackendId` collapses
        // it to the provider the job can actually resolve, so the plan spends
        // the same credential the interview ran on rather than a re-guessed
        // default. See src/lib/director.ts.
        backend: planBackend,
        ...(planModel ? { llm_model: planModel } : {}),
        // sheet_job puts this straight on `payload.model_key`, which the worker
        // resolves against model_map — so it has to be the map key, not the
        // catalog id the picker holds.
        image_model: modelKeyOf(imageModel),
        persona: buildPersona({
          medium, genre: project.genre, style: projStyle,
          extra: `Experts in the room: ${experts.map(
            (id) => EXPERTS.find((e: { id: string }) => e.id === id)?.label ?? id).join(", ")}.`,
        }),
      },
    });
    setPlanJobId(j.id);
    setStep(2);
    // Flush immediately so clicking off One-shot right after starting a plan
    // never drops `plan_job_id` during the 400 ms autosave debounce.
    flushWizardState({ step: 2, planJobId: j.id });
    } finally { planningRef.current = false; }
  };

  // ---- re-plan: the two routes out of the popup ---------------------------
  //
  // Route 1, the cheap one, is what the Re-plan button did on its own: hand the
  // note to the director in the side chat, where `update_scene`/`update_beat`
  // edit these scenes in place. Nothing is thrown away and nothing is queued.
  const replanInChat = (note: string) => {
    setReplanOpen(false);
    setPhonePane("chat");
    setSideDraft("Rewrite these scenes yourself (edit them directly, don't queue "
                 + `a new plan) in this direction: ${note.trim()}`);
    requestAnimationFrame(() => sideInputRef.current?.focus());
  };

  // Route 2: the full staged studio, as version N+1. Every decision that can
  // silently produce a wrong-but-plausible job lives in `lib/replan.ts` — what
  // of the stored brief is the planner's INPUT, dropping the score spec,
  // refusing to auto-launch, keeping the draft-session stamp.
  const replanOnPod = async (choice: ReplanChoice) => {
    if (!world || !ep) return;
    setReplanBusy(true);
    setReplanErr(null);
    try {
      const compiled = briefToPlan(brief, { lengthS, experts, medium });
      const planBackend = pipelineBackendId(backend);
      const planModel = pipelineModel(planBackend);
      const j = await enqueueJob(replanJob({
        note: choice.note,
        previousStoryboardId: world.storyboard.id,
        withPrevious: choice.withPrevious,
        panels: choice.panels,
        stored: (world.storyboard.brief ?? null) as Record<string, unknown> | null,
        fallbackBrief: {
          logline: compiled.logline || project.logline || project.title,
          notes: compiled.notes, medium,
          duration_target_ms: (brief.shape?.length_s ?? lengthS) * 1000,
          experts, structured: brief,
        },
        projectId: project.id, episodeId: ep.id, threadId,
        imageModel: modelKeyOf(imageModel),
        ...(imageQuality ? { imageQuality } : {}),
        // A specific CHAT model (Sonnet, Sol, Terra, …) has no counterpart in
        // the worker's own backend selection — `pipelineBackendId` collapses
        // it to the provider the job can actually resolve, so the plan spends
        // the same credential the interview ran on rather than a re-guessed
        // default. See src/lib/director.ts.
        backend: planBackend,
        ...(planModel ? { llmModel: planModel } : {}),
        dims: { width: RES_DIMS[res].w, height: RES_DIMS[res].h },
        persona: buildPersona({
          medium, genre: project.genre, style: projStyle,
          extra: `Experts in the room: ${experts.map(
            (id) => EXPERTS.find((e: { id: string }) => e.id === id)?.label ?? id).join(", ")}.`,
        }),
      }));
      // Hold this version on screen until the new one is written, not merely
      // inserted. See `pinnedBoard`.
      setPinnedBoard(world.storyboard.id);
      setReplanJobId(j.id);
      setReplanOpen(false);
    } catch (e) {
      setReplanErr((e as Error).message);
    } finally {
      setReplanBusy(false);
    }
  };

  const queueEpisode = async () => {
    if (fixtureMode || !world || !ep || launchJobId || queuedAt || !launchGateRef.current.start()) return;
    setLaunching(true);
    setLaunchError(null);
    try {
      // THIS is the commit. Everything the plan invented has been a stamped
      // draft until now — invisible to the Bible page and the pickers, and
      // removable in one operation — because a wizard run that came back wrong
      // used to leave its phantom cast in a bible the whole series shares.
      // Pressing Queue is what makes it canon.
      if (threadId) {
        await confirmDraftSession(project.id, threadId);
      }
      const { error: approvalError } = await supabase.from("storyboards").update({
        status: "approved",
        brief: { post, resolution: res, video_model: videoModel, tier },
      }).eq("id", world.storyboard.id);
      if (approvalError) throw approvalError;
      const launched = await enqueueJob({
        kind: "launch_render", lane: "cpu", priority: 30,
        project_id: project.id, episode_id: ep.id,
        payload: {
          storyboard_id: world.storyboard.id, dims: RES_DIMS[res],
          model_id: videoModel,
          // Sent BOTH ways: the worker composes boards unless told not to.
          block_sheets: boards,
          // `launch_render` copies these onto every generation_block it plans,
          // and the block is what each render reads its model from — so the
          // choice made here is fixed for the whole episode, including a later
          // repair pass on one block. The SAME object rides the plan job for
          // tier 1; see `episodeParams`, which is where the reasoning lives
          // now. Two copies of this rule is exactly what let the one-shot path
          // drift and render on a checkpoint nobody picked.
          params: episodeParams,
        },
      });
      setLaunchJobId(launched.id);
      setFinalPhase("progress");
      // Stamp the session done before leaving, so reopening the wizard starts a
      // new brief instead of resuming an episode that is already rendering.
      const at = new Date().toISOString();
      setQueuedAt(at);
      if (threadId) {
        await saveWizardState(threadId, wizardStateTo({
          step: 4, planJobId, medium, tier, lengthS, experts, backend, res, post,
          refine, videoModel, imageModel, audio, score, queuedAt: at,
        })).catch(() => { /* the render is queued either way */ });
      }
    } catch (e) {
      launchGateRef.current.release();
      setLaunchError(`Could not queue the episode: ${(e as Error).message}`);
    } finally { setLaunching(false); }
  };

  /** Every reference of one entry, in slot order — what the viewer opens. */
  const refsOfEntry = (entryId: string): Asset[] =>
    (world?.links ?? [])
      .filter((l) => l.entry_id === entryId)
      .map((l) => world?.assets.get(l.asset_id))
      .filter(Boolean) as Asset[];

  // Dragging a scene into a new position. The order is the storyboard's, so it
  // is written in one RPC (see reorderScenes) rather than a PATCH per row, and
  // that call marks the block plan stale exactly as an edit through the chat
  // would — a reorder changes what every block after it covers.
  const sceneIds = useMemo(() => (world?.scenes ?? []).map((s) => s.id), [world?.scenes]);
  const sbId = world?.storyboard.id;
  const drag = useDragReorder(sceneIds, useCallback(async (ids: string[]) => {
    if (!sbId) return;
    await reorderScenes(sbId, ids);
    reloadWorld();
  }, [sbId, reloadWorld]));

  /** A still already queued for this scene — one is plenty. */
  const stillInFlight = (sceneId: string) =>
    world?.sheetJobs.some((j) =>
      ((j.payload as Record<string, unknown>)?.target as { scene_id?: string })?.scene_id === sceneId);

  /**
   * The key still for a scene. One generator, shared with the storyboard page
   * and built on the panel machinery — see lib/panels.ts `sceneStillSpec` for
   * why this stopped picking its own references: the old lookup was "lowest
   * slot, first row wins" over a bible where every role sits at slot 0, so a
   * character's anchor was as likely to be her six-view turnaround grid as her
   * face plate, and a location's as likely to be a `detail` close-up as its
   * master.
   *
   * No reload here — the bulk "queue all" action fires one of these per scene
   * and reloads once at the end, rather than once per job inserted.
   */
  const enqueueStillJob = (scene: Scene) =>
    queueSceneStill(scene, {
      projectId: project.id, episodeId: ep?.id ?? null, bible: world!.bible,
      ...panelDefaults(project.settings as ProjectSettings | null, projStyle),
      // …but the wizard's own pick outranks the project default, for the same
      // reason `panelDefaults` prefers `projects.style` over the style guide: a
      // still has to match the sheets it is anchored on, and in this session
      // those were drawn by whatever is selected HERE.
      imageModel,
    });

  const generateStill = async (scene: Scene) => {
    if (!world || stillInFlight(scene.id)) return;
    await enqueueStillJob(scene);
    reloadWorld();
  };

  /** Shots with a panel already in flight, so a scene mid-draw does not offer
   *  to draw itself again — a second press is a second render per shot, not a
   *  no-op. `sheetJobs` is every queued/running `image_gen` of this project,
   *  so it carries the panel jobs beside the sheet ones; the target is what
   *  tells them apart (`{beat_id}` vs `{bible_entry_id}` vs `{scene_id}`).
   *  A `panel_alt` roll counts too — that shot is busy either way. */
  const panelsPending = useMemo(() => {
    const map = new Map<string, { status: string }>();
    for (const j of world?.sheetJobs ?? []) {
      const t = (j.payload as Record<string, unknown> | null)?.target as
        { beat_id?: string } | undefined;
      if (t?.beat_id) {
        const prev = map.get(t.beat_id);
        if (!prev || (prev.status === "queued" && j.status === "running")) {
          map.set(t.beat_id, { status: j.status });
        }
      }
    }
    return map;
  }, [world?.sheetJobs]);

  /** The scene's storyboard: one panel per shot, through the same generator
   *  the storyboard page and the planner use (lib/panels.ts). A breath beat is
   *  deliberately skipped there — it stages the place alone and its panel was
   *  measured as the line-up artifact — so `queueScenePanels` returns how many
   *  it actually drew rather than the beat count.
   *
   *  No reload here, for `enqueueStillJob`'s reason: the bulk action fires one
   *  of these per scene and reloads once at the end. */
  const enqueuePanelJobs = (scene: Scene) =>
    queueScenePanels(scene, world!.beats.get(scene.id) ?? [], {
      projectId: project.id, episodeId: ep?.id ?? null, bible: world!.bible,
      ...panelDefaults(project.settings as ProjectSettings | null, projStyle),
      // The wizard's own pick outranks the project default, exactly as it does
      // for a still: a panel is anchored on the sheets this session drew.
      imageModel,
    });

  const generatePanels = async (scene: Scene) => {
    if (!world) return;
    setQueuingSceneId(scene.id);
    try {
      const n = await enqueuePanelJobs(scene);
      setNotice(n ? `${n} panel${n === 1 ? "" : "s"} queued for ${scene.slug ?? "the scene"}`
                  : "That scene has no shots to draw yet.");
      reloadWorld();
    } finally {
      setQueuingSceneId(null);
    }
  };

  /** One shot's panel. A drawn panel opens the redraw editor (its prompt and
   *  references, the way the storyboard page redraws one); a shot with no
   *  panel, or a picture you chose, gets a fresh panel through the same
   *  generator the scene batch uses. */
  const redrawPanel = async (scene: Scene, beat: Beat) => {
    if (!world) return;
    const pic = beatImageId(beat);
    if (pic.id && pic.kind === "panel") {
      const src = await loadGenerationSource(pic.id);
      if (src?.prompt) {
        setRegen({ asset: src.asset, prompt: src.prompt, refs: src.refs, label: src.label ?? null, beatId: beat.id });
        return;
      }
    }
    setDrawingBeat(beat.id);
    try {
      await queueBeatPanel(scene, beat, {
        projectId: project.id, episodeId: ep?.id ?? null, bible: world.bible,
        ...panelDefaults(project.settings as ProjectSettings | null, projStyle),
        imageModel,
      }, world.beats.get(scene.id) ?? []);
      setNotice(`Panel queued for shot ${beat.idx + 1} of ${scene.slug ?? "the scene"}`);
      reloadWorld();
    } finally {
      setDrawingBeat(null);
    }
  };

  /** Every scene whose storyboard is still blank — nothing drawn, nothing in
   *  flight. Drawing redraws a whole scene, so the bulk action deliberately
   *  skips a scene that already has panels rather than rolling them again. */
  const scenesNeedingPanels = (world?.scenes ?? []).filter((s) => {
    const shots = (world?.beats.get(s.id) ?? []).filter((b) => !b.meta?.breath);
    return shots.length > 0
      && shots.every((b) => !beatImageId(b).id && !panelsPending.has(b.id));
  });

  const queueAllPanels = async () => {
    if (!world || !scenesNeedingPanels.length) return;
    await Promise.all(scenesNeedingPanels.map((s) => enqueuePanelJobs(s)));
    reloadWorld();
  };

  /** Something is already drawing for this entry — an anchor plate, or the
   *  coverage take behind it. THE TWO NAME THE ENTRY DIFFERENTLY: `image_gen`
   *  puts it in `target.bible_entry_id` and `orbit_sheet` takes a bare
   *  `entry_id`, so reading only the first reports an entry whose anchors have
   *  landed and whose take is still queued as idle — and every press of the
   *  bar would queue another take of it. */
  const sheetInFlight = (entryId: string) =>
    world?.sheetJobs.some((j) => {
      const p = (j.payload ?? {}) as Record<string, unknown>;
      return (p.target as { bible_entry_id?: string } | undefined)?.bible_entry_id === entryId
        || p.entry_id === entryId;
    });

  /** A character sheet is two shots (face, full body) at slot/slot+1 — "More
   * refs" appends past whatever is already there, so callers pass where to
   * start: `refs.length` to add on, or 0 after a regen has cleared the set. */
  /** Era and palette, exactly as `llm.sheet_job` puts them on every plate the
   *  PLANNER draws. Without it a regenerated sheet is composed from a shorter
   *  prompt than its siblings and drifts out of the set — which reads as "the
   *  one I re-rolled doesn't match", and is the same class of inconsistency as
   *  redrawing characters and leaving the locations alone. The planner writes
   *  it onto the storyboard's brief, so this is that row, not a second copy. */
  const worldBible = useMemo(() => {
    const w = ((world?.storyboard.brief as { world?: Record<string, unknown> } | null)
      ?.world) ?? null;
    if (!w) return undefined;
    const keep = ["era", "palette", "style_notes"]
      .filter((k) => typeof w[k] === "string" && (w[k] as string).trim());
    return keep.length ? Object.fromEntries(keep.map((k) => [k, w[k]])) : undefined;
  }, [world?.storyboard.brief]);

  /** The two lanes a sheet can be claimed from — this machine, or the pod. */
  type SheetLane = "local" | "gpu";

  /** Where a coverage take runs. Resolved ONCE per user action and threaded
   *  down: `sheetsHere` walks the desktop model map, and asking it per entry
   *  is nineteen invokes to answer one question that cannot change mid-click. */
  const resolveSheetLane = async (): Promise<SheetLane> => {
    try {
      const { sheetsHere } = await import("../../lib/desktopPlanner.ts");
      return (await sheetsHere()) ? "local" : "gpu";
    } catch { return "gpu"; }
  };

  /**
   * Every remaining view of an entry, as ONE H3 take conditioned on the plates
   * just queued (`orbit_sheet`, `sheet_mode: "coverage"`).
   *
   * WHAT IT ADDS, per kind — this is the whole reason the step's Generate
   * stopped being N independent renders:
   *   character   full_body, face, side and the six-view contact sheet that
   *               fills `turnaround`, which `ref_plan_for` stages IN PLACE OF
   *               full_body: six agreeing views at one slot's cost.
   *   environment master, alt_angle, atmosphere and detail — all four plates
   *               `plate_plan` rotates through, from one pass — plus the
   *               eight-view contact sheet that fills `coverage`, the
   *               location's twin of the turnaround. `ref_plan_for` stages
   *               THAT in place of the master, so a block is handed every
   *               placement at the one slot a location gets.
   * A PROP gets none: it is one flat product shot, which is not a thing to
   * take eight views of, and `handle_orbit_sheet` refuses the kind outright.
   *
   * It DEPENDS on the anchor rather than racing it — `_sheet_refs` reads live
   * plates and a take queued beside its own anchor would find none and raise
   * "has no reference plates to build a sheet from". A failed anchor takes it
   * down with it through `fail_dependents`, which is right: the take exists to
   * reconcile pictures that were never drawn.
   *
   * NOT fatal to the caller. The anchor plates are already in by the time this
   * runs, so an entry whose take could not be queued is exactly as drawn as it
   * was before this existed — and a thrown error here would take the whole
   * bulk action down with it and leave the rest of the bible untouched.
   */
  const enqueueSheetTake = async (entry: BibleEntry, deps: string[],
                                  lane?: SheetLane) => {
    if (entry.kind !== "character" && entry.kind !== "environment") return;
    try {
      await enqueueJob({
        kind: "orbit_sheet", lane: lane ?? (await resolveSheetLane()),
        priority: 20, project_id: project.id,
        ...(deps.length ? { depends_on: deps } : {}),
        payload: {
          entry_id: entry.id, sheet_mode: "coverage",
          label: `${entry.name.split(" — ")[0].slice(0, 44)} · `
               + `${entry.kind === "character" ? "turnaround" : "coverage"} sheet`,
        },
      });
    } catch (e) {
      // A LOCAL project on a build whose Python cannot claim the kind is the
      // one that lands here, and its message already says so.
      setChatErr(`Sheet views for ${entry.name}: `
                 + String((e as Error).message || e).slice(0, 140));
    }
  };

  const enqueueCharacterRefs = async (c: BibleEntry, atSlot: number):
      Promise<string[]> => {
    const anchors: string[] = [];
    for (let i = 0; i < 2; i++) {
      // THE BODY SHEET IS COMPOSED OVER THE FACE PLATE, which this bar did not
      // do and `llm.sheet_job` always has. Drawn independently, the two are
      // two text-to-image renders of the same sentence at different random
      // seeds — so the face and the figure came back as different people often
      // enough to be reported as one, and neither is wrong on its own terms.
      // The face is the identity anchor EVERY other sheet derives from (the
      // turnaround, the outfit variants, the panels), so a body that does not
      // match it is a second face loose in the bible.
      //
      // The anchor is the LATE-BOUND `{entry_id, roles}` form because the
      // plate it names is still queued at this point — `_resolve_anchor` reads
      // it at run time — and `depends_on` is what makes sure it has landed by
      // then. `lateBound` keeps the prompt composition on the pod for the same
      // reason: the reference set is not known here, and `from_ref` is what
      // swaps the descriptive framing for an instruction that uses it.
      const derived = i === 1;
      const role = i === 0 ? "face" : "full_body";
      anchors.push((await enqueueJob({
        kind: "image_gen", lane: "gpu", priority: 20, project_id: project.id,
        ...(derived && anchors.length ? { depends_on: [anchors[0]] } : {}),
        payload: {
          ...(derived
            ? { anchor_entry_id: c.id, anchor_roles: ["face"] }
            : {}),
          // Facts, not a sentence: the pipeline's Python writes the prompt in
          // the order the model that actually runs it reads best
          // (worker/image_prompt.py). The literal `prompt` beside it is the
          // fallback for a build whose worker predates `prompt_spec`.
          prompt_spec: {
            kind: "character", role,
            name: c.name, identity: c.identity_line ?? c.summary, style: projStyle,
            ...(worldBible ? { world: worldBible } : {}),
          },
          prompt: `character reference, ${role === "face" ? "face portrait" : "full body"}: ${c.identity_line ?? c.name}`,
          width: 1024, height: 1024, model_key: modelKeyOf(imageModel),
          ...(imageQuality ? { quality: imageQuality } : {}),
          // handle_image_gen defaults an absent seed to a fixed 0 — every
          // unseeded job with the same prompt/dims renders the same frame.
          // "Regen" only changes anything if this varies from the last call.
          seed: Math.floor(Math.random() * 1e9),
          target: { bible_entry_id: c.id, role, slot: atSlot + i },
          auto_accept: true,
        },
      })).id);
    }
    // The take that draws every OTHER view is queued by `enqueueRefsFor`, not
    // here — see its own note. These two plates are still their own renders
    // because `_sheet_refs` picks the face plate AND the body sheet where
    // `_anchor` would pick one, and reconciling those two is the take's whole
    // job; if it never runs (no pod, no 32GB checkpoint) the character is left
    // with exactly what this bar drew before rather than a face and nothing.
    return anchors;
  };

  // Both of these AWAIT their inserts: the bulk "generate the missing sheets"
  // action has to know when its jobs are actually IN before it re-enables its
  // own button, and the coverage take below needs the anchor's id to depend
  // on. Callers that want fire-and-forget still `void` them.
  const enqueueEnvironmentRef = async (e: BibleEntry, atSlot: number):
      Promise<string[]> => {
    const master = await enqueueJob({
      kind: "image_gen", lane: "gpu", priority: 20, project_id: project.id,
      payload: {
        prompt_spec: {
          kind: "environment", role: "master", name: e.name,
          identity: e.identity_line ?? e.summary, style: projStyle,
          ...(worldBible ? { world: worldBible } : {}),
        },
        prompt: `environment reference: ${e.identity_line ?? e.summary ?? e.name}`,
        width: 1280, height: 720, model_key: modelKeyOf(imageModel),
        ...(imageQuality ? { quality: imageQuality } : {}),
        seed: Math.floor(Math.random() * 1e9),
        target: { bible_entry_id: e.id, role: "master", slot: atSlot },
        auto_accept: true,
      },
    });
    // The other three plates the ring rotates through (`plate_plan`:
    // alt_angle, atmosphere, detail) come from the take `enqueueRefsFor`
    // queues next — which is also the only way to get them RIGHT on H3, since
    // drawn as three more independent renders anchored on the master they come
    // back as three crops of the same frontal view (why `llm.sheet_job` forces
    // them onto krea2). One take cannot drift between its own views.
    return [master.id];
  };

  /** A prop sheet is one picture, and the fields that decide what it shows live
   *  in `doc` — so this mirrors the planner's own `_prop_sheet_extra`
   *  (worker/llm.py) rather than sending a bare name. Two of them change the
   *  render outright and both have burned this project before:
   *
   *  * `reads` is the exact text printed on a readable. Left out, the model
   *    typesets its own words and every block that stages the sheet inherits
   *    the wrong document.
   *  * who it DEPICTS has to be an anchor, not an adjective — a sketchbook full
   *    of drawings OF Haru came back full of drawings of Aki, because her
   *    sheets are what the model had seen most of.
   *
   *  Anchors are the late-bound `{entry_id, roles}` form, so they resolve
   *  against whatever that character's / location's current sheet is at run
   *  time rather than pinning today's asset id. */
  const enqueuePropRef = async (p: BibleEntry, atSlot: number) => {
    const doc = (p.doc ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof doc[k] === "string" ? (doc[k] as string).trim() : "");
    const reads = str("reads"), depicts = str("depicts"), fixedTo = str("fixed_to");
    const text = [p.identity_line, p.summary, reads, depicts].filter(Boolean).join(" ");
    const byName = (kind: string, name: string) => (world?.bible ?? []).find(
      (b) => b.kind === kind && b.name.toLowerCase() === name.toLowerCase());

    const anchors: { entry_id: string; roles: string[] }[] = [];
    // Longest name first, so "Aki Minase" wins over a stray "Aki" inside it.
    const who = depicts ? byName("character", depicts) : [...(world?.bible ?? [])]
      .filter((b) => b.kind === "character")
      .sort((a, b) => b.name.length - a.name.length)
      .find((b) => new RegExp(`\\b${b.name.split(" — ")[0]
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text));
    if (who) anchors.push({ entry_id: who.id, roles: ["face", "full_body"] });
    // ONLY an explicit `fixed_to` counts as sited: a prop that merely appears
    // in one location is being carried, and photographing it as a fixture of
    // the room is the common case going wrong.
    const where = fixedTo ? byName("environment", fixedTo) : undefined;
    if (where) anchors.push({ entry_id: where.id, roles: ["master"] });

    return enqueueJob({
      kind: "image_gen", lane: "gpu", priority: 20, project_id: project.id,
      payload: {
        // `anchors` are LATE-BOUND — the sheets they name may not have
        // rendered yet — so the reference set is resolved at run time by
        // `_resolve_anchor`, which is also where the prompt is composed.
        // Resolving either here would stage nothing and quietly draw the
        // sketchbook full of the wrong person, which is the exact failure the
        // anchors exist to prevent.
        prompt_spec: {
          kind: "prop", role: "ref", name: p.name,
          identity: p.identity_line ?? p.summary, style: projStyle,
          ...(worldBible ? { world: worldBible } : {}),
          ...(reads ? { reads } : {}), ...(depicts ? { depicts } : {}),
          ...(where ? { sited: true } : {}),
        },
        prompt: `prop reference: ${p.identity_line ?? p.summary ?? p.name}`,
        width: 1024, height: 1024, model_key: modelKeyOf(imageModel),
        ...(imageQuality ? { quality: imageQuality } : {}),
        seed: Math.floor(Math.random() * 1e9),
        ...(anchors.length ? { anchors } : {}),
        target: { bible_entry_id: p.id, role: "ref", slot: atSlot },
        auto_accept: true,
      },
    });
  };

  /** Clear an entry's current sheet and generate a fresh one from slot 0 — a
   * re-roll, not an addition. Unlinks rather than deletes (`detachRef` only
   * touches `bible_assets`): the old images stay in the library exactly like
   * any other asset, the recycle bin is the deliberate place to actually
   * discard them, and this is a "these aren't the refs anymore" action, not
   * a "destroy these images" one. */
  const regenRefs = async (entry: BibleEntry) => {
    const links = (world?.links ?? []).filter((l) => l.entry_id === entry.id);
    if (!world || !links.length || sheetInFlight(entry.id)) return;
    await Promise.all(links.map((l) => detachRef(entry.id, l.asset_id)));
    // Through the same funnel as the bulk action, so a re-roll of one card
    // draws exactly what redrawing all of them would — the anchor AND the
    // take. Its own three-way branch is what let the two drift.
    await enqueueRefsFor(entry, undefined);
    reloadWorld();
  };

  /** Everything in the bible with no sheet at all. Each kind fails the same
   *  way and the failure is a picture, not an error: without a plate the model
   *  invents the room, without a prop sheet the object degrades mid-shot —
   *  AFTERLIGHT's polaroid was a blank white rectangle by 4.6s, and a warning
   *  sign named only in prose never appeared at all — and without a face plate
   *  a character is a different person in every block.
   *
   *  CHARACTERS ARE IN THIS LIST NOW. They were excluded on the reasoning that
   *  a face plate is the identity anchor everything else derives from, so the
   *  plan queues it rather than offering it as a catch-up. That held while the
   *  plan ALWAYS queued it; it is a choice now (`planAuto.ts`), and the bar
   *  that is supposed to say what has not been drawn would have reported a
   *  bible with no faces in it as complete. */
  const reflessEntries = (world?.bible ?? []).filter(
    (b) => (b.kind === "character" || b.kind === "environment" || b.kind === "prop")
      && !(world?.links ?? []).some((l) => l.entry_id === b.id));

  /** …and the half of that list nothing is already drawing.
   *
   *  A QUEUED SHEET DOES NOT CREATE ITS LINK UNTIL IT LANDS, so an entry stays
   *  `refless` for the whole render — which made the bulk action a button that
   *  looked like it had done nothing, over a notice that did not change, and
   *  then queued a SECOND sheet for every entry on the next press. Doubling the
   *  spend is a poor reward for pressing the one control whose own copy is
   *  about spending it wisely. What is in flight is reported instead of being
   *  re-queued. */
  const pendingRefs = reflessEntries.filter((e) => !sheetInFlight(e.id));
  const drawingRefs = reflessEntries.length - pendingRefs.length;

  /**
   * Everything one entry needs: its anchor plate(s), then the take that draws
   * every other view.
   *
   * THE TAKE IS QUEUED HERE, IN ONE PLACE, and that is the point rather than
   * tidiness. It used to be queued inside each kind's own enqueuer, and a
   * measured Redraw All came back with all six location masters and NOT ONE
   * location take while every character got theirs — two call sites doing the
   * same thing, one of them silently not. There is one now, so a kind cannot
   * differ from another kind: the shape below decides the ANCHORS and nothing
   * else, and whether a take follows is decided by `enqueueSheetTake` from the
   * entry's own kind.
   *
   * A PROP gets no take: it is one flat product shot, and `handle_orbit_sheet`
   * refuses the kind outright.
   */
  const enqueueRefsFor = async (e: RefEntry | BibleEntry, lane?: SheetLane) => {
    const entry = e as BibleEntry;
    const anchors = entry.kind === "character" ? await enqueueCharacterRefs(entry, 0)
      : entry.kind === "prop" ? (await enqueuePropRef(entry, 0), [])
        : await enqueueEnvironmentRef(entry, 0);
    await enqueueSheetTake(entry, anchors, lane);
  };

  const generateMissingRefs = async () => {
    if (!pendingRefs.length || refsQueuing) return;
    setRefsQueuing(true);
    // Held until the INSERTS land, not until the refetch that sees them — the
    // reload is fire-and-forget (`useLiveQuery`'s `run` returns nothing to
    // await). What closes the rest of the gap is the refetch itself: a
    // `jobs` insert is a realtime event this query is subscribed to, so
    // `sheetInFlight` turns true and the button is GONE rather than merely
    // disabled, well inside a second. `finally`, so a failed insert can never
    // leave it stuck.
    try {
      const lane = await resolveSheetLane();
      await Promise.all(pendingRefs.map((e) => enqueueRefsFor(e, lane)));
      reloadWorld();
    } catch (e) { setChatErr((e as Error).message); }
    finally { setRefsQueuing(false); }
  };

  /* ── redraw the whole set ────────────────────────────────────────────────
   *
   * `regenRefs` is this one entry at a time, and on a real bible that is
   * nineteen presses — which is exactly the case that matters, because the
   * reason to redraw is almost never one card: the style changed, the image
   * model changed, or (measured, and the reason this exists) a plan's whole
   * sheet pass died on a missing node pack and what survived was drawn by the
   * catch-up bar with no turnarounds and one plate per location.
   *
   * REGENERATING ONE KIND AND NOT THE OTHERS LEAVES THE BIBLE INTERNALLY
   * INCONSISTENT, and the reference encoder resolves that in favour of
   * whatever holds image1 — an anime cast over photoreal plates came back as
   * generic environments with perfect faces. So this is deliberately all of
   * them, in one action, rather than a per-kind filter.
   */
  const redrawableRefs = (world?.bible ?? []).filter(
    (b) => (b.kind === "character" || b.kind === "environment" || b.kind === "prop")
      && !sheetInFlight(b.id));

  const redrawAllRefs = async () => {
    if (!world || !redrawableRefs.length || refsQueuing) return;
    setRedrawAsk(false);
    setRefsQueuing(true);
    try {
      const lane = await resolveSheetLane();
      // UNLINK, don't delete — `detachRef` only touches `bible_assets`, so the
      // old pictures stay in the library like any other asset and the recycle
      // bin stays the deliberate place to discard them. This is a "these
      // aren't the refs anymore" action, not a "destroy these images" one.
      //
      // It also has to happen BEFORE the queue rather than being left to the
      // take's own archive pass: `image_gen` writes its plate at slot 0
      // without retiring what is already there, so an un-cleared role ends up
      // with two rows at slot 0 and `order=slot&limit=1` picks between them
      // arbitrarily — which is the anchor the take then conditions on.
      const links = (world.links ?? []).filter(
        (l) => redrawableRefs.some((e) => e.id === l.entry_id));
      await Promise.all(links.map((l) => detachRef(l.entry_id, l.asset_id)));
      await Promise.all(redrawableRefs.map((e) => enqueueRefsFor(e, lane)));
      setNotice(`Redrawing ${redrawableRefs.length} reference sheet`
                + `${redrawableRefs.length === 1 ? "" : "s"} — the cards fill in as they land.`);
      reloadWorld();
    } catch (e) { setChatErr((e as Error).message); }
    finally { setRefsQueuing(false); }
  };

  /* ── voices ──────────────────────────────────────────────────────────────
   *
   * The sheets bar's twin, and it exists for the same reason one step later:
   * a character's timbre clip used to be synthesized by `plan_storyboard` the
   * moment the plan landed, in whatever engine `resolve_provider` settled on,
   * and the only way to get a different one was to re-plan the episode. The
   * clip is what every block hears that character as, so it is exactly the
   * kind of decision this step exists to put in front of you.
   */

  /** Everyone the storyboard gives a line to, in the order they first speak.
   *  Scene order, not `beats.values()` order — a Map iterates insertion order
   *  and the loader fills it per scene, so it happens to agree today and
   *  would stop agreeing the first time a scene is inserted. */
  const voiceRoles = useMemo(() => (world
    ? speakingRoles(world.bible,
                    world.scenes.flatMap((sc) => world.beats.get(sc.id) ?? []))
    : []), [world]);

  const voiceInFlight = (entryId: string) => !!world?.voiceJobs.some(
    (j) => (j.payload as { bible_entry_id?: string } | null)?.bible_entry_id === entryId);

  /** Speaks, has no clip, and has nothing queued — what the button records.
   *  A QUEUED CLIP DOES NOT SET `voice_ref_asset_id` UNTIL IT LANDS, so a
   *  character stays "no voice" for the whole synthesis; counting the ones in
   *  flight separately is what stops a second press recording everybody
   *  twice, the same trap `pendingRefs` documents one bar up. */
  const pendingVoices = voiceRoles.filter((r) => !r.have && !voiceInFlight(r.entry.id));

  /** Plan straight from the brief. The strip above the composer opens only
   *  when something has to be settled first. */
  const planFromBrief = () => {
    if (audio && score && !musicSourceChoice) {
      setBriefError("Choose the uploaded track or the generated score, then plan.");
      setBriefReview(true);
      return;
    }
    if (brief.shape?.length_s && (brief.shape.length_s < DUR_MIN_S || brief.shape.length_s > DUR_MAX_S)) {
      setBriefError(`Set a length between ${DUR_MIN_S} and ${DUR_MAX_S} seconds.`);
      setBriefReview(true);
      return;
    }
    setBriefError(null); setBriefReview(false);
    void launchPlan().catch((e) => {
      setBriefError(`Planning could not start: ${(e as Error).message}`);
      setBriefReview(true);
    });
  };

  const drawingVoices = voiceRoles.filter((r) => !r.have && voiceInFlight(r.entry.id)).length;
  const doneVoices = voiceRoles.filter((r) => r.have).length;
  const [voicesQueuing, setVoicesQueuing] = useState(false);
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const [voiceQueuingId, setVoiceQueuingId] = useState<string | null>(null);
  const voiceAudioRef = useRef<HTMLAudioElement | null>(null);

  const toggleVoicePreview = (entryId: string, url: string) => {
    if (playingVoiceId === entryId) {
      voiceAudioRef.current?.pause();
      voiceAudioRef.current = null;
      setPlayingVoiceId(null);
      return;
    }
    voiceAudioRef.current?.pause();
    const audio = new Audio(url);
    audio.onended = () => {
      setPlayingVoiceId(null);
      voiceAudioRef.current = null;
    };
    audio.onerror = () => {
      setPlayingVoiceId(null);
      voiceAudioRef.current = null;
    };
    voiceAudioRef.current = audio;
    void audio.play().catch(() => {
      setPlayingVoiceId(null);
      voiceAudioRef.current = null;
    });
    setPlayingVoiceId(entryId);
  };

  useEffect(() => () => {
    voiceAudioRef.current?.pause();
  }, []);

  /** Record one character's timbre clip.
   *
   *  `assignVoices` is seeded from the presets ALREADY in use in this episode
   *  rather than from an empty set — two characters on one preset is the
   *  collision `llm.py`'s own `taken` exists for, and nothing on screen would
   *  show it. It only bites the OpenAI chain (Breeze designs from the prose
   *  and ElevenLabs casts from the entry), which is exactly the chain a
   *  machine with no speech engine and no ElevenLabs key falls back to.
   */
  const enqueueVoiceRef = async (role: SpeakingRole, voice: string | null,
                                 lane: string) =>
    enqueueJob({
      kind: "tts", lane: lane as JobLane, priority: 20, project_id: project.id,
      payload: voiceRefPayload(role, { ...voiceRefEngine(dialogueProvider), voice }),
    });

  const generateMissingVoices = async () => {
    if (!pendingVoices.length || voicesQueuing) return;
    setVoicesQueuing(true);
    try {
      // THE SAME ROUTING THE PLAN USES, asked once per press rather than
      // hardcoded: with a speech key or a Breeze of your own these record HERE,
      // and `cpu` is the studio's queue. Hardcoding it would leave a desktop
      // with a key waiting on a pod nobody started — the failure this whole
      // step is a reaction to, one kind over.
      const lanes = await planLanesHere(
        imageModel, project.id, modelKeyOf(videoModel),
        { render: videoPlane, speech: voicePlane === "cloud" ? "cloud" : "local" })
        .catch(() => ({} as Record<string, string>));
      const lane = lanes.tts ?? "cpu";
      const presetOf = (r: SpeakingRole): string => {
        const a = world?.assets.get(r.entry.voice_ref_asset_id ?? "");
        const meta = (a?.meta ?? {}) as Record<string, unknown>;
        return typeof meta.voice === "string" ? meta.voice : "";
      };
      const used = new Set(voiceRoles.filter((r) => r.have)
        .map(presetOf).filter(Boolean));
      const picks = assignVoices(pendingVoices, used);
      await Promise.all(pendingVoices.map(
        (r) => enqueueVoiceRef(r, picks.get(r.entry.id) ?? null, lane)));
      reloadWorld();
    } catch (e) { setChatErr((e as Error).message); }
    finally { setVoicesQueuing(false); }
  };

  /** Regenerate or record the timbre reference clip for a single character. */
  const regenVoiceRef = async (entry: BibleEntry) => {
    if (voiceInFlight(entry.id) || voiceQueuingId === entry.id) return;
    if (playingVoiceId === entry.id) {
      voiceAudioRef.current?.pause();
      voiceAudioRef.current = null;
      setPlayingVoiceId(null);
    }
    setVoiceQueuingId(entry.id);
    try {
      const doc = (entry.doc ?? {}) as Record<string, unknown>;
      const prov = (typeof doc.voice_provider === "string" ? doc.voice_provider.toLowerCase() : null)
        || voiceRefEngine(dialogueProvider).provider
        || (providerForEntry(doc) as string)
        || "breeze";

      const lanes = await planLanesHere(
        imageModel, project.id, modelKeyOf(videoModel),
        { render: videoPlane, speech: voicePlane === "cloud" ? "cloud" : "local" })
        .catch(() => ({} as Record<string, string>));
      const lane = (lanes.tts ?? "cpu") as JobLane;

      // RE-RECORDING A LOCAL ENGINE'S VOICE MUST CLEAR ITS DESIGNED CLIP, and
      // it has to name the engine being re-recorded rather than Breeze: the
      // clip lives at `doc.<engine>_voice` and `design_voice` is cached
      // forever by (engine, name, description), so a stale one left in place
      // is re-used and the re-record silently returns the same voice.
      if ((LOCAL_ENGINES as readonly string[]).includes(prov) && doc[`${prov}_voice`]) {
        await supabase.from("bible_entries").update({
          doc: { ...doc, [`${prov}_voice`]: null }
        }).eq("id", entry.id);
      }

      const role = voiceRoles.find((r) => r.entry.id === entry.id) ?? {
        entry,
        line: "",
        descriptor: String(doc.voice ?? ""),
        have: Boolean(entry.voice_ref_asset_id),
      };

      let activeVoice: string | null = null;
      if (prov === "elevenlabs") {
        activeVoice = (typeof doc.el_voice_id === "string" && doc.el_voice_id) || EL_VOICES[0].id;
      } else if (prov === "openai") {
        const presetOf = (r: SpeakingRole): string => {
          const a = world?.assets.get(r.entry.voice_ref_asset_id ?? "");
          const meta = (a?.meta ?? {}) as Record<string, unknown>;
          return typeof meta.voice === "string" ? meta.voice : "";
        };
        const used = new Set(voiceRoles.filter((r) => r.have && r.entry.id !== entry.id)
          .map(presetOf).filter(Boolean));
        activeVoice = (typeof doc.openai_voice === "string" && doc.openai_voice)
          || pickTtsVoice(String(doc.voice ?? ""), used);
      }

      await enqueueJob({
        kind: "tts", lane, priority: 20, project_id: project.id,
        payload: voiceRefPayload(role, { provider: prov, voice: activeVoice }),
      });
      reloadWorld();
    } catch (e) {
      setChatErr((e as Error).message);
    } finally {
      setVoiceQueuingId(null);
    }
  };

  // THE ROUTE AND THE STEP, on the guide. The step the wizard is on decides
  // the URL (a plan landing moves it to Cast, "Continue" moves it on, a draft
  // restores to where it was), except when the URL itself changes — the back
  // button, or a step tab — and the step it names can be opened, which then
  // moves the wizard. Nothing is written until the draft has been looked for,
  // or the URL would be rewritten to step 1 before the draft restores.
  const prevRoute = useRef<GuideStep | null | undefined>(undefined);
  useEffect(() => {
    if (!page || (!routeReady && !fixtureMode)) return;
    const changed = prevRoute.current !== undefined && prevRoute.current !== (routeStep ?? null);
    prevRoute.current = routeStep ?? null;
    const cur = stepAt(step);
    if (changed && routeStep && routeStep !== cur && stepNumber(routeStep) <= maxStep) {
      const n = stepNumber(routeStep);
      // Render, once the episode is queued, IS the render: the blocks, their
      // progress and their controls (it used to drop to the settings review).
      if (n === 4 && rendering) setFinalPhase("progress");
      setEditingMsgId(null); preEditDraftRef.current = null;
      setStep(n);
      return;
    }
    if (routeStep !== cur) onRouteStep?.(cur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, routeStep, step, maxStep, sessions, routeReady]);

  /**
   * A LOCAL PROJECT USED TO BE REFUSED AT THE DOOR, and it no longer is.
   *
   * The refusal was correct when it was written: one-shot is a `jobs` row, a
   * local project's rows are a file the pod cannot see, and the failure would
   * otherwise have landed on `void launchPlan()` as an unhandled rejection
   * three screens in — the interview typed, the brief written, and then a
   * button that does nothing.
   *
   * What changed is that the STUDIO'S OWN PYTHON runs here now: the planner
   * over a loopback PostgREST proxy, the sheets through the local renderer,
   * the blocks through a desktop model map. So the gate asks the machine
   * instead of the plane — and when the machine cannot, it says WHICH half is
   * missing rather than "move it to the cloud".
   */
  if (localProject && canPlanHere === false) {
    return (
      <div className={page ? "qs-wiz-pagewrap qs-wiz-refuse qs-wiz-refusepage" : "ws-scrim qs-wiz-scrim qs-wiz-refuse"}
           onClick={page ? undefined : (e) => e.target === e.currentTarget && ws.closeModal()}>
        <div className="qs-wiz-refusecard"
             {...(page ? {} : { role: "dialog", "aria-modal": true })}
             aria-labelledby="qs-wiz-refuse-title">
          <h2 id="qs-wiz-refuse-title" className="qs-wiz-dtitle">
            This project is on this computer
          </h2>
          <p>
            One-shot can plan an episode here — the writer, the cinematographer, the character
            sheets — but local planning runs as Python, and this build has not installed one yet.
            Where a project is stored is separate from where its generations run.
          </p>
          <p>
            Planning needs the interpreter and nothing else — no ComfyUI, no PyTorch. The
            engine window has it as <b>Utilities only</b>, which adds ffmpeg for cutting and
            audio while it is there. Take that if you render in your own ComfyUI, or the full
            install if you want ours too.
          </p>
          <div className="qs-wiz-refuseacts">
            <button className="ws-ghost" onClick={page ? () => onExit?.() : ws.closeModal}>
              {page ? "Back to the storyboard" : "Close"}
            </button>
            {/* One click to the thing that fixes it. A dialog that names a
                window without opening it is a dialog that has to be read
                twice. */}
            <button className="ws-primary"
                    onClick={() => ws.openModal({ kind: "engine", tab: "engine" })}>
              Open the engine window
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---- the frame -----------------------------------------------------------
  // CHAT MODE'S GUIDED PATH. The wizard used to be a floating 1180px card with
  // a stepper across its head and the director squeezed into a 372px rail on
  // two of its four steps. It is laid out as the Chat board now: the director
  // on the left under the step bar, the step's own work on the right — so the
  // conversation is the same place on every step, and the thing being decided
  // is never a side panel to it.
  const goStep = (n: number) => {
    // Back to Render after the episode is queued shows the render itself;
    // the queue button stays off (launchJobId / queuedAt) so it cannot go twice.
    if (n === 4 && rendering) setFinalPhase("progress");
    setEditingMsgId(null); preEditDraftRef.current = null;
    setStep(n);
  };
  const stepBar = (cls?: string) => (
    <WizStepBar step={step} setStep={goStep} maxStep={maxStep} finished={finished}
                canFinish={rendering}
                onFinish={() => { setStep(4); setFinalPhase("progress"); }}
                className={cls} />
  );
  const onStep1 = step === 1;
  const chatValue = onStep1 ? draft : sideDraft;
  const setChatValue = onStep1 ? setDraft : setSideDraft;
  const chatOpen = onStep1 || wizardReady;
  const canSend = onStep1
    ? (!!draft.trim() || !!attachments.length) && !live
    : !!sideDraft.trim() && !live && chatOpen;
  const send = () => {
    if (!canSend) return;
    if (onStep1) void sendTurn();
    else if (step === 2) void askAboutCast();
    else void askAboutStoryboard();
  };
  const chatPlaceholder = live ? "The director is thinking…"
    : onStep1 ? (scriptDoor && !hasSaid ? "Paste the script here" : "Describe the episode")
    : !chatOpen ? "You can talk again once the plan lands"
    : step === 2 ? "Ask for a change to the cast or the world"
    : step === 3 ? "Ask for a change, or name a scene"
    : "Ask about the render";
  /** The script door, until the script has been sent: a script is prose with
   *  line breaks, so Enter is a new line there and Cmd/Ctrl+Enter sends. */
  const scriptMode = onStep1 && scriptDoor && !hasSaid;
  const chatHint = scriptMode
    ? "Paste the whole script; Cmd+Enter (Ctrl+Enter) sends it. The director drafts the cast and storyboard from it."
    : onStep1
    ? "Shift+Enter for a new line. Drop pictures or documents here to attach them."
    : step === 2 ? "The director knows the brief and can add cast, places, outfits and sheets."
    : "The director reads the scenes and can change them.";
  const emptyHint = step === 2
    ? 'Ask for what is missing: "give Leon a costume change for the docks", "add the reactor corridor", "who else should be in this?"'
    : step === 3
      ? 'Change it by asking: "scene 3 is too long, cut it to 20 seconds", "give the mentor the last line", "make scene 1 a slow push-in".'
      : 'Ask about the render: "which model keeps faces steadiest?", "how long will this take on this computer?"';
  const KEEP_RECENT = 6;
  const allMsgs = messages ?? [];
  const collapsed = !onStep1 && !showAll && allMsgs.length > KEEP_RECENT;
  const shownMsgs = collapsed ? allMsgs.slice(-KEEP_RECENT) : allMsgs;
  const stepName = finished ? "Finish" : STEP_NAMES[step - 1];
  const castCount = world?.bible.filter((b) => b.kind === "character").length ?? 0;
  const placeCount = world?.bible.filter((b) => b.kind === "environment").length ?? 0;
  const propCount = world?.bible.filter((b) => b.kind === "prop").length ?? 0;
  const shotCount = world ? [...world.beats.values()].reduce((n, bs) => n + bs.filter((b) => !b.meta?.breath).length, 0) : 0;
  // The saved-drafts menu: in the modal's header, and on the guide's tab row.
  const draftsMenu = (
    <Dropdown width={340} align="right" maxHeight={420}
      trigger={({ toggle, open }) => (
        <button className={"qs-wiz-chip" + (open ? " on" : "")} onClick={toggle}
                aria-label={sessions?.length ? `Saved drafts (${sessions.length})` : "Saved drafts"}
                title="Drafts save themselves. Pick one up where you left it, or start a new brief.">
          <Clock size={15} aria-hidden />
          <span className="qs-wiz-chiplabel">Drafts</span>
          {!!sessions?.length && <span className="qs-wiz-count num">{sessions.length}</span>}
        </button>
      )}>
      {(close) => (
        <>
          <button className="ws-menu-row" onClick={() => { close(); startFresh(); }}>
            <Plus size={14} style={{ flex: "none" }} />
            <span style={{ flex: 1 }}>New brief</span>
          </button>
          {/* "no drafts" and "couldn't load your drafts" look identical
              from here, and one of them means don't start over. */}
          {sessionsErr ? (
            <div className="qs-wiz-menunote bad">
              Couldn't load your drafts ({sessionsErr.message}). They are safe; this is
              just the list.
            </div>
          ) : !sessions ? (
            <div className="qs-wiz-menunote">
              <Loader2 size={13} className="ns-spin" />Loading…
            </div>
          ) : !sessions.length ? (
            <div className="qs-wiz-menunote">
              Drafts save themselves from your first message. Close the wizard whenever;
              they will be here.
            </div>
          ) : null}
          {(sessions ?? []).map((t) => {
            const st = sessionStatus(t);
            const on = t.id === threadId;
            return (
              <div key={t.id} className={"ws-menu-row qs-wiz-draftrow" + (on ? " on" : "")}>
                <button onClick={() => { close(); hydrate(t); }} className="qs-wiz-draftpick">
                  <span className="qs-wiz-drafttitle">{sessionTitle(t)}</span>
                  <span className="qs-wiz-draftmeta num">
                    <span style={{ color: st.tone }}>{st.label}</span>
                    <span>{ago(t.updated_at)}</span>
                    {t.turns > 0 && <span>{t.turns} turns</span>}
                  </span>
                </button>
                <button className="qs-wiz-draftdel"
                        title="Delete this draft — including any cast and locations it invented"
                        aria-label={`Delete the draft “${sessionTitle(t)}”`}
                        onClick={async () => {
                          clearWizardDraft(project.id, t.id);
                          clearWizardSideDraft(project.id, t.id);
                          // The bible entries this session invented go with
                          // it. Scoped to its stamp, so a returning
                          // character it merely cast is untouched, and an
                          // already-queued episode's canon is unstamped and
                          // therefore safe.
                          await discardDraftSession(project.id, t.id).catch(() => {});
                          await deleteThread(t.id).catch(() => {});
                          if (t.id === threadId) startFresh();
                          reloadSessions();
                          reloadWorld();
                        }}>
                  <Trash2 size={14} />
                </button>
              </div>
            );
          })}
        </>
      )}
    </Dropdown>
  );

  // THE GUIDE'S HEAD: the episode's steps as tabs, then Watch and Library,
  // which leave the guide for Chat mode's own pages. A step you cannot open yet
  // (nothing planned) is shown and disabled, never hidden, so the path ahead
  // is visible from the first message.
  const guideHead = page ? (
    <header className="qs-guide-head">
      <nav className="qs-guide-tabs" aria-label="Episode steps">
        {GUIDE_STEPS.map((g, i) => {
          const n = i + 1;
          const on = step === n;
          const done = n < step || (n === 4 && finished);
          return (
            <button key={g} type="button" className={on ? "on" : done ? "done" : ""}
                    aria-current={on ? "step" : undefined}
                    disabled={n > maxStep && !on}
                    title={n > maxStep ? "Opens once the storyboard is planned" : undefined}
                    onClick={() => goStep(n)}>
              <span className="qs-guide-n num" aria-hidden>{done ? <Check size={12} strokeWidth={2.4} /> : n}</span>
              {STEP_LABEL[g]}
            </button>
          );
        })}
        <span className="qs-guide-sep" aria-hidden />
        <button type="button" disabled={!ep}
                onClick={() => { flushWizardState(); nav(guideTabHref(project.id, ep?.id, "watch")); }}>
          Watch the cut
        </button>
        <button type="button"
                onClick={() => { flushWizardState(); nav(guideTabHref(project.id, ep?.id, "library")); }}>
          Library
        </button>
      </nav>
      <span className="qs-wiz-grow" />
      {draftsMenu}
    </header>
  ) : null;

  // THE GUIDE STRIP: whose move it is on this step, in one line, above the
  // step's own head (which keeps the step's buttons). Off the same facts the
  // steps already decide on, so the strip cannot disagree with the step.
  const guideStrip = page ? (() => {
    const st = guideStatus({
      step: stepAt(step),
      // `wizardReady`, not the job alone: it is what opens steps 2-4, so the
      // strip says "planned" exactly when the steps behave as planned.
      plan: planStopped ? "stopped" : wizardReady ? "done" : plan ? "running" : "none",
      replanning: replanRunning,
      briefReady: readiness.ready,
      queued: !!launchJobId || !!queuedAt,
    });
    return (
      <div className={"qs-guide-strip " + st.tone} role="status">
        <span className="qs-guide-dot" aria-hidden />
        <span className="qs-guide-label">{st.label}</span>
        <span className="qs-guide-hint">{st.hint}</span>
      </div>
    );
  })() : null;

  const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
  const dims = RES_DIMS[res];

  return (
    <div className={page ? "qs-wiz-pagewrap" : "ws-scrim qs-wiz-scrim"}
         onClick={page ? undefined
           : (e) => e.target === e.currentTarget && !planRunning && closeWizard()}>
      <div className={"qs-wiz" + (page ? " qs-wiz-page" : "")} ref={frameRef}
           {...(page
             ? { "aria-label": "Episode guide" }
             : { role: "dialog", "aria-modal": true, "aria-label": "One-shot episode wizard", tabIndex: -1 })}
           data-pane={phonePane}>
        {/* The same blurred cover the shell draws behind Chat mode, so the
            guided path reads as part of it rather than a separate tool. On the
            guide the shell already draws it. */}
        {!page && <Ambient projectId={project.id} coverId={project.cover_asset_id ?? null} />}
        {page ? guideHead : (
        <header className="qs-wiz-head">
          <div className="qs-wiz-crumbs">
            <span className="qs-wiz-mark"><Sparkles size={16} aria-hidden />One-shot</span>
            <span className="qs-wiz-slash" aria-hidden>/</span>
            <span className="qs-wiz-proj" title={project.title}>{project.title}</span>
            {ep && (
              <>
                <span className="qs-wiz-slash" aria-hidden>/</span>
                <span className="qs-wiz-ep">{ep.title || ep.code || "Episode"}</span>
              </>
            )}
          </div>
          {draftsMenu}
          <button className="qs-wiz-close" onClick={closeWizard}
                  aria-label="Close the wizard"
                  title={planRunning
                    ? "Close (Esc). Storyboard planning keeps running — reopen One-shot anytime."
                    : "Close (Esc). The draft is saved."}>
            <X size={16} aria-hidden />
          </button>
        </header>
        )}

        {/* Phone: one column at a time, the step strip on top and a switch
            between the conversation and the step's own work at the bottom.
            The guide's tab row already is that strip. */}
        {!page && (
          <div className="qs-wiz-phonestep">
            {stepBar("phone")}
          </div>
        )}

        <div className="qs-wiz-body">
          {/* ─── the conversation ─── */}
          <section className="qs-wiz-left" aria-label="Conversation with the director"
            {...(onStep1 ? {
              onDragEnter: (e: React.DragEvent) => {
                e.preventDefault();
                dragCounter.current++;
                setDragOver(true);
              },
              onDragOver: (e: React.DragEvent) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
                if (!dragOver) setDragOver(true);
              },
              onDragLeave: (e: React.DragEvent) => {
                e.preventDefault();
                dragCounter.current--;
                if (dragCounter.current <= 0) {
                  dragCounter.current = 0;
                  setDragOver(false);
                }
              },
              onDrop: (e: React.DragEvent) => void onDrop(e),
            } : {})}>
            {!page && stepBar()}
            {dragOver && onStep1 && (
              <div className="qs-wiz-drop" aria-hidden>
                <span className="qs-wiz-dropic"><Upload size={22} /></span>
                <span className="qs-wiz-droptitle">Drop files or pictures to attach them to the brief</span>
                <span className="qs-wiz-dropsub">PDF, TXT, MD, DOCX, CSV, JSON and images</span>
              </div>
            )}
            <div ref={scrollRef} className="qs-wiz-msgs">
              {(onStep1 || showAll || !collapsed) && (
                <p className="qs-wiz-open">{openingLine({ ...project, medium })}</p>
              )}
              {collapsed && (
                <button type="button" className="qs-wiz-earlier" onClick={() => setShowAll(true)}>
                  Show the earlier conversation ({allMsgs.length - KEEP_RECENT} more)
                </button>
              )}
              {restoring && (
                <div className="qs-wiz-tool"><Loader2 size={13} className="ns-spin" />Looking for your last draft…</div>
              )}
              {shownMsgs.map((m) => (
                <Turn key={m.id} m={m}
                      onEdit={m.role === "user" && !live && chatOpen ? () => editFromRow(m) : undefined} />
              ))}
              {live && <LiveTurn live={live} />}
              {!onStep1 && !allMsgs.length && !live && (
                <p className="qs-wiz-emptyhint">{emptyHint}</p>
              )}
              {/* Steps 2-4 used to end their director rail with the step's
                  one action; it lives in the step pane's header now, so the
                  rail is only ever the conversation. */}
            </div>

            <div className="qs-wiz-compose">
              {notice && (
                <div className="qs-wiz-note warn">
                  <AlertTriangle size={14} aria-hidden />
                  <span className="qs-wiz-notetext" title={notice}>{notice}</span>
                  <button onClick={() => setNotice(null)} aria-label="Dismiss"><X size={13} /></button>
                </div>
              )}
              {chatErr && (
                <div className="qs-wiz-note bad">
                  <AlertTriangle size={14} aria-hidden />
                  <span className="qs-wiz-notetext" title={chatErr}>{chatErr}</span>
                  {onStep1 ? (
                    <button onClick={() => void sendTurn(undefined, true)} disabled={!!live}
                            className="qs-wiz-noteact">Retry</button>
                  ) : null}
                  <button onClick={() => setChatErr(null)} aria-label="Dismiss"><X size={13} /></button>
                </div>
              )}
              {editingMsgId && (
                <div className="qs-wiz-note" role="status">
                  <Pencil size={13} aria-hidden />
                  <span className="qs-wiz-notetext">Editing message — sending will rewind the chat to here.</span>
                  <button type="button" onClick={cancelEdit} className="qs-wiz-noteact">Cancel</button>
                </div>
              )}
              <div className="qs-wiz-glass">
                {onStep1 && (!!attachments.length || uploading != null) && (
                  <div className="ws-wizard-attach-shelf ns-scroll qs-wiz-shelf">
                    {attachments.map((a) => {
                      const isImg = isImageAttachment(a);
                      const url = a.b2_key ? mediaUrl(a.b2_key) : a.url || null;
                      const badge = docBadge(a.label, a.media);
                      if (isImg) {
                        return (
                          <div key={a.id} className="ws-wizard-attach-img" title={a.label ?? undefined}>
                            {url ? <img src={url} alt={a.label ?? ""} loading="lazy" />
                              : <div className="qs-wiz-noimg"><ImageIcon size={18} /></div>}
                            <button type="button" className="ws-wizard-attach-remove" title="Remove attachment"
                                    aria-label={`Remove ${a.label ?? "attachment"}`}
                                    onClick={() => setAttachments((cur) => cur.filter((x) => x.id !== a.id))}>
                              <X size={11} />
                            </button>
                          </div>
                        );
                      }
                      return (
                        <div key={a.id} className="ws-wizard-doc-chip" title={a.label ?? undefined}>
                          <span className="ws-wizard-doc-tag" style={{ color: badge.color, background: badge.bg }}>
                            {badge.label}
                          </span>
                          <div className="ws-wizard-doc-info">
                            <span className="ws-wizard-doc-name">{a.label ?? "Document"}</span>
                            {a.bytes ? <span className="ws-wizard-doc-size">{formatFileSize(a.bytes)}</span> : null}
                          </div>
                          <button type="button" className="ws-wizard-attach-remove" title="Remove attachment"
                                  aria-label={`Remove ${a.label ?? "attachment"}`}
                                  onClick={() => setAttachments((cur) => cur.filter((x) => x.id !== a.id))}>
                            <X size={11} />
                          </button>
                        </div>
                      );
                    })}
                    {uploading != null && (
                      <div className="qs-wiz-upl"><Loader2 size={13} className="ns-spin" />
                        <span className="num">{Math.round(uploading * 100)}%</span>
                      </div>
                    )}
                  </div>
                )}
                <div className="qs-wiz-crow">
                  {onStep1 && (
                    <button type="button" className="qs-wiz-add"
                            aria-label="Attach pictures or documents"
                            title="Attach pictures or documents (PDF, TXT, MD, DOCX, CSV, JSON)"
                            disabled={!!live || uploading != null}
                            onClick={() => fileInputRef.current?.click()}>
                      <Plus size={16} />
                    </button>
                  )}
                  <textarea
                    ref={onStep1 ? composerRef : sideInputRef}
                    aria-label="Message the director"
                    className="qs-wiz-ta"
                    value={chatValue}
                    disabled={!!live || !chatOpen}
                    rows={1}
                    placeholder={chatPlaceholder}
                    onChange={(e) => setChatValue(e.target.value)}
                    onPaste={(e) => {
                      if (!onStep1) return;
                      const files = Array.from(e.clipboardData?.files || []);
                      if (files.length) {
                        e.preventDefault();
                        void onUploadFiles(files);
                      }
                    }}
                    data-long={scriptMode ? "1" : undefined}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || e.shiftKey) return;
                      if (scriptMode && !(e.metaKey || e.ctrlKey)) return;
                      e.preventDefault();
                      send();
                    }}
                  />
                  <button type="button" className={"qs-wiz-mic" + (listening ? " on" : "")}
                          aria-label={listening ? "Stop dictating" : "Dictate"}
                          aria-pressed={listening}
                          title={listening ? "Stop dictating" : "Dictate into the message"}
                          disabled={!chatOpen || (!!live && !listening)}
                          onClick={toggleMic}>
                    {listening ? <MicOff size={16} /> : <Mic size={16} />}
                  </button>
                  {/* WHO RUNS THE CONVERSATION, beside the conversation. It
                      decides every answer on this side — and whether a turn
                      costs your own key or nothing — so it sits in the composer, where the Chat
                      board keeps its model pill. */}
                  <Dropdown width={360} align="right"
                    trigger={({ toggle, open }) => (
                      <button type="button" className={"qs-wiz-pill" + (open ? " on" : "")}
                              onClick={toggle}
                              aria-label={`Director model: ${backendLabel(backend)}`}
                              title="Which model the director runs on">
                        <span className="qs-wiz-pilltext">
                          {ranOn && ranOn !== backend ? `${backendLabel(ranOn)} (fell back)`
                            : backendLabel(backend)}
                        </span>
                        <ChevronDown size={14} aria-hidden />
                      </button>
                    )}>
                    {/* THE DOCK'S OWN MENU, not a second copy of it. This list
                        was flat — every backend in one column — and because it
                        was its own code it never grew the tiers and never grew
                        the blocked states. */}
                    {(close) => (
                      <BackendMenu value={backend} onPick={setBackend} close={close} />
                    )}
                  </Dropdown>
                  <button type="button" className="qs-wiz-send"
                          disabled={!canSend}
                          onClick={send}
                          aria-label="Send message" title="Send (Enter)">
                    {live ? <Loader2 size={16} className="ns-spin" /> : <ArrowUp size={17} />}
                  </button>
                </div>
              </div>
              <div className="qs-wiz-chint">{chatHint}</div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,.pdf,.txt,.md,.markdown,.doc,.docx,.json,.csv,.rtf,.yaml,.yml,text/*,application/pdf"
                hidden
                onChange={(e) => void onUploadFiles(e.target.files)}
              />
            </div>
          </section>

          {/* ─── the step's own work ─── */}
          <section className="qs-wiz-right" aria-label={stepName}>
          {guideStrip}

          {/* ─── step 1: brief ─── */}
          {step === 1 && (
            <>
              <div className="qs-wiz-rhead">
                <h2 className="qs-wiz-rtitle">Picked up so far</h2>
                <span className="qs-wiz-ready" aria-hidden>
                  {readiness.checks.map((c: { key: string; ok: boolean }) => (
                    <i key={c.key} title={c.key} className={c.ok ? "ok" : undefined} />
                  ))}
                </span>
                <span className="qs-wiz-rsub">
                  {readiness.ready ? "Enough to plan"
                    : briefIsEmpty(brief) ? "Nothing yet"
                    : `Still need ${readiness.missing.join(", ")}`}
                </span>
                <span className="qs-wiz-grow" />
                {/* The one primary on this step. Readiness is said in words
                    (the line beside the title) and a check, not by repainting
                    the button green. */}
                <button className="ws-primary qs-wiz-go"
                        title={planJobId ? "This brief is already planned. Go on to Cast and world."
                          : readiness.ready ? "Plan the storyboard from this brief"
                          : `Still thin on: ${readiness.missing.join(", ")}. The planner will fill these gaps.`}
                        disabled={!!planJobId || (!hasSaid && !project.logline && !attachments.length)}
                        onClick={planFromBrief}>
                  {readiness.ready && <Check size={15} aria-hidden />}
                  {/* "Plan storyboard", not "Plan the episode": the director's
                      opening line and its interview prompt both name the button
                      by this label (director/brief.js), so the two move together. */}
                  Plan storyboard
                </button>
              </div>
              <div className="qs-wiz-rbody">
                {/* NO REVIEW STEP. The button above plans directly and says what
                    it costs. This strip appears only when something has to be
                    settled first: which of two music sources the plan uses, or
                    why planning could not start. */}
                {briefReview && (
                  <section className="wz-brief-review qs-wiz-callout" aria-labelledby="wz-brief-title"
                           tabIndex={-1} ref={briefReviewRef}>
                    <h3 id="wz-brief-title">Before planning</h3>
                    {audio && score && <fieldset className="wz-scope">
                      <legend>Music source for this plan</legend>
                      <p>You have both an uploaded track and a generated score draft. Choose one for this plan; both drafts stay here if you edit the brief.</p>
                      <label><input type="radio" name="wizard-music-source" checked={musicSourceChoice === "uploaded"}
                        onChange={() => setMusicSourceChoice("uploaded")} /> Use uploaded track</label>
                      <label><input type="radio" name="wizard-music-source" checked={musicSourceChoice === "generated"}
                        onChange={() => setMusicSourceChoice("generated")} /> Generate score</label>
                    </fieldset>}
                    {briefError && <p className="wz-review-error" role="alert">{briefError}</p>}
                    <div className="wz-review-actions">
                      <button type="button" className="ws-ghost" onClick={() => { setBriefReview(false); setBriefError(null); }}>
                        Close
                      </button>
                    </div>
                  </section>
                )}
                <div className="qs-wiz-briefwrap">
                  <div className="qs-wiz-briefmain">
                    <BriefBody brief={brief} pictures={briefPictures}
                               onDrop={(k, n) => void dropFromBrief(k, n)} />
                    {!readiness.ready && !briefIsEmpty(brief) && (
                      <p className="qs-wiz-quiet">
                        You can plan any time; the more you settle, the less the planner invents.
                      </p>
                    )}
                  </div>
                  <aside className="qs-wiz-set" aria-label="How it is planned">
                    <h3 className="qs-wiz-h3">How it is planned</h3>
                    <div className="qs-wiz-grp">
                      <span className="qs-wiz-flabel">Making a</span>
                      {/* The medium decides how the director thinks — a music video
                          asks about the track and cuts to sections, a series honours
                          the show bible — so it is a choice here, not a label. The
                          project row is only the default. */}
                      <div className="ws-seg">
                        {(MEDIA as { id: string; label: string }[]).map((m) => (
                          <button key={m.id} className={medium === m.id ? "on" : ""}
                                  disabled={!!planJobId}
                                  title={planJobId ? "The storyboard is already planned for this one"
                                                   : `Direct this as a ${m.label.toLowerCase()}`}
                                  onClick={() => {
                                    setMedium(m.id);
                                    // Only nudge the length when it is still a default:
                                    // a chosen 90s must survive switching medium.
                                    setLengthS((s) => (s === 64 || s === 120
                                      ? (m.id === "music_video" ? 120 : 64) : s));
                                  }}>
                            {m.label}
                          </button>
                        ))}
                      </div>
                      {medium !== project.medium && (
                        <span className="qs-wiz-warn">
                          This project is a {project.medium.replace("_", " ")}. Just this one is
                          a {MEDIA.find((m: { id: string }) => m.id === medium)?.label.toLowerCase()}.
                        </span>
                      )}
                      {!!(projStyle || project.genre?.length) && (
                        <div className="qs-wiz-tags">
                          {[projStyle, ...(project.genre ?? [])].filter(Boolean).map((g) => (
                            <span key={g}>{g}</span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="qs-wiz-grp">
                      <div className="qs-wiz-grphead">
                        <span className="qs-wiz-flabel">Length</span>
                      </div>
                      <div className="qs-wiz-range">
                        <input type="range" min={DUR_MIN_S} max={DUR_MAX_S} step={DUR_STEP_S} value={lengthS}
                               aria-label="Target length"
                               title={`Target length, ${lengthS} seconds`}
                               onChange={(e) => setLengthS(+e.target.value)} />
                        <span className="mono num">{durLabel(Math.min(lengthS, DUR_MAX_S))}</span>
                      </div>
                    </div>
                    {/* Named where it is spent. Every face, location, prop and
                        still of this episode is drawn by this one model and each
                        is then the anchor for everything after it, so a model
                        chosen once in project settings and never shown again is
                        the most consequential invisible default in the wizard. */}
                    <div className="qs-wiz-grp">
                      <span className="qs-wiz-flabel">Sheets and panels drawn with</span>
                      <ImageModelPicker compact width={330}
                                        models={sheetModels}
                                        value={imageModel}
                                        onPick={(id) => setImageModel(id)}
                                        quality={imageQuality ?? (imageQTiers.length ? "medium" : null)}
                                        onQuality={setSheetQuality} />
                    </div>
                    <div className={"qs-wiz-grp" + (opener?.start === "song" ? " qs-wiz-door" : "")} ref={songRef}>
                      <span className="qs-wiz-flabel">{isMV ? "The song" : "Music"}</span>
                      {/* The soundtrack. Bring one, or have the studio write one —
                          and the second is not MV-only: a film or a series episode
                          gets a score bed the same way, which is why this sits
                          outside the isMV gate that the upload keeps. */}
                      {score ? (
                        <ScoreCard score={score} setScore={setScore} isMV={isMV}
                                   models={catalogRows ?? []} projectId={project.id} backend={backend}
                                   lengthS={brief.shape?.length_s ?? lengthS} hostedOk={false}
                                   seed={[brief.logline, brief.premise, brief.tone].filter(Boolean).join(" ")} />
                      ) : isMV && audio ? null : (
                        <button className="qs-wiz-dashed"
                                title="Generate an original track while the episode plans"
                                onClick={() => setScore({
                                  prompt: "", lyrics: "", instrumental: !isMV,
                                  model: isMV ? "minimax-music3" : "acestep-1.5", bpm: 100,
                                })}>
                          <Music size={14} /> {isMV ? "Or have one written" : "Add an original score"}
                        </button>
                      )}
                      {isMV && !score && (
                        audio ? (
                          <div className="qs-wiz-filechip">
                            <Music size={14} aria-hidden />
                            <span className="qs-wiz-filename">{audio.name}</span>
                            <button aria-label="Remove the track" onClick={() => setAudio(null)}><X size={13} /></button>
                          </div>
                        ) : (
                          <label className="qs-wiz-dashed" tabIndex={0}
                                 onKeyDown={(ev) => {
                                   if (ev.key === "Enter" || ev.key === " ") {
                                     ev.preventDefault();
                                     (ev.currentTarget.querySelector("input") as HTMLInputElement | null)?.click();
                                   }
                                 }}>
                            <Upload size={14} />
                            {uploadPct != null ? `Uploading ${Math.round(uploadPct * 100)}%…` : "Bring the song"}
                            <input type="file" accept="audio/*" hidden onChange={async (e) => {
                              const f = e.target.files?.[0];
                              if (!f) return;
                              setUploadPct(0);
                              try {
                                const key = `audio/${project.id}/${Date.now()}_${f.name.replace(/[^\w.-]+/g, "_")}`;
                                await uploadMedia(f, key, setUploadPct);
                                const a = await registerAsset({
                                  b2_key: key, kind: "audio", project_id: project.id,
                                  content_type: f.type || "audio/mpeg", bytes: f.size, tags: ["master-track"],
                                  ...(await probedUploadMeta(f)),   // don't wait on the pod
                                });
                                await enqueueJob({ kind: "asset_ingest", lane: "cpu", priority: 60, payload: { asset_id: a.id } });
                                setAudio({ id: a.id, name: f.name });
                              } finally { setUploadPct(null); }
                            }} />
                          </label>
                        )
                      )}
                    </div>
                    {/* ADVANCED: what the plan draws on its own, and which
                        specialists sit in. Every default here is the
                        conservative one (nothing is drawn until asked), so the
                        basics above are all a first brief needs — COSTU-50. */}
                    <details className="qs-wiz-adv">
                      <summary>
                        <ChevronRight size={14} className="qs-wiz-advchev" aria-hidden />
                        <span>Advanced</span>
                        <span className="qs-wiz-advsum">
                          {experts.length} expert{experts.length === 1 ? "" : "s"}
                        </span>
                      </summary>
                      <div className="qs-wiz-advbody">
                        {/* Above the experts, because it is about what the plan SPENDS
                            rather than how it writes — and because it is the one control
                            on this screen that cannot be reached again once the plan has
                            run. */}
                        <PlanAutoCard on={auto} tier={tier} disabled={!!planJobId}
                                      onToggle={(k) => setAuto((cur) => toggleAuto(cur, k))} />
                        <div className="qs-wiz-grp">
                          <span className="qs-wiz-flabel">Experts on this brief</span>
                          <div className="qs-wiz-checks">
                            {(EXPERTS as { id: string; label: string; tone: string }[]).map((e) => {
                              const on = experts.includes(e.id);
                              const note = brief.expert_notes?.[e.id];
                              return (
                                <button key={e.id} type="button" title={note || undefined}
                                        role="checkbox" aria-checked={on}
                                        className={"qs-wiz-check" + (on ? " on" : "")}
                                        onClick={() => setExperts((x) => on ? x.filter((y) => y !== e.id) : [...x, e.id])}>
                                  <span className="qs-wiz-box" aria-hidden>{on && <Check size={12} />}</span>
                                  <span className="qs-wiz-checklabel">{e.label}</span>
                                  {note && <span className="qs-wiz-said" title={note}>Has notes</span>}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </details>
                  </aside>
                </div>
              </div>
            </>
          )}

          {/* ─── step 2: cast and world ─── */}
          {step === 2 && !wizardReady && (
            <>
              <div className="qs-wiz-rhead">
                <h2 className="qs-wiz-rtitle">{planStopped ? (planCanceled ? "Planning canceled" : "Planning failed") : "Planning the episode"}</h2>
                <span className="qs-wiz-grow" />
                {/* Stopping the run was only ever possible from the queue
                    popover — a surface the wizard covers. The button is
                    here so the cancel and the screen that reports it are
                    the same screen. */}
                {plan && !planCanceling && (plan.status === "queued" || plan.status === "running") && (
                  <button className="ws-ghost" disabled={canceling === true}
                          onClick={async () => {
                            setCanceling(true);
                            try { await cancelJob(plan.id); setCanceling(false); }
                            catch (e) { setCanceling(String((e as Error).message || e)); }
                          }}>
                    {canceling === true ? "Canceling…" : "Cancel planning"}
                  </button>
                )}
              </div>
              <div className={"qs-wiz-rbody" + (planStopped || !plan ? " qs-wiz-center" : " qs-wiz-planscroll")}>
                {planStopped ? (
                  <div className="qs-wiz-planbox">
                    <div className={"qs-wiz-planmsg" + (planCanceled ? "" : " bad")}>
                      {planCanceled
                        ? <Ban size={16} aria-hidden />
                        : <AlertTriangle size={16} aria-hidden />}
                      {planCanceled
                        ? "Planning canceled. This run stopped before the storyboard was finished."
                        : `Planning failed: ${describeDirectorError(plan?.error_msg ?? "unknown error")}`}
                    </div>
                    <div className="qs-wiz-acts">
                      {/* The brief is intact, so the cheap move is to run the
                          planner again rather than retype anything. A cancel
                          queues a FRESH job — the row is terminal, and the
                          worker only ever claims `queued`. */}
                      <button className="ws-primary" onClick={() => void launchPlan()}>
                        {planCanceled ? "Plan again" : "Try again"}
                      </button>
                      <button className="ws-ghost" onClick={() => { setPlanJobId(null); setStep(1); }}>
                        Back to the brief
                      </button>
                    </div>
                  </div>
                ) : plan ? (
                  // THE BOARD WHILE IT IS WRITTEN. The worker publishes the plan
                  // at every phase (`payload.draft`), so the scenes, beats and
                  // first lines are readable from the moment the writers' room
                  // is done, and fill in while the other departments work. An
                  // older worker publishes no draft; the board then shows the
                  // departments alone, which is what this screen always was.
                  <>
                    <PlanDraftBoard job={plan}
                      note={planCanceling ? "Canceling. Waiting for the worker to stop this run."
                        : plan.status === "running" ? (plan.progress_note ?? null) : null} />
                    {typeof canceling === "string" && (
                      <div className="qs-wiz-warn bad">Could not cancel: {canceling}</div>
                    )}
                  </>
                ) : (
                  <div className="qs-wiz-planbox">
                    <span className="qs-wiz-serif qs-wiz-planhead">The studio is writing it</span>
                    <div className="qs-wiz-quiet">Waiting for this computer&rsquo;s worker to pick it up.</div>
                  </div>
                )}
              </div>
            </>
          )}
          {step === 2 && wizardReady && (() => {
            const bible = world?.bible ?? [];
            const chars = bible.filter((b) => b.kind === "character");
            const places = bible.filter((b) => b.kind === "environment");
            const props = bible.filter((b) => b.kind === "prop");
            const sel = bible.find((b) => b.id === selEntry) ?? chars[0] ?? places[0] ?? props[0] ?? null;
            const refsOfE = (id: string) => (world?.links ?? []).filter((l) => l.entry_id === id);
            /** The picture that stands for an entry: the one the USER supplied
             *  if there is one (it is what the render will use, and "did it use
             *  my sheet?" is the whole question), else the face or the main
             *  view, else whatever sheet is first. */
            const coverOf = (e: BibleEntry) => {
              const refs = refsOfE(e.id);
              const own = userSupplied(refs, world?.assets);
              const pick = own ?? refs.find((l) => l.role === "face" || l.role === "master") ?? refs[0];
              return { refs, own, asset: pick ? world?.assets.get(pick.asset_id) ?? null : null };
            };
            const avatar = (e: BibleEntry) => {
              const { refs, own, asset } = coverOf(e);
              const inflight = sheetInFlight(e.id);
              return (
                <button key={e.id} type="button"
                        className={"qs-wiz-avatar" + (sel?.id === e.id ? " on" : "") + (!refs.length ? " empty" : "")}
                        aria-current={sel?.id === e.id || undefined}
                        title={`${e.name}${own ? ", your sheet" : ""}${inflight ? ", drawing" : !refs.length ? ", no sheet yet" : ""}`}
                        onClick={() => setSelEntry(e.id)}>
                  <span className="qs-wiz-avimg">
                    {asset ? <img src={assetUrl(asset) ?? undefined} alt="" />
                      : <span className="qs-wiz-avinit">{e.name.slice(0, 1)}</span>}
                    {!!inflight && <span className="qs-wiz-avdot" aria-hidden />}
                  </span>
                  <span className="qs-wiz-avname">{e.name}</span>
                </button>
              );
            };
            return (
              <>
                <div className="qs-wiz-rhead">
                  <h2 className="qs-wiz-rtitle">Cast and world</h2>
                  <span className="qs-wiz-rsub num">
                    {chars.length} {chars.length === 1 ? "character" : "characters"}, {places.length} {places.length === 1 ? "place" : "places"}, {props.length} {props.length === 1 ? "prop" : "props"}
                  </span>
                  <span className="qs-wiz-grow" />
                  {!!world?.sheetJobs.length && (
                    <span className="qs-wiz-rsub qs-wiz-live num">
                      <span className="qs-wiz-dot" aria-hidden />
                      {world.sheetJobs.length} sheet{world.sheetJobs.length > 1 ? "s" : ""} drawing
                    </span>
                  )}
                  <button className="ws-primary" onClick={() => setStep(3)}>
                    Review the storyboard<ChevronRight size={15} />
                  </button>
                </div>
                <div className="qs-wiz-rbody">
                  <p className="qs-wiz-lede">
                    Pulled from the bible where they exist, drafted where they don't. Each
                    description is sent word for word with every shot, so fix it now, not
                    after {blockCount} blocks render.
                  </p>
                  {!world && (
                    // The plan is done but its storyboard hasn't come back yet.
                    // Saying so beats rendering an empty cast, which reads as
                    // "the planner produced nobody".
                    <div className="qs-wiz-tool"><Loader2 size={13} className="ns-spin" />Loading the cast the planner drafted…</div>
                  )}
                  {/* The sheets bar — see the component for why it is at the
                      top and why it carries the model picker. Guarded on
                      `world`: with the bible still loading every list here is
                      empty, and the calm state says every location has a
                      reference, which would be a lie about a bible nobody has
                      read yet. */}
                  {world && (
                    <CastWorldRefsBar
                      pending={pendingRefs} drawing={drawingRefs}
                      models={sheetModels}
                      model={imageModel}
                      onModel={(id) => setImageModel(id)}
                      quality={imageQuality ?? (imageQTiers.length ? "medium" : null)}
                      onQuality={setSheetQuality}
                      queuing={refsQueuing} onGenerate={() => void generateMissingRefs()}
                      redrawable={redrawableRefs.length}
                      onRedrawAll={() => setRedrawAsk(true)}
                      onOpen={setEntryModal} />
                  )}
                  {redrawAsk && (
                    <RedrawSheetsDialog
                      characters={redrawableRefs.filter((e) => e.kind === "character").length}
                      environments={redrawableRefs.filter((e) => e.kind === "environment").length}
                      props={redrawableRefs.filter((e) => e.kind === "prop").length}
                      busy={refsQueuing}
                      onCancel={() => setRedrawAsk(false)}
                      onConfirm={() => void redrawAllRefs()} />
                  )}
                  {/* Directly under the sheets bar: the two are the same chore
                      about the same people, and a voice is the other half of
                      what a block is handed about a character. It renders
                      nothing when nobody speaks. */}
                  {world && (
                    <CastWorldVoiceBar
                      pending={pendingVoices} drawing={drawingVoices} done={doneVoices}
                      engine={voiceValue} engineName={voicePick?.name ?? dialogueProvider}
                      blocked={voiceBlocked?.why ?? null}
                      offers={voiceRows}
                      onPick={(p) => {
                        const { id, tier: t } = parsePick(p);
                        setDialogueProvider(id as WizardVoiceId);
                        setVoicePlane(t);
                      }}
                      onFix={(tab) => ws.openModal({ kind: "engine", tab })}
                      cloudOpen={cloudOpen} blurbs={VOICE_BLURBS}
                      queuing={voicesQueuing}
                      onGenerate={() => void generateMissingVoices()}
                      onOpen={setEntryModal} />
                  )}

                  {/* EVERY ENTRY ON ONE STRIP, ONE ENTRY AT A TIME BELOW IT —
                      the Cast and world board's own shape. The cards this
                      replaced showed every identity line at once in three
                      grids; the strip still shows everyone (and which ones are
                      drawing or have no sheet yet), and the one picked gets
                      the room its sheets and its voice need. */}
                  {world && (
                    <div className="qs-wiz-strip" role="list" aria-label="Cast, places and props">
                      {chars.map(avatar)}
                      <AddTile kind="character" onOpen={() => setAddKind("character")} />
                      <span className="qs-wiz-stripsep" aria-hidden />
                      {places.map(avatar)}
                      <AddTile kind="environment" onOpen={() => setAddKind("environment")} />
                      <span className="qs-wiz-stripsep" aria-hidden />
                      {props.map(avatar)}
                      <AddTile kind="prop" onOpen={() => setAddKind("prop")} />
                    </div>
                  )}
                  {world && sel && (() => {
                    const e = sel;
                    const { refs, own, asset } = coverOf(e);
                    const inflight = sheetInFlight(e.id);
                    const ready = (e.kind === "character" ? refs.length >= 2 : refs.length >= 1) && !inflight;
                    const isChar = e.kind === "character";
                    const vAsset = e.voice_ref_asset_id ? world.assets.get(e.voice_ref_asset_id) : null;
                    const vUrl = vAsset ? assetUrl(vAsset) : null;
                    const vInflight = voiceInFlight(e.id) || voiceQueuingId === e.id;
                    const isPlayingVoice = playingVoiceId === e.id;
                    // The exact printed text is the one field that renders ON the
                    // sheet, so it is shown beside it — reading "Remember this
                    // love, Rei." is how you catch the model typesetting its own
                    // words. Editing it stays in the entry modal.
                    const reads = typeof (e.doc as Record<string, unknown>)?.reads === "string"
                      ? ((e.doc as Record<string, string>).reads).trim() : "";
                    const lineLabel = isChar ? "How they look, sent with every shot they are in"
                      : e.kind === "environment" ? "What it looks like, sent with every shot set here"
                      : "What it is, sent with every shot it appears in";
                    const placeholder = isChar ? "Hair, eyes, build, the exact clothes"
                      : e.kind === "environment" ? "What it looks like: materials, light, weather"
                      : "What it is: material, size, wear";
                    return (
                      <div className="qs-wiz-entry" key={e.id}>
                        <div className="qs-wiz-ehead">
                          <button type="button" className={"qs-wiz-ecover" + (e.kind === "environment" ? " wide" : "")}
                                  title={`Open ${e.name}: every sheet, and the fields that drive them`}
                                  onClick={() => setEntryModal(e.id)}>
                            {asset ? <img src={assetUrl(asset) ?? undefined} alt={`${e.name}, reference sheet`} />
                              : <span className="qs-wiz-avinit big">{e.name.slice(0, 1)}</span>}
                            {own && <span className="qs-wiz-badge acc">Yours</span>}
                            {!own && !refs.length && <span className="qs-wiz-badge">New</span>}
                          </button>
                          <div className="qs-wiz-einfo">
                            <div className="qs-wiz-ename">
                              <h2 className="qs-wiz-serif">{e.name}</h2>
                              <span className="qs-wiz-rsub">
                                {e.status === "confirmed" ? `In the bible, version ${e.version}` : "New draft"}
                                {", "}
                                <span className={ready ? "qs-wiz-okt" : inflight ? "qs-wiz-acct" : undefined}>
                                  {ready ? `ready, ${refs.length} ${refs.length === 1 ? "sheet" : "sheets"}`
                                    : inflight ? "drawing sheets" : "needs sheets"}
                                </span>
                              </span>
                            </div>
                            <div className="qs-wiz-grp">
                              <span className="qs-wiz-flabel">{lineLabel}</span>
                              {/* The line renders, so it has to be editable here —
                                  sending someone to another page to fix six words
                                  is how wrong identity lines end up in every block. */}
                              <textarea rows={3} className="qs-wiz-line" key={`line-${e.id}`}
                                        defaultValue={e.identity_line ?? e.summary ?? ""}
                                        placeholder={placeholder}
                                        aria-label={lineLabel}
                                        onBlur={(ev) => ev.target.value !== (e.identity_line ?? e.summary ?? "") &&
                                          supabase.from("bible_entries").update({ identity_line: ev.target.value })
                                            .eq("id", e.id).then(() => reloadWorld())} />
                            </div>
                            {!!reads && (
                              <div className="qs-wiz-reads" title={reads}>
                                <span className="qs-wiz-flabel">Printed on it</span>
                                <span>“{reads}”</span>
                              </div>
                            )}
                            {isChar && (
                              <div className="qs-wiz-voice">
                                {vUrl ? (
                                  <button type="button" className="qs-wiz-play"
                                          aria-label={isPlayingVoice ? `Pause ${e.name}'s voice` : `Play ${e.name}'s voice`}
                                          disabled={vInflight}
                                          title={vInflight ? "The voice is being recorded again" : undefined}
                                          onClick={() => toggleVoicePreview(e.id, vUrl)}>
                                    {isPlayingVoice ? <Pause size={14} /> : <Play size={14} />}
                                  </button>
                                ) : (
                                  <span className="qs-wiz-play off" aria-hidden>
                                    {vInflight ? <Loader2 size={14} className="ns-spin" /> : <Mic size={14} />}
                                  </span>
                                )}
                                <span className="qs-wiz-vtext">
                                  <span>Voice</span>
                                  <span className="qs-wiz-togglesub">
                                    {vInflight ? "Recording…" : vUrl ? `On ${voicePick?.name ?? dialogueProvider}` : "No voice clip yet"}
                                  </span>
                                </span>
                                <span className="qs-wiz-grow" />
                                <button type="button" className="ws-ghost qs-wiz-small"
                                        disabled={vInflight}
                                        title={vUrl ? `Record ${e.name}'s voice again` : `Record a voice clip for ${e.name}`}
                                        onClick={() => void regenVoiceRef(e)}>
                                  {vInflight ? <Loader2 size={13} className="ns-spin" /> : <RefreshCw size={13} />}
                                  {vUrl ? "Record again" : "Record"}
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                        <section className="qs-wiz-sheets">
                          <h3 className="qs-wiz-h3">
                            Reference sheets
                            <span className="qs-wiz-h3sub">
                              {isChar ? "The director keeps them on model with these" : "Every shot set here is drawn against these"}
                            </span>
                          </h3>
                          <div className="qs-wiz-sheetrow">
                            {refs.map((l, i) => {
                              const a = world.assets.get(l.asset_id);
                              if (!a) return null;
                              const ar = a.width && a.height ? a.width / a.height : 1;
                              const w = Math.round(Math.max(132, Math.min(240, 132 * ar)));
                              return (
                                <figure key={`${l.asset_id}-${i}`} className="qs-wiz-sheet" style={{ width: w }}>
                                  <button type="button"
                                          title="Open this sheet"
                                          onClick={() => {
                                            const all = refs.map((r) => world.assets.get(r.asset_id))
                                              .filter((x): x is Asset => !!x);
                                            setViewing({ assets: all, i: Math.max(0, all.indexOf(a)) });
                                          }}>
                                    <img src={assetUrl(a) ?? undefined} alt="" style={{ width: w }} />
                                  </button>
                                  <figcaption>{SHEET_ROLE[l.role] ?? "Sheet"}{world.assets.get(l.asset_id)?.origin === "uploaded" ? ", yours" : ""}</figcaption>
                                </figure>
                              );
                            })}
                            <button type="button" className="qs-wiz-addsheet"
                                    title={`Open ${e.name} to upload a sheet or have one drawn`}
                                    onClick={() => setEntryModal(e.id)}>
                              <Plus size={16} aria-hidden />Add a sheet
                            </button>
                          </div>
                          <div className="qs-wiz-acts">
                            {refs.length > 0 && (
                              <button type="button" className="ws-ghost qs-wiz-small"
                                      title="Clear these sheets and draw a new variation"
                                      disabled={!!inflight}
                                      onClick={() => void regenRefs(e)}>
                                {inflight ? <Loader2 size={13} className="ns-spin" /> : <RefreshCw size={13} />}
                                Redraw the sheets
                              </button>
                            )}
                            <button type="button" className="ws-ghost qs-wiz-small"
                                    onClick={() => setEntryModal(e.id)}>
                              Open the full entry
                            </button>
                            {e.status !== "confirmed" && (
                              <button type="button" className="ws-ghost qs-wiz-small"
                                      title="Drop this draft — it won't be planned or drawn"
                                      onClick={async () => {
                                        await deleteDraftEntry(e.id).catch((err: Error) => setChatErr(err.message));
                                        setSelEntry(null);
                                        reloadWorld();
                                      }}>
                                <Trash2 size={13} />Drop this draft
                              </button>
                            )}
                          </div>
                        </section>
                      </div>
                    );
                  })()}
                  {world && !bible.length && (
                    <div className="qs-wiz-briefempty">
                      <span className="qs-wiz-serif">No one yet</span>
                      <p>The plan drafted no cast or places. Add them with the tiles above, or ask the director.</p>
                    </div>
                  )}
                </div>
              </>
            );
          })()}

          {/* ─── step 3: storyboard review ─── */}
          {/* A session restored onto step 3 arrives before the storyboard query
              does — and an empty pane reads as a lost draft. */}
          {step === 3 && !world && (
            <>
              <div className="qs-wiz-rhead"><h2 className="qs-wiz-rtitle">Storyboard</h2></div>
              <div className="qs-wiz-rbody qs-wiz-center">
                <div className="qs-wiz-tool">
                  <Loader2 size={15} className="ns-spin" />
                  {planDone ? "Loading the storyboard…" : "The storyboard isn't planned yet"}
                </div>
              </div>
            </>
          )}
          {step === 3 && world && (
            <>
              <div className="qs-wiz-rhead">
                <h2 className="qs-wiz-rtitle">Storyboard</h2>
                <span className="qs-wiz-rsub num">
                  {world.scenes.length} {world.scenes.length === 1 ? "scene" : "scenes"}, {shotCount} shots, {clock(totalS)}, about {blockCount} blocks
                </span>
                <span className="qs-wiz-grow" />
                {/* The storyboard is the PANELS — one per shot — so the bulk
                    action draws them, not the single key still it used to
                    queue. A scene that already has panels is skipped rather
                    than rolled again: drawing redraws a whole scene, and this
                    button is "fill in what is blank", not "do it all over".
                    Re-drawing one scene is its own button on the scene. */}
                {scenesNeedingPanels.length > 0 && (
                  <button className="ws-ghost" disabled={panelsQueuing}
                          title={`Draw one panel per shot for ${scenesNeedingPanels.length} `
                            + `scene${scenesNeedingPanels.length === 1 ? "" : "s"} with none yet, `
                            + "anchored on each scene's cast and location sheets"}
                          onClick={() => void (async () => {
                            setPanelsQueuing(true);
                            try { await queueAllPanels(); } finally { setPanelsQueuing(false); }
                          })()}>
                    {panelsQueuing ? <Loader2 size={14} className="ns-spin" /> : <ImagePlus size={14} />}
                    Draw the panels
                  </button>
                )}
                {/* Both meanings of "re-plan", behind one button. The popup
                    takes the note once and then asks which route it should
                    take: the director editing these scenes in the chat (free,
                    instant, keeps the panels) or the full planning studio
                    writing version N+1 on the pod. */}
                <button className="ws-ghost" disabled={replanRunning}
                        title={replanRunning
                          ? "A new version is already being written"
                          : "Rewrite the storyboard: edit these scenes, or plan a new version"}
                        onClick={() => { setReplanErr(null); setReplanOpen(true); }}>
                  <RefreshCw size={14} />Re-plan
                </button>
                <button className="ws-primary" onClick={() => setStep(4)}>
                  Approve and pick models<ChevronRight size={15} />
                </button>
              </div>
              <div className="qs-wiz-rbody">
                <p className="qs-wiz-lede">
                  Here's the episode. Change anything: drag a scene by its grip to re-order it,
                  open a scene to edit every field, or ask the director. Edits re-plan the blocks.
                </p>
                {/* A re-plan takes minutes on the pod, and the list underneath is
                    deliberately still the version being replaced — so without
                    this the button just goes quiet and the page looks unchanged.
                    `progress_note` is the department the plan is with. */}
                {replan && (replanRunning || replan.status === "error" || replan.status === "canceled") && (
                  <div className={"qs-wiz-note" + (replan.status === "error" ? " bad" : "")}>
                    {replanRunning
                      ? <Loader2 size={14} className="ns-spin" />
                      : <AlertTriangle size={14} />}
                    <span className="qs-wiz-notetext">
                      {replan.status === "error"
                        ? `The new version failed: ${describeDirectorError(replan.error_msg ?? "unknown error")}`
                        : replan.status === "canceled"
                          ? "The new version was canceled. This storyboard is unchanged."
                          : replan.cancel_requested
                            ? "Stopping…"
                            : replan.progress_note
                              || (replan.status === "queued"
                                  ? "Waiting for this computer's worker to pick it up."
                                  : "Writing a new version…")}
                    </span>
                    {replanRunning
                      ? (
                        <button className="qs-wiz-noteact"
                                disabled={!!replan.cancel_requested}
                                onClick={() => void cancelJob(replan.id)}>
                          Cancel
                        </button>
                      ) : (
                        <button onClick={() => setReplanJobId(null)} aria-label="Dismiss"><X size={13} /></button>
                      )}
                  </div>
                )}
                {drag.error && (
                  <div className="qs-wiz-note bad">
                    <AlertTriangle size={14} />
                    <span className="qs-wiz-notetext" title={drag.error}>
                      Couldn't re-order: {drag.error}
                    </span>
                    <button onClick={drag.clearError} aria-label="Dismiss"><X size={13} /></button>
                  </div>
                )}
                <div className="qs-wiz-scenes" {...drag.listProps}>
                  {byIds(world.scenes, drag.ids).map((s, i) => {
                    const still = s.still_asset_id ? world.assets.get(s.still_asset_id) : null;
                    const beats = world.beats.get(s.id) ?? [];
                    // The scene's storyboard, in shot order. A breath beat is a
                    // wordless hold the panel queue deliberately skips (it stages
                    // the place alone), so it is not a tile that will never fill.
                    const shots = beats.filter((b) => !b.meta?.breath);
                    const drawn = shots.filter((b) => beatImageId(b).id).length;
                    const stillJob = stillInFlight(s.id);
                    const panelJob = shots.some((b) => panelsPending.has(b.id));
                    const shotsOpen = openShots.has(s.id);
                    const where = world.bible.find((b) => b.id === s.environment_id)?.name;
                    const firstDlg = beats.flatMap((b) => b.dialogue ?? [])[0];
                    const speaker = firstDlg ? world.bible.find((b) => b.id === firstDlg.speaker_id) : null;
                    const nameOf = (d: { speaker_id: string; speaker?: string }) =>
                      world.bible.find((b) => b.id === d.speaker_id)?.name ?? d.speaker ?? "?";
                    // One drop line per gap: the row below a gap owns it, and the
                    // last row owns the one under the list.
                    const last = i === drag.ids.length - 1;
                    return (
                      <section key={s.id} {...drag.rowProps(s.id)}
                               className={"qs-wiz-scene ws-dragrow"
                                 + (drag.dragId === s.id ? " dragging" : "")
                                 + (drag.dragId && drag.gap === i ? " dropbefore" : "")
                                 + (drag.dragId && last && drag.gap === drag.ids.length ? " dropafter" : "")}>
                        <div className="qs-wiz-scenehead">
                          <button className="ws-grip qs-wiz-grip" {...drag.handleProps(s.id)}
                                  title="Drag to re-order, or focus and press ↑ / ↓">
                            <GripVertical size={14} />
                          </button>
                          <h2 className="qs-wiz-serif">
                            <button type="button" title="Open the scene editor" onClick={() => setSceneModal(s.id)}>
                              {s.slug ?? `Scene ${i + 1}`}
                            </button>
                          </h2>
                          <span className="qs-wiz-rsub num">
                            Scene {i + 1}{where ? ` in the ${where}` : ""}, {shots.length} {shots.length === 1 ? "shot" : "shots"}, {clock(s.duration_ms / 1000)}
                          </span>
                          <span className="qs-wiz-grow" />
                          <span className="qs-wiz-rsub num">
                            {panelJob || queuingSceneId === s.id
                              ? <><span className="qs-wiz-dot" aria-hidden />Drawing panels</>
                              : shots.length ? `${drawn} of ${shots.length} drawn` : "No shots yet"}
                          </span>
                          <button type="button" className="qs-wiz-scenedel"
                                  onClick={() => setDelScene(s)}
                                  aria-label={`Delete ${s.slug ?? `scene ${i + 1}`}`}
                                  title="Delete the scene">
                            <Trash2 size={15} />
                          </button>
                        </div>
                        {/* THE SCENE'S STORYBOARD — one panel per shot, in
                            reading order, through the same generator the
                            storyboard page uses (lib/panels.ts). A figure opens
                            the scene editor, the one surface that holds every
                            field of the shot. */}
                        <div className="qs-wiz-shots">
                          {shots.map((b, bi) => {
                            const pic = beatImageId(b);
                            const a = pic.id ? world.assets.get(pic.id) : null;
                            const busy = panelsPending.get(b.id) ?? (queuingSceneId === s.id ? { status: "queued" } : null);
                            return (
                              <figure key={b.id} className="qs-wiz-shot">
                                <button type="button" className="qs-wiz-shotimg"
                                        title="Open the scene editor to change this shot"
                                        onClick={() => setSceneModal(s.id)}>
                                  {a ? <img src={assetUrl(a) ?? undefined} alt="" loading="lazy" />
                                    : <span className="qs-wiz-shotnone">{busy ? "" : "Not drawn yet"}</span>}
                                  {busy && (
                                    <span className="qs-wiz-shotbusy">
                                      {busy.status === "running" ? <Loader2 size={12} className="ns-spin" /> : <span className="qs-wiz-dot" aria-hidden />}
                                      {busy.status === "running" ? "Drawing" : "Queued"}
                                    </span>
                                  )}
                                  {pic.kind === "still" && <span className="qs-wiz-shottag">Your picture</span>}
                                </button>
                                {/* A sibling of the picture's button, not inside it:
                                    a button may not hold another. */}
                                <button type="button" className="qs-wiz-shotredraw"
                                        disabled={!!busy || drawingBeat === b.id}
                                        onClick={() => void redrawPanel(s, b)}
                                        aria-label={`${pic.kind === "panel" ? "Redraw" : "Draw"} the panel for shot ${bi + 1}`}
                                        title={pic.kind === "panel" ? "Redraw the panel" : "Draw the panel"}>
                                  {drawingBeat === b.id ? <Loader2 size={14} className="ns-spin" /> : <RefreshCw size={14} />}
                                </button>
                                <figcaption>
                                  <span className="num">{bi + 1}</span>
                                  <span className="qs-wiz-clamp2">{b.action}</span>
                                </figcaption>
                              </figure>
                            );
                          })}
                          {!shots.length && (
                            <button type="button" className="qs-wiz-addshot" onClick={() => setSceneModal(s.id)}>
                              <Plus size={15} aria-hidden />Add a shot
                            </button>
                          )}
                        </div>
                        <div className="qs-wiz-acts">
                          {/* One click, and the cast and location sheets go in
                              as references — that is what makes the panels match
                              the people the blocks will render. */}
                          <button className="ws-ghost qs-wiz-small"
                                  disabled={panelJob || queuingSceneId === s.id || !shots.length}
                                  title={shots.length
                                    ? "One panel per shot, anchored on this scene's cast and location sheets"
                                    : "This scene has no shots to draw yet"}
                                  onClick={() => void generatePanels(s)}>
                            {panelJob || queuingSceneId === s.id
                              ? <Loader2 size={13} className="ns-spin" />
                              : <ImagePlus size={13} />}
                            {drawn ? "Redraw panels" : "Draw panels"}
                          </button>
                          {/* The key still is display-only material (the scene
                              card's thumbnail, the collapsed storyboard row), so
                              it keeps its generator but not the room the panels
                              need. */}
                          <button className="ws-ghost qs-wiz-small"
                                  disabled={!!stillJob}
                                  title={still
                                    ? "Draw a new key still, the one frame that stands for this scene on a card"
                                    : "Draw the key still, the one frame that stands for this scene on a card"}
                                  onClick={() => void generateStill(s)}>
                            {stillJob ? <Loader2 size={13} className="ns-spin" /> : <ImageIcon size={13} />}
                            {still ? "New key still" : "Key still"}
                          </button>
                          <button className="ws-ghost qs-wiz-small" onClick={() => setSceneModal(s.id)}>
                            Edit the scene
                          </button>
                          <span className="qs-wiz-grow" />
                          {/* The shot count is the disclosure — a separate "show
                              beats" control would be a second thing on the row
                              saying the same number. */}
                          <button className={"qs-wiz-disclose" + (shotsOpen ? " open" : "")}
                                  disabled={!beats.length}
                                  aria-expanded={shotsOpen}
                                  title={beats.length
                                    ? shotsOpen ? "Hide the shots" : "Show every shot and its dialogue"
                                    : "No shots planned for this scene"}
                                  onClick={() => toggleShots(s.id)}>
                            {shotsOpen ? "Hide the shots" : `Read the ${beats.length} ${beats.length === 1 ? "shot" : "shots"}`}
                            <ChevronDown size={14} />
                          </button>
                        </div>
                        {!shotsOpen && (s.scene_prompt || beats[0]?.action) && (
                          <SceneDesc text={s.scene_prompt ?? beats[0]?.action ?? ""} />
                        )}
                        {/* Collapsed, one line of dialogue says the scene has
                            some. Open, the same line is a row of the list —
                            so it goes, rather than being printed twice. */}
                        {firstDlg && !shotsOpen && (
                          <div className="qs-wiz-line1">
                            <span className="qs-wiz-speaker">{speaker?.name ?? firstDlg.speaker ?? "?"}</span>
                            <span className="qs-wiz-said2 qs-wiz-ell">“{firstDlg.line}”</span>
                          </div>
                        )}
                        {shotsOpen && (
                          // The shot list is a READ, and every row opens the
                          // scene editor rather than editing in place. The two
                          // ways to change one are the editor and the chat
                          // beside it — which knows these ids (storyboardContext
                          // sends beat_id) and writes to a published table, so
                          // an edit lands in this list without a reload.
                          <ol className="qs-wiz-beats">
                            {beats.map((b, bi) => (
                              <li key={b.id}>
                                <span className="qs-wiz-beatno num">
                                  <b>{bi + 1}</b>
                                  <span className="mono">{(b.duration_ms / 1000).toFixed(1)}s</span>
                                </span>
                                <div className="qs-wiz-beatbody">
                                  {b.camera && <span className="qs-wiz-beatcam" title={b.camera}>{b.camera}</span>}
                                  <button type="button" onClick={() => setSceneModal(s.id)}
                                          title="Open the scene editor to change this shot">
                                    {b.action}
                                  </button>
                                  {(b.dialogue ?? []).map((d, di) => (
                                    <div key={di} className="qs-wiz-line1">
                                      <span className="qs-wiz-speaker">{nameOf(d)}</span>
                                      <span className="qs-wiz-said2">
                                        “{d.line}”
                                        {d.delivery && <span className="qs-wiz-delivery">, {d.delivery}</span>}
                                      </span>
                                    </div>
                                  ))}
                                  {b.sfx && (
                                    <span className="qs-wiz-sfx" title={b.sfx}>Sound: {b.sfx}</span>
                                  )}
                                </div>
                              </li>
                            ))}
                          </ol>
                        )}
                      </section>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          {/* ─── step 4: models and render ─── */}
          {step === 4 && finished && ep && world && (
            <>
              <div className="qs-wiz-rhead">
                <h2 className="qs-wiz-rtitle">Rendering the episode</h2>
                <span className="qs-wiz-rsub num">{blockCount} blocks, {clock(totalS)}</span>
                <span className="qs-wiz-grow" />
                <button type="button" className="ws-ghost" onClick={() => setFinalPhase("review")}
                        title="The models, resolution and settings this episode was queued with">
                  What was queued
                </button>
              </div>
              <div className="qs-wiz-rbody">
                <WizardRenderProgress projectId={project.id} episodeId={ep.id}
                  storyboardId={world.storyboard.id} launchJobId={launchJobId} />
              </div>
            </>
          )}
          {step === 4 && !finished && (
            <>
              <div className="qs-wiz-rhead">
                <h2 className="qs-wiz-rtitle">How this episode renders</h2>
                <span className="qs-wiz-rsub num">
                  {blockCount} blocks, {clock(totalS)}, rendered on this computer
                </span>
                <span className="qs-wiz-grow" />
                <div className="ws-seg wz-phase" role="group" aria-label="Render preparation">
                  <button type="button" aria-pressed={finalPhase === "models"}
                          className={finalPhase === "models" ? "on" : ""}
                          onClick={() => setFinalPhase("models")}>Models</button>
                  {/* Review is reached only with a video model that can
                      render: an invalid pick cannot proceed (COSTU-49). */}
                  <button type="button" aria-pressed={finalPhase === "review"}
                          className={finalPhase === "review" ? "on" : ""}
                          disabled={!!queueBlocked && finalPhase !== "review"}
                          title={queueBlocked ? `Pick a video model that can render first: ${queueBlocked.why}` : undefined}
                          onClick={() => setFinalPhase("review")}>Review</button>
                  {rendering && (
                    <button type="button" onClick={() => setFinalPhase("progress")}>Progress</button>
                  )}
                </div>
                {finalPhase === "models" ? (
                  <button type="button" className="ws-primary" disabled={!!queueBlocked}
                          title={queueBlocked ? `The video model you picked cannot render: ${queueBlocked.why}` : undefined}
                          onClick={() => setFinalPhase("review")}>
                    Review the render<ChevronRight size={15} aria-hidden />
                  </button>
                ) : (
                  // The one primary on the step, in the app's primary style.
                  // Disabled (not faded) when it cannot run, and the reason is
                  // said at the top of the pane in words.
                  <button className="ws-primary"
                          disabled={fixtureMode || launching || !world || !!queueBlocked || rendering}
                          onClick={() => void queueEpisode()}
                          title={queueBlocked?.why ?? (rendering ? "This episode is already queued" : undefined)}>
                    {launching ? <Loader2 size={15} className="ns-spin" aria-hidden /> : <Clapperboard size={15} aria-hidden />}
                    {launching ? "Queueing…" : rendering ? "Queued" : "Queue the episode"}
                  </button>
                )}
              </div>
              <div className="qs-wiz-rbody">
                {/* WHERE THE PLAN WILL RUN, said before it is queued rather than
                    discovered as a stalled queue. `planHere` is what decides,
                    and `podStillNeeded` is honest per KIND. What is left over
                    is named. */}
                {planWhere && (
                  <div className="qs-wiz-note plain">
                    <HardDrive size={14} aria-hidden />
                    <span className="qs-wiz-notetext wrap">
                      <b>Planning runs on this computer</b>: {planWhere.why}.
                      {planWhere.pod.length > 0 ? (
                        <> This computer cannot run {planWhere.pod.join(", ")} yet; those
                        jobs fail with the reason until what they need is installed.</>
                      ) : (
                        <> Everything it queues runs here too, including the blocks.</>
                      )}
                    </span>
                  </div>
                )}
                {/* THE BLOCKS ARE THEIR OWN ANSWER, and it is about the WEIGHTS.
                    A machine can plan an episode perfectly and still not have
                    the 57GB the render needs. Said here so the fix is "download
                    it" rather than twenty blocks failing a minute apart. */}
                {!renderHere && !queueBlocked && whyNotHere?.why && (
                  <div className="qs-wiz-note warn">
                    <AlertTriangle size={14} aria-hidden />
                    <span className="qs-wiz-notetext wrap">
                      <b>The blocks cannot render yet</b>: {whyNotHere.why}.
                    </span>
                  </div>
                )}
                {finalPhase === "models" && (
                  <>
                    <div className="qs-wiz-render">
                      <div className="qs-wiz-rcol">
                        <WizardModelPicker
                          label="Video model" offers={videoRows} value={videoValue}
                          onPick={(p) => {
                            const { id, tier } = parsePick(p);
                            setVideoModel(id);
                            setVideoPlane(tier === "local" ? "local" : "cloud");
                          }}
                          cloudOpen={cloudOpen}
                          onFix={(tab) => ws.openModal({ kind: "engine", tab })} />
                      </div>
                      <div className="qs-wiz-rcol">
                        {/* No "Stills & refs" picker here, deliberately: `imageModel`
                            is a step-1 decision sent once as the plan job's own
                            `image_model`. Every sheet, turnaround, plate, prop ref
                            and panel this session ever draws is already rendered
                            or in flight by the time this step is reachable, so a
                            picker here would have nothing left to control. */}
                        {/* Dialogue voice. The engine every character is CAST on at
                            plan time, so the recorded lines the shots are floored to
                            come from it. TIERED for the same reason the video list
                            is: Breeze runs on the pod AND on this computer. */}
                        <WizardModelPicker
                          label="Dialogue voice" offers={voiceRows} value={voiceValue}
                          onPick={(p) => {
                            const { id, tier } = parsePick(p);
                            setDialogueProvider(id as WizardVoiceId);
                            setVoicePlane(tier);
                          }}
                          cloudOpen={cloudOpen} blurbs={VOICE_BLURBS}
                          onFix={(tab) => ws.openModal({ kind: "engine", tab })} />
                        {/* How that recording reaches the picture. Hidden on a music
                            video: its blocks lock to the song, and the dialogue spine
                            this chooses a path for is never built there. */}
                        {!isMV && (
                          <div className="qs-wiz-grp">
                            <span className="qs-wiz-flabel">Dialogue</span>
                            <DialogueModePicker value={dialogueMode} onPick={setDialogueMode} />
                            {/* THE BED'S VOICE STRIPPING IS NOT IN THE LOCAL ENGINE, and
                                the render says so on the take rather than failing — so
                                the card says it before the click, where it can change
                                the choice. */}
                            {renderHere && dialogueMode === "locked_fx" && (
                              <span className="qs-wiz-warn">
                                This episode renders on this computer, which has no voice-stripping
                                step for the effects bed yet. The recorded lines will play over
                                room tone, as with "Recorded voices only".
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                    <section className="qs-wiz-opts" aria-label="Render settings">
                      <div className="qs-wiz-grp">
                        <div className="qs-wiz-grphead">
                          <span className="qs-wiz-flabel">Resolution</span>
                          <span className="qs-wiz-togglesub num">Final size {dims.w} by {dims.h}</span>
                        </div>
                        <div className="ws-seg" role="group" aria-label="Resolution">
                          {(["480p", "704p", "720p", "1080p"] as const).map((r) => (
                            <button key={r} className={"num" + (res === r ? " on" : "")} aria-pressed={res === r}
                                    onClick={() => setRes(r)}>
                              {r}
                            </button>
                          ))}
                        </div>
                        <span className="qs-wiz-togglesub">{RES_HINT[res]}</span>
                      </div>
                      {/* Refinement. Only where the chosen video model declares a
                          recipe — `resolve()` raises otherwise, so an ungated switch
                          would fail every block of the episode. */}
                      {refineOk && (
                        <label className="qs-wiz-toggle">
                          <span className="qs-wiz-toggletext">
                            <span>Second pass on every block</span>
                            <span className="qs-wiz-togglesub">
                              {refine
                                ? "Each block renders as usual, then its picture is upscaled 1.25x and "
                                  + "sampled again for 4 steps at low denoise. The soundtrack is carried "
                                  + "across untouched. Adds GPU time to every block."
                                : "One sampler pass per block, at the chosen resolution."}
                            </span>
                          </span>
                          <button className={"ws-switch-t" + (refine ? " on" : "")}
                                  role="switch" aria-checked={refine} aria-label="Refine every block"
                                  title={refine ? "Two passes. Click for one." : "One pass. Click to refine."}
                                  onClick={() => setRefine((x) => !x)}>
                            <i />
                          </button>
                        </label>
                      )}
                      {/* Segment storyboards. One numbered board per block, staged
                          into the render as ONE reference in place of two loose
                          panels. */}
                      <label className="qs-wiz-toggle">
                        <span className="qs-wiz-toggletext">
                          <span>One storyboard per block</span>
                          <span className="qs-wiz-togglesub">
                            {boards
                              ? "Each block's panels are laid into one numbered board and every shot is "
                                + "bound to its panel, so the render sees all of the block's shots in one "
                                + "grade. A board whose panels disagree is refused and the block keeps "
                                + "its panels."
                              : "Each block stages up to two of its panels as loose references."}
                          </span>
                        </span>
                        <button className={"ws-switch-t" + (boards ? " on" : "")}
                                role="switch" aria-checked={boards} aria-label="Segment storyboards"
                                title={boards ? "Boards on. Click to stage loose panels." : "Loose panels. Click to compose boards."}
                                onClick={() => setBoards((x) => !x)}>
                          <i />
                        </button>
                      </label>
                    </section>
                    {queueBlocked && (
                      <div className="qs-wiz-note warn" role="status">
                        <AlertTriangle size={14} aria-hidden />
                        <span className="qs-wiz-notetext wrap">
                          The video model you picked cannot render here: {queueBlocked.why}. Pick
                          another, or fix it with the button on its row.
                        </span>
                      </div>
                    )}
                  </>
                )}
                {finalPhase === "review" && (
                  <>
                    {/* A PICK THAT CANNOT BE QUEUED REFUSES HERE, not twenty
                        blocks later. The sentence is the picker's own, so the
                        refusal and the row that caused it read the same. */}
                    {queueBlocked && (
                      <div className="qs-wiz-note warn" role="status">
                        <AlertTriangle size={14} aria-hidden />
                        <span className="qs-wiz-notetext wrap">{queueBlocked.why}. Pick another under Models.</span>
                      </div>
                    )}
                    {launchError && (
                      <div className="qs-wiz-note bad" role="alert">
                        <AlertTriangle size={14} aria-hidden />
                        <span className="qs-wiz-notetext wrap">{launchError}</span>
                      </div>
                    )}
                    {!queueBlocked && voiceBlocked && (
                      <div className="qs-wiz-note plain">
                        <span className="qs-wiz-notetext wrap">
                          Lines will be timed by estimate rather than recorded: {voiceBlocked.why}.
                        </span>
                      </div>
                    )}
                    {fixtureMode && <div className="qs-wiz-note plain">Fixture preview: queueing is disabled.</div>}
                    <div className="qs-wiz-render">
                      <section className="qs-wiz-rcol wz-review" aria-labelledby="wz-review-title">
                        <div className="wz-review-head">
                          <h3 className="qs-wiz-h3" id="wz-review-title">Render summary</h3>
                          <button type="button" className="ws-ghost qs-wiz-small" onClick={() => setFinalPhase("models")}>
                            Change the models
                          </button>
                        </div>
                        <dl>
                          <div><dt>Length</dt><dd className="num">{clock(totalS)} ({totalS.toFixed(1)} seconds)</dd></div>
                          <div><dt>Scenes</dt><dd className="num">{world?.scenes.length ?? 0} scenes, {blockCount} blocks</dd></div>
                          <div><dt>Video model</dt><dd>{videoPick?.name ?? videoModel}</dd></div>
                          <div><dt>Resolution</dt><dd className="num">{res}, {dims.w} by {dims.h}</dd></div>
                          {projAspect && <div><dt>Project frame</dt><dd className="num">{projAspect}</dd></div>}
                        </dl>
                        <fieldset className="wz-scope">
                          <legend>What gets queued</legend>
                          <label><input type="radio" name="render-scope" checked readOnly /> The whole episode</label>
                          <label>
                            <input type="radio" name="render-scope" disabled /> Selected scenes
                          </label>
                          <p>Selected scenes cannot be queued from the one-shot yet. The whole episode queues the approved storyboard as one project.</p>
                          <p>Finished blocks stay in the storyboard and the library if a later job fails or is canceled.</p>
                        </fieldset>
                      </section>
                      <div className="qs-wiz-rcol">
                        {/* RENDER TIME, learned from history: per block, per model,
                            and it says how sure it is. */}
                        <RenderTimeCard eta={eta} blocks={blockCount} cap={hwCap?.note ?? null}
                                        where="on this computer" />
                        <div className="qs-wiz-grp">
                          <span className="qs-wiz-flabel">How much should it decide?</span>
                          {([[1, "Full auto", "Render everything, and tell me when it is done."],
                             [2, "Stop after the first pass", "One take per block, then I pick."]] as const).map(([t, name, blurb]) => {
                            const on = tier === t;
                            return (
                              <button key={t} type="button" role="radio" aria-checked={on}
                                      className={"qs-wiz-choice" + (on ? " on" : "")}
                                      onClick={() => setTier(t)}>
                                <span className="qs-wiz-radio" aria-hidden />
                                <span className="qs-wiz-toggletext">
                                  <span>{name}</span>
                                  <span className="qs-wiz-togglesub">{blurb}</span>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
          {step === 4 && finished && !(ep && world) && (
            <div className="qs-wiz-rbody qs-wiz-center">
              <div className="qs-wiz-tool"><Loader2 size={15} className="ns-spin" />Loading the render…</div>
            </div>
          )}
          </section>
        </div>

        {/* Phone: the switch between the conversation and this step's work. */}
        <nav className="qs-wiz-phonenav" aria-label="Show">
          <button type="button" className={phonePane === "chat" ? "on" : ""}
                  aria-pressed={phonePane === "chat"} onClick={() => setPhonePane("chat")}>
            <MessageSquare size={18} aria-hidden />Chat
          </button>
          <button type="button" className={phonePane === "step" ? "on" : ""}
                  aria-pressed={phonePane === "step"} onClick={() => setPhonePane("step")}>
            {step === 1 ? <FileText size={18} aria-hidden />
              : step === 2 ? <Users size={18} aria-hidden />
              : step === 3 ? <LayoutGrid size={18} aria-hidden />
              : <Clapperboard size={18} aria-hidden />}
            {step === 1 ? "Brief" : step === 2 ? "Cast" : step === 3 ? "Storyboard" : finished ? "Finish" : "Render"}
          </button>
        </nav>
      </div>
      {replanOpen && (
        <ReplanModal
          scenes={world?.scenes.length ?? 0}
          beats={Array.from(world?.beats.values() ?? []).reduce((n, b) => n + b.length, 0)}
          blocker={replanErr ?? replanBlocker({
            episodeId: ep?.id, storyboardId: world?.storyboard.id, inFlight: replanRunning })}
          busy={replanBusy}
          onEditHere={replanInChat}
          onNewVersion={(c) => void replanOnPod(c)}
          onClose={() => setReplanOpen(false)} />
      )}
      {/* The full "new bible entry" form, nested rather than routed. It offers
          the three things the old inline card could not — upload your own
          reference sheet, generate one, attach a voice sample — at the step
          where they are wanted, instead of sending you to the Bible page.

          `kinds` is limited to what this step RENDERS. NewEntryModal's fourth
          kind is lore, and step 2 has no lore column: saved from here it would
          be a row nothing on screen shows, i.e. a control whose result you
          cannot see. Lore is added from the Bible page's own document shelf. */}
      {addKind && (
        <NewEntryModal
          // `initialKind` is read once, in a useState initializer, so without a
          // key React would reuse the instance if `addKind` ever went from one
          // kind straight to another — opening "add a prop" on the character
          // form, with a half-typed character still in it.
          key={addKind}
          projectId={project.id}
          initialKind={addKind}
          kinds={["character", "environment", "prop"]}
          // The picker on THIS step, not the project row: it is session state
          // seeded from the row and never written back, so the row would draw
          // a sheet on a model the sheets bar above these tiles is not using.
          modelId={imageModel}
          nested
          onCreated={() => void reloadWorld()}
          onClose={() => setAddKind(null)}
          // "Draft it" defaults to the workspace dock, which sits BEHIND the
          // wizard and is a different conversation. This step has a composer
          // of its own and its thread carries the brief, so the prompt lands
          // where it can be read and answered in context.
          onAskDirector={(d) => { setStep(2); setSideDraft(d); setPhonePane("chat"); }}
        />
      )}
      {entryModal && (
        <BibleEntryModal entryId={entryModal}
                         onClose={() => { setEntryModal(null); void reloadWorld(); }} />
      )}
      {delScene && (
        <DeleteSceneDialog
          scene={delScene}
          shots={(world?.beats.get(delScene.id) ?? []).length}
          blocks={(world?.blocks ?? []).filter((b) => (b.scene_ids ?? []).includes(delScene.id)).length}
          onCancel={() => setDelScene(null)}
          onDeleted={() => {
            const n = (world?.beats.get(delScene.id) ?? []).length;
            setNotice(`Deleted ${delScene.slug ?? "the scene"}${n ? ` and its ${n} shot${n === 1 ? "" : "s"}` : ""}`);
            setDelScene(null);
            void reloadWorld();
          }} />
      )}
      {regen && (
        <PanelRegenModal
          asset={regen.asset} prompt={regen.prompt} refs={regen.refs}
          beatId={regen.beatId} projectId={project.id} label={regen.label}
          onClose={() => { setRegen(null); void reloadWorld(); }} />
      )}
      {sceneModal && (
        <SceneEditorModal sceneId={sceneModal}
                          onClose={() => { setSceneModal(null); void reloadWorld(); }} />
      )}
      {viewing && (
        <Lightbox assets={viewing.assets} index={viewing.i}
                  onClose={() => setViewing(null)}
                  onStep={(d) => setViewing((v) => v && {
                    ...v, i: stepIndex(v.i, d, v.assets.length) ?? 0 })} />
      )}
    </div>
  );
}
