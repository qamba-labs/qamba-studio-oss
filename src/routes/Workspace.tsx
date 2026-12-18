// The workspace shell, recreated from the Qamba Studio v2 design file. Every
// view lives in one desktop chrome; all data access reuses the existing db
// helpers, stores and job contracts — this is a presentation layer only.
import React, { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Loader2, Sparkles } from "lucide-react";
import TopBar, { WsView } from "../components/shell/TopBar";
import DirectorDock from "../components/shell/DirectorDock";
import QueuePopover from "../components/shell/QueuePopover";
import PlayerDock from "../components/shell/PlayerDock";
import StoryboardView from "../components/shell/StoryboardView";
import ProjectsView from "../components/shell/ProjectsView";
import AssetDetailModal from "../components/modals/AssetDetailModal";
import AssetPickerModal from "../components/modals/AssetPickerModal";
// Routed, not mounted directly: a CLIP-BORN block (extend/chain — it has a
// stored render recipe and no beats) gets ClipRetakeModal, everything else
// the beats-path PromptRefsModal. The router decides so no opener has to.
import BlockRetakeRouter from "../components/modals/ClipRetakeModal";
import TakeAssemblyModal from "../components/modals/TakeAssemblyModal";
import BlockAudioModal from "../components/modals/BlockAudioModal";
import SceneEditorModal from "../components/modals/SceneEditorModal";
import NewEntryModal from "../components/modals/NewEntryModal";
import BibleEntryModal from "../components/modals/BibleEntryModal";
import LoreImportModal from "../components/modals/LoreImportModal";
import LoreDocModal from "../components/modals/LoreDocModal";
import ProjectSettingsModal from "../components/modals/ProjectSettingsModal";
import ModalShell from "../components/modals/ModalShell";
import DeleteProjectModal from "../components/modals/DeleteProjectModal";
import DeleteBibleEntryModal from "../components/modals/DeleteBibleEntryModal";
import NewProjectModal from "../components/modals/NewProjectModal";
// Lazy for the same reason as CivitaiImportModal below: at ~3,700 lines it is
// a real slice of the main chunk's parse time, and it is only ever needed when
// someone opens the one-shot wizard.
const WizardModal = React.lazy(() => import("../components/modals/WizardModal"));
import { useWorkspaceStore } from "../stores/useWorkspaceStore";
import { useIsPhone } from "../components/timeline/PhoneEdit";
import { useLiveQuery } from "../hooks/useLiveQuery";
import { loadEpisodes, loadProject, mainEpisode } from "../lib/db/projects";
import { addTakeToBlock } from "../lib/db/director";
import "../styles/workspace.css";
import "../styles/workspace-responsive.css";
import "../styles/timeline.css";
import "../styles/qs-shell.css";

// Lazy where its siblings are not: this one inlines every ComfyUI template
// (~240KB of JSON) so it can analyse them without the pod, and that has no
// business in the main bundle for an admin-only tab.
const WorkflowsView = React.lazy(() => import("../components/shell/WorkflowsView"));
const CivitaiImportModal = React.lazy(() => import("../components/modals/CivitaiImportModal"));
const FirstRunSetupModal = React.lazy(() => import("../components/modals/FirstRunSetupModal"));
import { needsFirstRun } from "../components/modals/FirstRunSetupModal";
import { startLocalWorker } from "../lib/localWorker";
const EngineModal = React.lazy(() => import("../components/modals/EngineModal"));
import TimelineView from "./workspace/TimelineView";
import BibleView from "./workspace/BibleView";
import LibraryView from "./workspace/LibraryView";
import WatchView from "./workspace/WatchView";
import ProjectHome from "./workspace/ProjectHome";
import { Ambient, ChatPaneTabs, PhoneNav } from "./workspace/ChatChrome";
import { isShellHarness } from "../lib/harnessMode";
import { guideHref, stepFromParam } from "../lib/guide";
import { EpisodeRenderPage, RenderProgressStrip } from "../components/shell/EpisodeRender";

