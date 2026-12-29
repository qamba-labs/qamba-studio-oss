// DEV-only harness for the UI redesign tickets (COSTU-47..56, -23, -48..50).
//
// WHY. Every surface these tickets touch sits behind AuthGate and reads a
// project, so none of them could be looked at, keyboard-tested or resized
// without a real session — which is a credential a test must not hold. This
// renders the REAL components against a LOCAL project seeded in memory under
// the mocked Tauri bridge (desktop.mock.ts), through the same routed
// `supabase.from` every screen uses (the LocalPlaneDemo recipe).
//
// WHAT IT CANNOT DO, and must not be made to:
//  - queue real work. The local worker is only started by Workspace, which is
//    never mounted here, so a job row written into the fixture project is
//    never claimed; nothing reaches a pod, a provider or a ComfyUI.
//  - download anything. No engine calls are made by these components.
//  - stand in for cloud behaviour. The fixture project is LOCAL; cloud-only
//    states (sharing, studio queue) are out of scope and must be checked on a
//    signed-in build.
//
// `?fixture=` picks a state: `dense` (default — several scenes, blocks in every
// status, one accepted take), `empty` (a project with no storyboard), `missing`
// (points the component at a project id that does not exist — the error/empty
// path). The fixture project is reused across visits by title, so a reload does
// not pile up projects.
import { SHOP } from "../../lib/blocking3d/fixtures.ts";
import React, { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";

import ContextPanel from "../shell/ContextPanel";
import IconRail from "../shell/IconRail";
import StoryboardView from "../shell/StoryboardView";
import SceneEditorModal from "../modals/SceneEditorModal";
import WizardModal from "../modals/WizardModal";
import { EpisodeRenderPage, RenderProgressStrip } from "../shell/EpisodeRender";
import BlockRetakeRouter from "../modals/ClipRetakeModal";
import { stepFromParam, type GuideStep } from "../../lib/guide";
import NewProjectModal from "../modals/NewProjectModal";
import { ProjectsView } from "../shell/ProjectsView";
import { BibleView } from "../../routes/workspace/BibleView";
import { LibraryView } from "../../routes/workspace/LibraryView";
import ProjectSettingsModal from "../modals/ProjectSettingsModal";
import { useWorkspaceStore, type PanelKind } from "../../stores/useWorkspaceStore";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { supabase } from "../../lib/supabase";
import { createProject, mainEpisode } from "../../lib/db/projects";
import { registerAsset } from "../../lib/db/assets";
import { uploadMedia } from "../../lib/upload.js";
import {
  bootLocalPlane, localProjects, refreshMediaKeys, setActiveLocalProject,
} from "../../lib/localPlane";
import type { Episode, Project } from "../../lib/db/types";
import { harnessRequestAllowed } from "../../lib/harnessGuard";
import { primeCatalog } from "../../lib/catalog";
import { HARNESS_CATALOG } from "./harnessCatalog";
import SceneModelPicker from "../shell/SceneModelPicker";
import { restampScene, withScenePick, type TimedBlock } from "../../lib/sceneModel";
import type { Scene } from "../../lib/db/types";

/** Refuse to run anywhere but a DEV build with the mocked bridge, and put the
 *  outbound-request guard in place before anything is written. Fails closed. */
export const blockedRequests: string[] = [];
let guarded = false;
export function assertSafe() {
  const w = window as unknown as { __TAURI__?: { mock?: boolean } };
  if (!import.meta.env.DEV) throw new Error("harness refused: not a DEV build");
  if (!w.__TAURI__?.mock) throw new Error("harness refused: mocked desktop bridge not installed (add ?desktop=m3air)");
  if (guarded) return;
  guarded = true;
  const real = window.fetch.bind(window);
  const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const v = harnessRequestAllowed({ url, method, origin: location.origin, supabaseUrl });
    if (!v.ok) {
      blockedRequests.push(`${method} ${url} (${v.why})`);
      return Promise.reject(new Error(`harness blocked ${method} ${url}: ${v.why}`));
    }
    return real(input, init);
  };
  // XMLHttpRequest too: the cloud upload path (upload.js) uses XHR for
  // progress events, so a fetch-only guard would let it through.
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const denied = new WeakMap<XMLHttpRequest, string>();
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    const v = harnessRequestAllowed({ url: String(url), method, origin: location.origin, supabaseUrl });
    if (!v.ok) { denied.set(this, `${method} ${String(url)} (${v.why})`); blockedRequests.push(denied.get(this)!); }
    return (open as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const why = denied.get(this);
    if (why) throw new Error(`harness blocked ${why}`);
    return send.call(this, body);
  };
  // Not intercepted: WebSocket (Supabase realtime). It carries subscriptions
  // (reads) only; every write still goes through fetch/XHR above.
}

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export type HarnessFixture = "dense" | "empty" | "missing";

