// The Creative Director panel's chrome, at its design width, with fixtures.
//
// Here for the reason `replan` and `panel` are: the real dock is behind a
// sign-in, a project and a conversation, and the claim this handoff makes —
// "colours, type sizes, spacing, radii and icon sizes are final and should be
// matched" — is one only a picture can check. It reads no Supabase at all.
//
// It composes the SAME components the dock does — the step bar, the real
// transcript entry (`DirectorMsg`), the composer and the render popover — so
// it cannot drift into being a second, prettier copy of the design, which is
// the whole failure mode of a hand-built harness. `?popover=1` opens "How this
// episode renders", `?dictate=1` shows the listening state.
import React from "react";
import { History, SquarePen } from "lucide-react";
import TieredModelMenu, { type Quality } from "../ui/TieredModelMenu";
import BackendMenu from "../ui/BackendMenu";
import type { ModelCatalogRow } from "../../lib/db/types";
import type { JobProgress } from "../../lib/db/jobs";
import type { ChatAttachment } from "../../lib/director";
import type { DialogueMode } from "../../lib/dialogueMode";
import type { LoraPick } from "../../lib/projectSettings";
import { brandForModel } from "../../lib/brands";
import { DirectorMsg } from "./DirectorDock";
import DirectorComposer from "./DirectorComposer";
import DirectorRenderPopover, { shortModelName } from "./DirectorRenderPopover";
import { StepBar, stepsFrom } from "./DirectorSteps";
import { turnActions } from "../../lib/directorTurns";
import { changesOf } from "../../lib/directorRevert";
import RevertTurnDialog from "../modals/RevertTurnDialog";
import { ErrorRow, StaleNotice } from "./DirectorChrome";
import StaleBlocksModal from "../modals/StaleBlocksModal";
import type { BlockIndexRow, BlockPlanDetail } from "../../lib/db/director";
import "../../styles/qs-director.css";

/** Catalog-shaped fixtures spanning all three planes.
 *
 *  The dock's two render-model chips open the SAME grouped menu the library's
 *  generate dock does (`TieredModelMenu`), and the group headers are the whole
 *  point of it — so a harness that only showed pod rows would be reviewing the
 *  half of the picker that never needed reviewing. `local:` ids are what
 *  `tierOf` reads as "on this machine"; nothing here touches the real engine. */
const row = (o: Partial<ModelCatalogRow> & { id: string; display_name: string }) => ({
  provider: "local", enabled: true, sort: 1, kind: "video",
  modes: ["t2v"], capabilities: {}, pricing: {}, ...o,
}) as ModelCatalogRow;

const VIDEO_MODELS: ModelCatalogRow[] = [
  row({ id: "h3-turbo-local", display_name: "MiniMax H3 · Turbo", modes: ["i2v", "t2v", "flf", "r2v"],
        capabilities: { multiRef: 9, vramGb: 48 } }),
  row({ id: "h3-local", display_name: "MiniMax H3", modes: ["i2v", "t2v", "flf", "r2v"],
        capabilities: { multiRef: 9, vramGb: 48 } }),
  row({ id: "ltx-25-local", display_name: "LTX 2.5", modes: ["t2v", "r2v"], sort: 2 }),
  row({ id: "local:wan22-5b/Q6_K", display_name: "Wan 2.2 5B · Q6_K",
        capabilities: { vramGb: 10 }, sort: 3 }),
  row({ id: "h3-api", display_name: "MiniMax H3 (hosted)", provider: "minimax",
        pricing: { usd: 0.43, unit: "clip" } as never, sort: 4 }),
];

const IMAGE_MODELS: ModelCatalogRow[] = [
  row({ id: "krea2", display_name: "Krea 2", kind: "image", modes: ["t2i", "r2i"],
        capabilities: { multiRef: 4 } }),
  row({ id: "h3-image-turbo-local", display_name: "MiniMax H3 image · Turbo", kind: "image",
        modes: ["t2i", "r2i", "edit"], capabilities: { multiRef: 9 }, sort: 2 }),
  row({ id: "local:sdxl/base", display_name: "SDXL 1.0", kind: "image",
        capabilities: { vramGb: 10 }, sort: 3 }),
  row({ id: "gpt-image-2", display_name: "GPT Image 2", kind: "image", provider: "openai",
        modes: ["t2i", "edit"], pricing: { usd: 0.067, unit: "image" } as never, sort: 4 }),
  row({ id: "nano-banana-2", display_name: "Nano Banana 2", kind: "image", provider: "google",
        modes: ["t2i", "edit"], enabled: false,
        capabilities: { blocked: "needs a GEMINI_API_KEY" }, sort: 5 }),
];