/* ═══════════════════════════════════════════════════════════ the shell ══ */
export default function Workspace({ view }: { view: WsView }) {
  const { pid, eid, step: stepParam } = useParams<{ pid?: string; eid?: string; step?: string }>();
  const ws = useWorkspaceStore();
  const nav = useNavigate();

  // ONE-SHOT IS A PLACE NOW, NOT A MODAL. A dozen surfaces still ask for it
  // the old way (`openModal({kind: "wizard"})` — the dock's step bar, the top
  // bar's planning chip, the projects page's composer), so instead of teaching
  // each of them a route, the shell turns that request into navigation to the
  // guide and hands the opener (the seed sentence, the picks) over in the
  // store. A wizard request with no project to go to is left as a modal.
  const wizardTarget = ws.modal?.kind === "wizard" ? (ws.modal.projectId || pid || null) : null;
  useEffect(() => {
    if (ws.modal?.kind !== "wizard" || !wizardTarget) return;
    const opener = ws.modal;
    ws.set("wizardOpener", opener);
    ws.closeModal();
    nav(guideHref(wizardTarget, wizardTarget === pid ? (eid ?? null) : null));
  }, [ws.modal, wizardTarget]);   // eslint-disable-line react-hooks/exhaustive-deps

  // First launch of the DESKTOP build opens setup by itself. It has to: the app
  // is useless on a fresh machine until an engine exists, and a wizard the user
  // has to go looking for is a wizard nobody runs. Once completed it never
  // appears again (`needsFirstRun` reads the stored flag), and the local-engine
  // chip in the top bar is the way back to any of it.
  //
  // Deliberately NOT gated on `pid` — this is about the machine, not a project,
  // and the projects list is exactly where a first-time user lands.
  useEffect(() => {
    if (isShellHarness || !needsFirstRun()) return;
    // One tick, so the shell paints first: a modal that is simply THERE before
    // anything else reads as a broken page rather than as a welcome.
    const t = setTimeout(() => {
      if (!useWorkspaceStore.getState().modal) ws.openModal({ kind: "firstRun" });
    }, 400);
    return () => clearTimeout(t);
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  // This machine's own worker. Mounted at the SHELL, not in the composer: a
  // local render outlives whatever screen queued it, and a job left `running`
  // by a quit is reattached from here on the next launch. Idempotent, and a
  // no-op in the browser — the web build has no engine to claim for.
  useEffect(() => { if (!isShellHarness) startLocalWorker(); }, []);

  const { data: project } = useLiveQuery(
    () => (pid ? loadProject(pid) : Promise.resolve(null)), ["projects"], [pid]);
  const { data: episode } = useLiveQuery(
    async () => {
      if (!pid) return null;
      if (eid) return (await loadEpisodes(pid)).find((e) => e.id === eid) ?? null;
      return mainEpisode(pid);
    },
    ["episodes"], [pid, eid]);

  // Which view is on screen is a router prop, and everything else in the app
  // had to infer it. Mirror it into the shell store so the director's
  // situational context can name it (see lib/directorContext).
  useEffect(() => { ws.set("view", view); }, [view]);   // eslint-disable-line react-hooks/exhaustive-deps

  // TWO MODES AND A PAGE. Inside an episode the app is either Chat (talk to
  // the director on the left, the storyboard / cast / library / cut on the
  // right) or Edit (viewer, takes, inspector and the timeline). Everything
  // else — the projects list, costs, workflows — is a plain page. The mode is
  // read off the route, so a link, a reload and the back button agree with it.
  const hasProject = Boolean(pid || project);
  const inEpisode = Boolean(pid && episode);
  const mode: "chat" | "edit" | "page" | "guide" =
    view === "timeline" && pid ? "edit"
      : view === "guide" && pid ? "guide"
      : view === "home" ? "page"
      : (view === "storyboard" || view === "bible" || view === "watch" || view === "render"
         || (view === "library" && pid)) && pid ? "chat"
      : "page";
  const base = pid && episode ? `/project/${pid}/ep/${eid ?? episode.id}` : null;
  // Phone only: Chat mode's two columns become two bottom-nav tabs, and the
  // director is shown first, as in the design. Ignored on wider screens.
  const phone = useIsPhone();
  const [phoneChat, setPhoneChat] = useState(true);
  useEffect(() => {
    const onPhoneChat = () => setPhoneChat(true);
    window.addEventListener("qamba:phone-chat", onPhoneChat);
    return () => window.removeEventListener("qamba:phone-chat", onPhoneChat);
  }, []);
  const loading = (
    <div className="ws-empty qs-loading"><Loader2 size={16} className="ns-spin" /> Loading…</div>
  );

  return (
    <div className={`ws qs-app qs-${mode}` + (phoneChat ? " qs-phone-chat" : "")}>
      {pid && <Ambient projectId={pid} coverId={project?.cover_asset_id ?? null} />}
      <TopBar project={project ?? null} episode={episode ?? null} view={view} hasProject={hasProject} />
      <div className="ws-body">
        {mode === "chat" && (
          <>
            {/* keyed on project: the dock never unmounts across a project
                switch (same route element, new params), so its thread id,
                staged attachments and in-flight reply all reset at once. */}
            <DirectorDock key={project?.id ?? "none"} project={project ?? null} episode={episode ?? null} variant="column" />
            <section className="qs-pane" aria-label="Episode">
              <ChatPaneTabs view={view} base={base} />
              {/* The strip IS a summary of the Render page, so not on it. */}
              {inEpisode && view !== "render" && <RenderProgressStrip projectId={pid!} episodeId={episode!.id} />}
              <main className={"ws-main qs-panemain" + (view === "watch" || view === "library" ? "" : " scroll ns-scroll")}>
                {!inEpisode ? loading : (
                  <>
                    {view === "storyboard" && <StoryboardView episode={episode!} projectId={pid!} />}
                    {view === "bible" && <BibleView projectId={pid!} />}
                    {view === "library" && <LibraryView projectId={pid!} />}
                    {view === "watch" && <WatchView episode={episode!} projectId={pid!} />}
                    {view === "render" && <EpisodeRenderPage episode={episode!} projectId={pid!} />}
                  </>
                )}
              </main>
            </section>
          </>
        )}
        {mode === "edit" && (
          <>
            <main className="ws-main qs-editmain">
              {inEpisode && <RenderProgressStrip projectId={pid!} episodeId={episode!.id} />}
              {inEpisode ? <TimelineView episode={episode!} projectId={pid!} /> : loading}
            </main>
            {!phone && ws.chatOpen && (
              <DirectorDock key={project?.id ?? "none"} project={project ?? null} episode={episode ?? null} variant="drawer" />
            )}
          </>
        )}
        {mode === "guide" && (
          // THE GUIDE: the one-shot's four steps as a page of the workspace.
          // The wizard brings its own conversation column (the director, on
          // the session's thread) and its step work; the shell supplies the
          // top bar, the queue and the player around it, and the ROUTE says
          // which step is on screen.
          <main className="ws-main qs-guidemain">
            {project ? (
              <React.Suspense fallback={loading}>
                <WizardModal
                  key={project.id}
                  frame="page"
                  project={project}
                  episode={episode && episode.project_id === project.id ? episode : null}
                  opener={ws.wizardOpener && (!ws.wizardOpener.projectId
                    || ws.wizardOpener.projectId === project.id) ? ws.wizardOpener : null}
                  routeStep={stepFromParam(stepParam)}
                  onRouteStep={(s) => nav(guideHref(project.id, eid ?? episode?.id ?? null, s),
                                          { replace: true })}
                  onExit={() => nav(base ? `${base}/storyboard` : `/project/${project.id}`)}
                />
              </React.Suspense>
            ) : loading}
          </main>
        )}
        {mode === "page" && (
          <main className="ws-main qs-page scroll ns-scroll">
            {view === "projects" && <ProjectsView />}
            {view === "home" && (project ? <ProjectHome project={project} /> : loading)}
            {view === "library" && <LibraryView projectId={null} />}
            {view === "workflows" && (
              <React.Suspense fallback={loading}><WorkflowsView /></React.Suspense>
            )}
          </main>
        )}
      </div>
      {mode !== "page" && mode !== "guide" && (
        <PhoneNav base={base} view={view} chatShown={phoneChat} onChat={setPhoneChat} />
      )}
      {/* mounted once, outside the mode switch: the preview keeps playing
          while you move between the storyboard, cast, library and the cut */}
      <PlayerDock
        onTimeline={view === "timeline" || view === "watch"}
        timelineHref={base ? `${base}/timeline` : null}
      />
      {ws.queueOpen && <QueuePopover />}
      <NewProjectModal />
      {ws.modal?.kind === "asset" && <AssetDetailModal assetId={ws.modal.assetId} />}
      {ws.modal?.kind === "prompt" && <BlockRetakeRouter blockId={ws.modal.blockId} />}
      {ws.modal?.kind === "takes" && <TakeAssemblyModal blockId={ws.modal.blockId} />}
      {ws.modal?.kind === "blockAudio" && (
        <BlockAudioModal blockId={ws.modal.blockId} clipId={ws.modal.clipId} />
      )}
      {ws.modal?.kind === "pickTake" && (
        <AssetPickerModal
          projectId={pid ?? null}
          title="Choose a take from library"
          kindFilter="all"
          defaultRole="take"
          onPick={async (picks) => {
            if (picks[0] && ws.modal?.kind === "pickTake") {
              const { blockId, clipId } = ws.modal;
              await addTakeToBlock({
                blockId,
                assetId: picks[0].asset.id,
                activate: true,
                clipId,
              });
            }
          }}
          onClose={ws.closeModal}
        />
      )}
      {ws.modal?.kind === "scene" && <SceneEditorModal sceneId={ws.modal.sceneId} />}
      {ws.modal?.kind === "entry" && <BibleEntryModal entryId={ws.modal.entryId} />}
      {ws.modal?.kind === "projectSettings" && (
        <ProjectSettingsModal projectId={ws.modal.projectId} initialTab={ws.modal.tab} />
      )}
      {ws.modal?.kind === "deleteProject" && (
        <DeleteProjectModal projectId={ws.modal.projectId} title={ws.modal.title} />
      )}
      {ws.modal?.kind === "deleteEntry" && (
        <DeleteBibleEntryModal
          entryId={ws.modal.entryId}
          name={ws.modal.name}
          kindName={ws.modal.kindName}
        />
      )}
      {ws.modal?.kind === "newEntry" && pid && (
        <NewEntryModal projectId={pid} initialKind={ws.modal.entryKind} />
      )}
      {ws.modal?.kind === "loreImport" && (
        <LoreImportModal projectId={ws.modal.projectId} />
      )}
      {ws.modal?.kind === "loreDoc" && (
        <LoreDocModal docId={ws.modal.docId} projectId={ws.modal.projectId} />
      )}
      {/* Both are lazy for the same reason WorkflowsView is: the Civitai hub
          pulls in the graph adapter and the local-engine client, and the setup
          wizard only ever opens in the desktop build. Neither belongs in the
          bundle a browser downloads to look at a timeline. */}
      {ws.modal?.kind === "civitai" && (
        <React.Suspense fallback={null}>
          <CivitaiImportModal projectId={ws.modal.projectId ?? pid ?? null} />
        </React.Suspense>
      )}
      {ws.modal?.kind === "firstRun" && (
        <React.Suspense fallback={null}><FirstRunSetupModal /></React.Suspense>
      )}
      {ws.modal?.kind === "engine" && (
        <React.Suspense fallback={null}><EngineModal tab={ws.modal.tab} /></React.Suspense>
      )}
      {ws.modal?.kind === "wizard" && !wizardTarget && (() => {
        const targetPid = ("projectId" in ws.modal && ws.modal.projectId) || pid;
        const isTargetReady = project && (!targetPid || project.id === targetPid);
        return isTargetReady ? (
          // same reasoning as DirectorDock above: the modal's side-chat thread
          // id has no project-change reset of its own, so a project switch
          // while it's open must remount it rather than carry the old thread.
          // The fallback keeps the click visible while the chunk downloads.
          <React.Suspense fallback={
            <ModalShell width={1100} tall z={95} icon={<Sparkles size={16} />}
                        title="One-shot wizard" loading loadingLabel="Opening the wizard…" />
          }>
            <WizardModal
              key={project.id}
              project={project}
              episode={episode && episode.project_id === project.id ? episode : null}
            />
          </React.Suspense>
        ) : (
          <ModalShell width={1100} tall z={95} icon={<Sparkles size={16} />}
                      title="One-shot wizard" loading loadingLabel="Opening the wizard…" />
        );
      })()}
    </div>
  );
}