export interface Seeded {
  project: Project;
  episode: Episode | null;
  sceneIds: string[];
}

const TITLE: Record<Exclude<HarnessFixture, "missing">, string> = {
  dense: "Redesign fixture · dense",
  empty: "Redesign fixture · empty",
};

async function one<T>(q: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data as T;
}

/** Seed (or reuse) the fixture project and point the local plane at it. */
const inflight = new Map<HarnessFixture, Promise<Seeded | null>>();
export function seedFixture(kind: HarnessFixture): Promise<Seeded | null> {
  assertSafe();
  let p = inflight.get(kind);
  if (!p) { p = seedOnce(kind); inflight.set(kind, p); p.catch(() => inflight.delete(kind)); }
  return p;
}

async function seedOnce(kind: HarnessFixture): Promise<Seeded | null> {
  await bootLocalPlane();
  // "missing" stays on the LOCAL plane (the empty fixture project) and hands
  // the components ids that do not exist, so the error/empty path never falls
  // through to the cloud plane.
  const base: Exclude<HarnessFixture, "missing"> = kind === "missing" ? "empty" : kind;
  const title = TITLE[base];
  const existing = (localProjects() as Project[]).find((p) => p.title === title);
  if (existing) {
    setActiveLocalProject(existing.id);
    const ep = await mainEpisode(existing.id);
    const sb = ep ? await supabase.from("storyboards").select("id").eq("episode_id", ep.id).limit(1) : null;
    const sbId = (sb?.data as { id: string }[] | null)?.[0]?.id;
    const sc = sbId ? await supabase.from("scenes").select("id").eq("storyboard_id", sbId).order("idx") : null;
    const found = { project: existing, episode: ep, sceneIds: ((sc?.data as { id: string }[]) ?? []).map((s) => s.id) };
    return kind === "missing" ? { ...found, episode: null, sceneIds: [] } : found;
  }

  const project = await createProject({
    medium: "film", title, style: "anime", aspect: "16:9", storage: "local",
    logline: "A night-shift clerk finds a door that should not be there.",
  }) as Project;
  setActiveLocalProject(project.id);
  const episode = await mainEpisode(project.id);
  if (kind === "missing") return { project, episode: null, sceneIds: [] };
  if (base === "empty" || !episode) return { project, episode, sceneIds: [] };

  // Media: one real image so thumbnails exercise the media path.
  const key = `images/harness-${project.id}.png`;
  await uploadMedia(new File([Uint8Array.from(atob(PIXEL), (c) => c.charCodeAt(0))],
    "pixel.png", { type: "image/png" }), key);
  const asset = await registerAsset({
    b2_key: key, kind: "image", project_id: project.id, content_type: "image/png",
  }) as { id: string };
  await refreshMediaKeys(project.id);

  const [mara, shop] = await one(supabase.from("bible_entries").insert([
    { project_id: project.id, kind: "character", name: "Mara Vale", status: "confirmed",
      identity_line: "late 30s, short dark hair, rust-red sweater, canvas satchel" },
    { project_id: project.id, kind: "environment", name: "Vale Watch Repair", status: "confirmed",
      identity_line: "narrow watch shop at night, green frontage, brass counter" },
  ]).select()) as { id: string }[];

  const sb = await one(supabase.from("storyboards").insert({ episode_id: episode.id }).select().single()) as { id: string };
  const scenes = [
    { slug: "COLD_OPEN", beats: 3 },
    { slug: "THE_DOOR", beats: 5 },
    { slug: "A_VERY_LONG_SCENE_SLUG_THAT_MUST_TRUNCATE_NOT_WRAP_OR_OVERFLOW_THE_ROW", beats: 2 },
    { slug: "TAG", beats: 1 },
  ];
  const sceneIds: string[] = [];
  const beatIdsByScene: string[][] = [];
  for (const [i, s] of scenes.entries()) {
    const sc = await one(supabase.from("scenes").insert({
      storyboard_id: sb.id, idx: i, slug: s.slug, duration_ms: s.beats * 3000,
      environment_id: shop.id, cast_ids: [mara.id],
      scene_prompt: `Scene ${i + 1}: Mara at the counter as the shop hums.`,
      // THE_DOOR carries a 3D layout, so the storyboard's "Render the blocking frames" runs for real.
      ...(i === 1 ? { meta: { layout3d: { ...SHOP, at: "2026-12-16T12:00:00Z" } } } : {}),
    }).select().single()) as { id: string };
    sceneIds.push(sc.id);
    const beats = await one(supabase.from("beats").insert(
      Array.from({ length: s.beats }, (_, idx) => ({
        scene_id: sc.id, idx, duration_ms: 3000,
        camera: idx % 2 ? "a medium close-up, eye level, slow push in" : "a wide establishing shot, static",
        action: `Mara ${["looks up", "crosses to the door", "hesitates", "reaches for the handle", "steps back"][idx % 5]}.`,
        dialogue: idx === 1 ? [{ speaker: "Mara Vale", speaker_id: mara.id, line: "That wasn't there yesterday." }] : [],
        meta: { cast: ["Mara Vale"], ...(idx === 0 && i === 0 ? { panel_asset_id: asset.id } : {}) },
      }))).select()) as { id: string }[];
    beatIdsByScene.push(beats.map((b) => b.id));
  }

  // Blocks in every status the rail and storyboard distinguish.
  const statuses = ["generated", "generating", "queued", "planned", "failed", "stale"];
  let t = 0;
  const blocks: { id: string; status: string }[] = [];
  for (const [i, status] of statuses.entries()) {
    const sceneIdx = Math.min(i, scenes.length - 1);
    const dur = 6000;
    const b = await one(supabase.from("generation_blocks").insert({
      storyboard_id: sb.id, idx: i, scene_ids: [sceneIds[sceneIdx]],
      beat_ids: beatIdsByScene[sceneIdx].slice(0, 2), t_start_ms: t, t_end_ms: t + dur,
      mode: "r2v", status, params: {},
    }).select().single()) as { id: string; status: string };
    t += dur;
    blocks.push(b);
  }
  const take = await one(supabase.from("block_takes").insert({
    block_id: blocks[0].id, asset_id: asset.id, kind: "master", state: "kept",
  }).select().single()) as { id: string };
  await supabase.from("generation_blocks").update({ active_take_id: take.id }).eq("id", blocks[0].id);

  return { project, episode, sceneIds };
}