/** Three stale blocks, one of them chained off another — which is the case the
 *  review popup exists to SAY out loud: b8 opens on b7's final frame, so
 *  checking b8 and not b7 continues from the take b7 is about to replace, and
 *  the popup has to offer to close that gap rather than silently doing it.
 *
 *  Fixtures rather than a query for the same reason the model rows above are:
 *  the popup's claims are all layout claims — that the plan text is readable at
 *  this width, that a chain gap reads as a warning and not as an error, that
 *  "nothing selected" disables the button rather than queueing nothing — and
 *  every one of them is behind a sign-in, an episode and a plan that has
 *  actually drifted. */
const STALE_BLOCKS: BlockIndexRow[] = [
  { id: "blk-3", idx: 2, t_start_ms: 12_000, t_end_ms: 23_750, status: "stale",
    scene_id: "sc-1", scene_label: "S1 ROOFTOP-DUSK", chain_from_block_id: null },
  { id: "blk-7", idx: 6, t_start_ms: 61_500, t_end_ms: 74_000, status: "stale",
    scene_id: "sc-2", scene_label: "S2 THE-PRESS", chain_from_block_id: null },
  { id: "blk-8", idx: 7, t_start_ms: 74_000, t_end_ms: 87_250, status: "stale",
    scene_id: "sc-2", scene_label: "S2 THE-PRESS", chain_from_block_id: "blk-7" },
];

const STALE_DETAIL = new Map<string, BlockPlanDetail>([
  ["blk-3", {
    scenes: [{ id: "sc-1", idx: 0, slug: "ROOFTOP-DUSK" }],
    beats: [
      { id: "bt-1", scene_id: "sc-1", idx: 0, lines: 0, camera: "a slow push in on the stairwell door",
        action: "Aki shoulders the door open and stops dead — the tarp is gone and the whole roof is bare." },
      { id: "bt-2", scene_id: "sc-1", idx: 1, lines: 2, camera: "a medium two-shot at eye level",
        action: "Haru does not turn around. He keeps folding the sheet, corner over corner, until it is small enough to hold in one hand." },
    ],
  }],
  ["blk-7", {
    scenes: [{ id: "sc-2", idx: 1, slug: "THE-PRESS" }],
    beats: [
      { id: "bt-9", scene_id: "sc-2", idx: 0, lines: 1, camera: "a close-up on the platen",
        action: "She drives the lever down and the press takes her weight; the sheet comes away with the type biting clean through it." },
    ],
  }],
  ["blk-8", {
    scenes: [{ id: "sc-2", idx: 1, slug: "THE-PRESS" }],
    beats: [
      { id: "bt-11", scene_id: "sc-2", idx: 1, lines: 0, camera: "holding the wide",
        action: "The stack tips. Paper goes everywhere and she does not move to catch any of it." },
      { id: "bt-12", scene_id: "sc-2", idx: 2, lines: 3, camera: "an over-the-shoulder onto the doorway",
        action: "Only after the last sheet has settled does she look up at whoever is standing in the doorway." },
    ],
  }],
]);


const row6 = { tokens_in: null, tokens_out: null, cost_usd: null, job_id: null, created_at: "", thread_id: "t", streaming: false };

/** The design's conversation (Chat board) plus the states the dock has to
 *  draw that the board does not: a reply that wrote something (Revert under the question, Undo beside the result), and a
 *  question nothing answered (Retry). */