function useSeeded(kind: HarnessFixture) {
  const [state, setState] = useState<{ seeded: Seeded | null; err: string | null; ready: boolean }>(
    { seeded: null, err: null, ready: false });
  useEffect(() => {
    let dead = false;
    seedFixture(kind)
      .then((seeded) => {
        // After the seed, not at import: see harnessCatalog.ts for why the
        // import-time prime has already been dropped by now.
        primeCatalog(HARNESS_CATALOG);
        if (!dead) setState({ seeded, err: null, ready: true });
      })
      .catch((e) => { if (!dead) setState({ seeded: null, err: (e as Error).message, ready: true }); });
    return () => { dead = true; };
  }, [kind]);
  return state;
}

function Frame({ label, children, err, ready }: {
  label: string; children: React.ReactNode; err: string | null; ready: boolean;
}) {
  return (
    <div data-harness={label} style={{ minHeight: "100vh", display: "flex", flexDirection: "column" }}>
      {!ready && (
        <div className="ws-card" style={{ margin: 24, display: "flex", gap: 8, alignItems: "center" }}>
          <Loader2 size={14} className="ns-spin" /> seeding fixture project…
        </div>
      )}
      {err && <div className="ws-card" role="alert" style={{ margin: 24 }}>fixture failed: {err}</div>}
      {blockedRequests.length > 0 && <div className="ws-card" role="alert" data-blocked={blockedRequests.length} style={{ margin: 24 }}>harness blocked {blockedRequests.length} outbound request(s): {blockedRequests.slice(-3).join(" · ")}</div>}
      {ready && !err && children}
    </div>
  );
}