const DEMO_MESSAGES = [
  {
    ...row6, id: "u0", role: "user",
    content: [{ type: "text", text: "The creature's lunge in Borrowed sky feels flat. Make it a low close-up, right up against the glass." }],
  },
  {
    ...row6, id: "a0", role: "assistant",
    content: [
      { type: "tool_use", name: "update_beat" },
      { type: "tool_result", name: "update_beat", result: { beat_id: "bt-6" } },
      { type: "tool_use", name: "redraw_panels" },
      { type: "tool_result", name: "redraw_panels", result: {} },
      { type: "text", text: "Done. Shot 6 is now a low-angle close-up: its fingers hit the pane exactly where Rei's face was, and the camera shakes on impact. I redrew the panel. The rendered take still shows the old framing." },
      { type: "block_ref", block_id: "blk-6", idx: 5, label: "Borrowed sky, shot 6" },
      { type: "changes", ops: [
        { op: "update", table: "beats", keys: ["camera"], before: [{ id: "bt-6", camera: "a medium shot" }] },
      ] },
    ],
  },
  {
    ...row6, id: "u1", role: "user",
    content: [{ type: "text", text: "Good. Draft scenes 2 and 3 first." }],
  },
  {
    ...row6, id: "a1", role: "assistant",
    content: [
      { type: "tool_use", name: "rerender_block" },
      { type: "tool_result", name: "rerender_block", result: {
        job_id: "43ac0d07-0000-4000-8000-000000000000", note: "queued — runs on this computer" } },
      { type: "text", text: "While that runs: I checked every take in scene 1 and one needs your eye. In shot 4 the push-in on Rei's reflection stops short of the close-up we planned." },
      { type: "tool_result", name: "propose_options", result: { choice: { options: [
        { id: "o1", label: "Retake shot 4" },
        { id: "o2", label: "Keep it" },
        { id: "o3", label: "Play the take" },
      ] } } },
      { type: "changes", ops: [
        { op: "insert", table: "jobs", id: "43ac0d07-0000-4000-8000-000000000000" },
      ] },
    ],
  },
  // A turn nothing answered — the state a reload leaves behind, and the one
  // the per-message Retry exists for. Its pictures render from the row, which
  // is the same fact that makes the turn re-runnable.
  {
    ...row6, id: "u2", role: "user",
    content: [
      { type: "text", text: "Regenerate this block, it should be a continuation of the previous one." },
      { type: "block_ref", block_id: "blk-6", idx: 5, label: "b6" },
    ],
  },
] as const;

const DEMO_TURNS = turnActions(DEMO_MESSAGES as never, changesOf);

/** A picture for the fixture block — drawn, not fetched: this screen reads no
 *  Supabase and no bucket. */