const MISSING_ID = "00000000-0000-4000-8000-000000000000";

export function StoryboardHarness({ fixture }: { fixture: HarnessFixture }) {
  const { seeded, err, ready } = useSeeded(fixture);
  return (
    <Frame label="storyboard" err={err} ready={ready}>
      <div className="ws-card" style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        {seeded?.episode
          ? <StoryboardView episode={seeded.episode} projectId={seeded.project.id} />
          : <StoryboardView episode={{ id: MISSING_ID, code: "E?", project_id: MISSING_ID } as Episode}
                            projectId={seeded?.project.id ?? MISSING_ID} />}
      </div>
    </Frame>
  );
}

export function SceneEditorHarness({ fixture }: { fixture: HarnessFixture }) {
  const { seeded, err, ready } = useSeeded(fixture);
  const sceneId = seeded?.sceneIds[1] ?? seeded?.sceneIds[0] ?? MISSING_ID;
  // Closing unmounts the editor, as it does in the app, so Done / Escape and
  // "edits survive close and reopen" can be exercised here; Reopen mounts a
  // fresh instance that reads everything back from the store.
  const [open, setOpen] = useState(true);
  // The header's scene nav opens the next scene through the workspace store,
  // exactly as in the app, so follow it rather than pinning one id.
  const navId = useWorkspaceStore((s) => (s.modal?.kind === "scene" ? s.modal.sceneId : null));
  const close = () => { useWorkspaceStore.getState().closeModal(); setOpen(false); };
  return (
    <Frame label="sceneeditor" err={err} ready={ready}>
      {open
        ? <SceneEditorModal sceneId={navId ?? sceneId} onClose={close} />
        : (
          <div className="ws-card" style={{ margin: 24, display: "flex", gap: 12, alignItems: "center" }}>
            <span>Scene editor closed.</span>
            <button className="ws-primary" onClick={() => setOpen(true)}>Reopen</button>
          </div>
        )}
    </Frame>
  );
}

/** The project settings sidebar and the Shots rail are one component
 *  (ContextPanel) with a selected panel; `panel` picks which. */
/** DEV handle for screenshot scripts: selection lives in the timeline store,
 *  which this harness never loads, so a test that wants a SELECTED row puts a
 *  clip there itself. Stores only — nothing here can queue work. */
if (import.meta.env.DEV) {
  (window as unknown as { __qambaHarness?: object }).__qambaHarness = { useTimelineStore, useWorkspaceStore };
}

export function ContextPanelHarness({ fixture, panel }: { fixture: HarnessFixture; panel: PanelKind }) {
  const { seeded, err, ready } = useSeeded(fixture);
  const ws = useWorkspaceStore();
  useEffect(() => {
    useWorkspaceStore.setState({ panelOpen: true, panel });
  }, [panel]);
  // `?shell=1` mounts it the way the workspace does — beside the icon rail,
  // as a child of .ws-body — which is what switches it to a drawer below
  // 1240px. Without it the panel is shown alone, at its own width.
  const shell = new URLSearchParams(location.search).get("shell") === "1";
  return (
    <Frame label={`context-${panel}`} err={err} ready={ready}>
      {shell ? (
        <div className="ws" style={{ height: "100vh" }} data-panel={ws.panel}>
          <div className="ws-body">
            <IconRail />
            <ContextPanel episode={seeded?.episode ?? null} projectId={seeded?.project.id ?? MISSING_ID} />
            <main className="ws-main" data-stage
                  style={{ display: "grid", placeItems: "center", color: "var(--low)", fontSize: 13 }}>
              the stage
            </main>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", justifyContent: "flex-end", flex: 1, minHeight: 0 }}>
          <div style={{ width: 350, maxWidth: "100%", display: "flex", minHeight: 0 }} data-panel={ws.panel}>
            <ContextPanel episode={seeded?.episode ?? null} projectId={seeded?.project.id ?? MISSING_ID} />
          </div>
        </div>
      )}
    </Frame>
  );
}