const PANEL = `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2f5d4a"/><stop offset=".55" stop-color="#9cc6c9"/><stop offset="1" stop-color="#e9d9b8"/></linearGradient></defs><rect width="160" height="90" fill="url(#g)"/><circle cx="80" cy="48" r="20" fill="#1a1c22" opacity=".85"/><rect x="0" y="0" width="160" height="90" fill="none" stroke="#000" stroke-opacity=".25" stroke-width="6"/></svg>`)}`;
const BLOCK_THUMBS = new Map([["blk-6", { url: PANEL, kind: "image" }]]);
const DEMO_BLOCKS = new Map<string, BlockIndexRow>([["blk-6", {
  id: "blk-6", idx: 5, t_start_ms: 0, t_end_ms: 6000, status: "stale",
  scene_id: "sc-1", scene_label: "S1 Borrowed sky", chain_from_block_id: null,
}]]);
const DEMO_JOBS = new Map<string, JobProgress>([["43ac0d07-0000-4000-8000-000000000000", {
  id: "43ac0d07-0000-4000-8000-000000000000", kind: "master_pass", status: "running",
  progress: 0.23, progress_note: "3 of 13 drafts done", error_msg: null, cancel_requested: false,
  payload: { label: "Drafting scenes 2 and 3" },
}]]);

const STEPS = stepsFrom({ brief: true, bible: 4, beats: 72, blocks: 13, rendered: 3, finished: false });

export default function DirectorChromeDemo() {
  const q = new URLSearchParams(window.location.search);
  /** the journal of the reply whose Revert was pressed, while its dialog is up */
  const [revertOps, setRevertOps] = React.useState<Record<string, unknown>[] | null>(null);
  const [retried, setRetried] = React.useState(0);
  const [stale, setStale] = React.useState(0);
  const [review, setReview] = React.useState(false);
  const [video, setVideo] = React.useState("h3-turbo-local");
  const [image, setImage] = React.useState("h3-image-turbo-local");
  const [quality, setQuality] = React.useState<Quality>("low");
  // A backend ID, not a display name — the real menu picks by id.
  const [llm, setLlm] = React.useState("claude-api");
  const [dialogue, setDialogue] = React.useState<DialogueMode>("locked_fx");
  const [loras, setLoras] = React.useState<LoraPick[]>([]);
  const dictate = q.has("dictate");
  const [draft, setDraft] = React.useState(dictate ? "Slow the creature down when it turns, and hold on Rei a beat longer" : "");
  const [attachments, setAttachments] = React.useState<ChatAttachment[]>([
    { kind: "block", id: "blk-6", idx: 5, label: "Borrowed sky, shot 6" } as ChatAttachment,
  ]);
  const [popOpen, setPopOpen] = React.useState(q.has("popover"));
  const [listening, setListening] = React.useState(dictate);
  const pillRef = React.useRef<HTMLButtonElement>(null);
  const barsRef = React.useRef<HTMLSpanElement>(null);
  // The same grow-with-content the dock does: a paragraph-length brief is
  // what the composer exists for, and a harness of one line cannot show it.
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  React.useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(184, Math.max(34, el.scrollHeight))}px`;
  }, [draft, listening]);
  const videoObj = VIDEO_MODELS.find((m) => m.id === video);
  const imageObj = IMAGE_MODELS.find((m) => m.id === image);
  const wide = (q.get("w") ? Number(q.get("w")) : 520);
  return (
    <div style={{ padding: 24, display: "flex", gap: 24, alignItems: "flex-start", minHeight: "100vh",
                  background: "var(--bg)", color: "var(--ink)" }}>
      {/* The column at the design's own size: Chat mode's 520px left column
          under the 52px top bar of a 900px window. */}
      <aside className="ws-dock qs-dock qs-dock-col" aria-label="Conversation with the director"
             style={{ width: wide, flex: "none", maxWidth: wide, height: 848, borderRadius: 8, overflow: "hidden" }}>
        <StepBar data={STEPS} onStep={(id) => { if (id === "render") setPopOpen(true); }}
                 extra={(
                   <>
                     <button type="button" className="qs-dk-ico" title="Chat history" aria-label="Chat history">
                       <History size={16} strokeWidth={1.5} />
                     </button>
                     <button type="button" className="qs-dk-ico" title="New chat" aria-label="New chat">
                       <SquarePen size={16} strokeWidth={1.5} />
                     </button>
                   </>
                 )} />

        <div className="qs-dk-thread ns-scroll">
          <button type="button" className="qs-dk-more">Show the brief, cast and storyboard conversation</button>
          {/* THE REAL TRANSCRIPT ENTRY over fixture rows, not markup that
              looks like one: the per-message actions are part of the
              component, and a hand-built copy would go on showing a
              transcript without them. */}
          {DEMO_MESSAGES.map((m, i) => (
            <DirectorMsg key={m.id} m={m as never}
                         turn={DEMO_TURNS.get(m.id)}
                         onEdit={m.role === "user" ? () => {} : undefined}
                         onOpenAsset={() => {}} onOpenBlock={() => {}} onPickChoice={() => {}}
                         jobs={DEMO_JOBS} onCancelJob={() => {}} blocks={DEMO_BLOCKS}
                         blockThumbs={BLOCK_THUMBS} onRetakeBlock={() => {}}
                         onUndo={m.id === "a0" ? () => setRevertOps([]) : undefined}
                         onRevert={setRevertOps}
                         onRetry={i === DEMO_MESSAGES.length - 1
                           ? () => setRetried((n) => n + 1) : undefined} />
          ))}
          {/* The failure state, with the one thing that gets the turn back. */}
          {q.has("error") && (
            <ErrorRow message="Rate limited — try again in a moment."
                      onRetry={() => setRetried((n) => n + 1)} />
          )}
          {retried > 0 && (
            <div className="qs-dk-notice info" role="status">
              <span>Retried {retried}x — the dock re-runs the held turn here.</span>
            </div>
          )}
        </div>
        {revertOps && (
          <RevertTurnDialog ops={revertOps} threadId={null} messageId="a1" isLast
                            onCancel={() => setRevertOps(null)}
                            onRestore={() => setRetried((n) => n + 1)}
                            onDone={() => setRevertOps(null)} />
        )}

        <StaleNotice count={stale} seconds={23} onReview={() => setReview(true)} />
        {review && (
          <StaleBlocksModal
            blocks={STALE_BLOCKS.slice(0, Math.max(1, stale))}
            onClose={() => setReview(false)}
            onQueued={() => { setStale(0); setReview(false); }}
            loadDetail={async () => STALE_DETAIL}
            // The harness must not be able to spend GPU time: these block ids
            // are fixtures, so the real queue would write `master_pass` rows
            // against blocks that do not exist.
            queue={async (chosen) => ({ queued: chosen.map((b) => `demo-${b.id}`), failed: 0 })}
          />
        )}

        <DirectorComposer
          enabled phone={false}
          draft={draft} onDraft={setDraft} inputRef={inputRef}
          onPasteFiles={() => {}} onSend={() => setDraft("")} canSend={!!draft.trim()}
          attachments={attachments}
          onRemove={(a) => setAttachments((cur) => cur.filter((x) => x.id !== a.id))}
          uploading={null} onPickLibrary={() => {}} onUploadFile={() => {}}
          listening={listening} interim={dictate ? "before the" : ""}
          micLabel="MacBook Air microphone" elapsed={7} barsRef={barsRef}
          onToggleMic={() => setListening((l) => !l)}
          pillRef={pillRef} pillBrand={videoObj ? brandForModel(videoObj) : null}
          pillName={shortModelName(videoObj?.display_name, "H3")}
          pillTitle="How this episode renders"
          popOpen={popOpen} onTogglePop={() => setPopOpen((o) => !o)}
          arrived={false} dragOver={false}
          popover={(
            <DirectorRenderPopover
              open={popOpen} onClose={() => setPopOpen(false)} triggerRef={pillRef}
              phone={false} desktop projectId={null}
              videoModels={VIDEO_MODELS} videoModel={videoObj} imageModel={imageObj}
              videoValue={video} imageValue={image}
              videoMenu={(models, done) => (
                <TieredModelMenu models={models} value={video} close={done} onPick={setVideo} />
              )}
              imageMenu={(done) => (
                <TieredModelMenu models={IMAGE_MODELS} value={image} close={done} onPick={setImage}
                                 quality={quality} onQuality={setQuality} />
              )}
              backend={llm}
              // THE REAL MENU, not a stub of it: the harness has to show the
              // picker the dock offers, tiers and blocked states included.
              backendMenu={(done) => <BackendMenu value={llm} onPick={setLlm} close={done} />}
              dialogueMode={dialogue} onDialogueMode={setDialogue}
              videoLoras={loras} onVideoLoras={setLoras}
              aspect="16:9" onOpenSettings={() => {}} onOpenWorkflows={() => {}}
            />
          )} />
      </aside>

      <div style={{ font: "13px/1.6 var(--font-ui)", color: "var(--ink3)", maxWidth: 320 }}>
        <p style={{ marginTop: 0 }}>
          The director column at the design's 520px. <code>?popover=1</code> opens "How this
          episode renders", <code>?dictate=1</code> shows dictation, <code>?error=1</code> a failed
          turn, <code>?approval=job|short|chat</code> an approval, <code>?w=380</code> the drawer's width.
        </p>
        <p>
          <button className="ws-microbtn" onClick={() => setStale((n) => (n ? 0 : 3))}>
            toggle the stale notice
          </button>
          {" "}
          {/* The real dock does NOT show this today: `STALE_UI` is off (see
              lib/staleBlocks), so `staleBlocks` is empty there and the bar
              hides itself at zero. It stays reviewable here because the
              component is still wired and one flag brings it back. */}
          <span style={{ opacity: 0.7 }}>
            — off in the app while <code>STALE_UI</code> is false
          </span>
        </p>
      </div>
    </div>
  );
}