/** The one-shot wizard against the local fixture project. Step 1 (the brief)
 *  is what opens; later steps need a plan, which this harness never runs. */
export function WizardHarness({ fixture }: { fixture: HarnessFixture }) {
  const { seeded, err, ready } = useSeeded(fixture);
  return (
    <Frame label="wizard" err={err} ready={ready}>
      {seeded
        ? <WizardModal project={seeded.project} episode={seeded.episode} />
        : <div className="ws-card" style={{ margin: 24 }}>The wizard needs a project; use ?fixture=dense or empty.</div>}
    </Frame>
  );
}

/** The GUIDE: the wizard as a page of the workspace (frame="page"), inside
 *  the same shell classes Workspace.tsx gives it, with the step held in local
 *  state where the app holds it in the route. `?step=` opens a step. */
export function GuideHarness({ fixture }: { fixture: HarnessFixture }) {
  const { seeded, err, ready } = useSeeded(fixture);
  const q = new URLSearchParams(window.location.search);
  const initial = stepFromParam(q.get("step"));
  // `?ready=1` opens a PLANNED session through the wizard's DEV render fixture,
  // so every step tab can be opened without a plan job.
  const ready1 = q.get("ready") === "1";
  // `?render=1` is an episode MID-RENDER: the session reads as queued and the
  // dense fixture's blocks carry master-pass jobs (running, waiting, failed),
  // so the Render step and the Chat/Edit progress strip have something to show.
  const render1 = q.get("render") === "1";
  const [jobsSeeded, setJobsSeeded] = useState(!render1);
  useEffect(() => {
    if (!render1 || !seeded?.episode) return;
    void seedRenderJobs(seeded.project.id, seeded.episode.id).finally(() => setJobsSeeded(true));
  }, [render1, seeded?.episode?.id]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [step, setStep] = useState<GuideStep | null>(initial);
  // `?page=1` (with `render=1`) is Chat mode's Render page: the progress list
  // on its own, in the pane the app puts it in.
  if (q.get("page") === "1") {
    return (
      <Frame label="renderpage" err={err} ready={ready && jobsSeeded}>
        {seeded?.episode ? (
          <div className="ws qs-app qs-chat" style={{ flex: 1, minHeight: 0, height: "100vh" }}>
            <section className="qs-pane" aria-label="Episode" style={{ flex: 1 }}>
              <main className="ws-main qs-panemain scroll ns-scroll">
                <EpisodeRenderPage episode={seeded.episode} projectId={seeded.project.id} />
              </main>
              <GuidePromptModal />
            </section>
          </div>
        ) : <div className="ws-card" style={{ margin: 24 }}>Needs ?fixture=dense or empty.</div>}
      </Frame>
    );
  }
  return (
    <Frame label="guide" err={err} ready={ready && jobsSeeded}>
      {seeded ? (
        <div className="ws qs-app qs-guide" style={{ flex: 1, minHeight: 0, height: "100vh" }}>
          <div className="ws-body" style={{ flexDirection: "column" }}>
            {render1 && seeded.episode && (
              <RenderProgressStrip projectId={seeded.project.id} episodeId={seeded.episode.id} />
            )}
            <main className="ws-main qs-guidemain">
              <WizardModal frame="page" project={seeded.project} episode={seeded.episode}
                           renderFixture={render1 ? RENDER_QUEUED : ready1 ? RENDER_STEP : undefined}
                           opener={null} routeStep={step} onRouteStep={setStep} onExit={() => {}} />
              <output data-guide-route={step ?? ""} hidden />
              <GuidePromptModal />
            </main>
          </div>
        </div>
      ) : <div className="ws-card" style={{ margin: 24 }}>The guide needs a project; use ?fixture=dense or empty.</div>}
    </Frame>
  );
}

/** The prompt & references modal the Render step's "Change prompt" opens —
 *  mounted by the shell in the app, so the harness mounts it too. */
function GuidePromptModal() {
  const modal = useWorkspaceStore((s) => s.modal);
  return modal?.kind === "prompt" ? <BlockRetakeRouter blockId={modal.blockId} /> : null;
}

/** Wizard step 4 (models -> review) via Ryan's DEV-only `renderFixture` seam,
 *  which disables queueEpisode (WizardModal honours it only in DEV). */
/** Exported so the harness test can pin that /ui/renderstep opens step 4. */
export const RENDER_STEP = { initialStep: 4 } as const;
export const RENDER_QUEUED = { initialStep: 4, queuedAt: "2026-12-16T20:44:29.072Z" } as const;

/** Master-pass jobs for the dense fixture's blocks, once: one per block whose
 *  status says a render touched it, in the state that status implies. */
async function seedRenderJobs(projectId: string, episodeId: string): Promise<void> {
  const { data: have } = await supabase.from("jobs").select("id").eq("episode_id", episodeId)
    .eq("kind", "master_pass").limit(1);
  if ((have as unknown[] | null)?.length) return;
  const sb = await supabase.from("storyboards").select("id").eq("episode_id", episodeId).limit(1);
  const sbId = (sb.data as { id: string }[] | null)?.[0]?.id;
  if (!sbId) return;
  const { data: blocks } = await supabase.from("generation_blocks").select("id,idx,status")
    .eq("storyboard_id", sbId).order("idx");
  const jobFor: Record<string, Record<string, unknown>> = {
    generated: { status: "done", progress: 1 },
    generating: { status: "running", progress: 0.42, progress_note: "sampling 9/20" },
    queued: { status: "queued", progress: 0 },
    failed: { status: "error", progress: 0,
              error_msg: "torch.OutOfMemoryError: CUDA out of memory (SamplerCustomAdvanced)" },
  };
  const rows = ((blocks ?? []) as { id: string; idx: number; status: string }[])
    .filter((b) => jobFor[b.status])
    .map((b) => ({
      kind: "master_pass", lane: "gpu", priority: 50,
      project_id: projectId, episode_id: episodeId,
      payload: { block_id: b.id, label: `b${b.idx + 1} master` },
      ...jobFor[b.status],
    }));
  if (rows.length) await supabase.from("jobs").insert(rows);
}

export function RenderStepHarness({ fixture }: { fixture: HarnessFixture }) {
  const { seeded, err, ready } = useSeeded(fixture);

  return (
    <Frame label="renderstep" err={err} ready={ready}>
      {seeded
        ? <WizardModal project={seeded.project} episode={seeded.episode} renderFixture={RENDER_STEP} />
        : <div className="ws-card" style={{ margin: 24 }}>Needs ?fixture=dense.</div>}
    </Frame>
  );
}

/** The Projects page (COSTU-54). Lists this machine's projects (the fixture
 *  among them) plus anonymous cloud reads, which RLS returns empty. */
export function ProjectsHarness({ fixture }: { fixture: HarnessFixture }) {
  const { err, ready } = useSeeded(fixture);
  // The workspace mounts the new-project dialog once for every view; without
  // it here the page's primary action ("New project") would open nothing.
  return (
    <Frame label="projects" err={err} ready={ready}>
      <ProjectsView />
      <NewProjectModal />
    </Frame>
  );
}

/** The library grid (COSTU-23 grouping) scoped to the fixture project. */
export function LibraryHarness({ fixture }: { fixture: HarnessFixture }) {
  const { seeded, err, ready } = useSeeded(fixture);
  return (
    <Frame label="library" err={err} ready={ready}>
      <LibraryView projectId={seeded?.project.id ?? MISSING_ID} />
    </Frame>
  );
}

/** The Bible view (its header and entry grid), in the workspace's own main
 *  column so its width behaves as it does in the app. `?shell=1` adds the icon
 *  rail and the side panel, which is what squeezes the header in practice. The
 *  "Style & models" button opens the real generation-settings modal, which the
 *  workspace mounts from its modal switch — mounted here the same way. */
export function BibleHarness({ fixture }: { fixture: HarnessFixture }) {
  const { seeded, err, ready } = useSeeded(fixture);
  const ws = useWorkspaceStore();
  const shell = new URLSearchParams(location.search).get("shell") === "1";
  useEffect(() => {
    if (shell) useWorkspaceStore.setState({ panelOpen: true, panel: "models" });
  }, [shell]);
  const pid = seeded?.project.id ?? MISSING_ID;
  return (
    <Frame label="bible" err={err} ready={ready}>
      <div className="ws" style={{ height: "100vh" }} data-panel={ws.panel}>
        <div className="ws-body">
          {shell && <IconRail />}
          {shell && <ContextPanel episode={seeded?.episode ?? null} projectId={pid} />}
          <main className="ws-main scroll ns-scroll">
            <BibleView projectId={pid} />
          </main>
        </div>
      </div>
      {ws.modal?.kind === "projectSettings" && <ProjectSettingsModal projectId={ws.modal.projectId} />}
    </Frame>
  );
}


/** The WHOLE SHELL on the fixture project: seeds it, then hands over to the
 *  real route with `?harness=1`, which main.tsx lets past the sign-in gate in a
 *  DEV build with the mocked bridge (and only then). `?to=` picks the view:
 *  storyboard (Chat mode, the default), timeline (Edit mode), bible, library,
 *  watch. Everything else stays exactly as it is in the app. */
export function ShellHarness({ fixture }: { fixture: HarnessFixture }) {
  const { seeded, err } = useSeeded(fixture);
  useEffect(() => {
    if (!seeded?.episode) return;
    const q = new URLSearchParams(location.search);
    const to = q.get("to") ?? "storyboard";
    q.delete("to"); q.set("harness", "1");
    location.replace(to === "home" ? `/project/${seeded.project.id}?${q}` : `/project/${seeded.project.id}/ep/${seeded.episode.id}/${to}?${q}`);
  }, [seeded]);
  return (
    <div className="ws-harness" style={{ padding: 24 }}>
      {err ? `Could not seed the fixture: ${err}` : "Seeding the fixture project…"}
    </div>
  );
}

/** The storyboard's per-scene video model. A pick changes fixture state only. */
export function SceneModelHarness() {
  const [scene, setScene] = useState({ id: "s1", idx: 0, meta: {} } as unknown as Scene);
  const [note, setNote] = useState("");
  const blocks: TimedBlock[] = [
    { id: "b1", idx: 0, scene_ids: ["s1"], beat_ids: ["x"], params: { model_key: "minimax-h3-turbo" }, t_start_ms: 0, t_end_ms: 13000 },
    { id: "b2", idx: 1, scene_ids: ["s1", "s2"], beat_ids: ["y"], params: { model_key: "minimax-h3-turbo" }, t_start_ms: 13000, t_end_ms: 25000 },
  ];
  return (
    <div className="qb-board" data-harness="scenemodel" style={{ padding: 32, display: "grid", gap: 28, maxWidth: 900 }}>
      <div className="qb-scenehead">
        <h2 className="qb-scenename">The long take</h2>
        <span className="qb-scenemeta num">Scene 1, 6 shots, 0:42</span>
        <span className="qb-flex" />
        <SceneModelPicker scene={scene} sceneTitle="The long take" blocks={blocks} rows={HARNESS_CATALOG}
          episodeModel="h3-turbo-local" onDone={setNote}
          save={async (s, id, o) => {
            setScene({ ...s, meta: withScenePick(s, id) });
            return restampScene(s, o.blocks, id ?? o.episodeModel, o.rows, !!id);
          }} />
      </div>
      <p data-note style={{ fontSize: 13, color: "var(--ink2)" }}>{note}</p>
    </div>
  );
}
