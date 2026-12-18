import React, { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Check, ChevronDown, ChevronLeft, Eye, Loader2, Pencil, Plus } from "lucide-react";
import StudioMenu from "./StudioMenu";
import { useProjectRole } from "../../hooks/useProjectRole";
import { useActiveDownloads } from "../../hooks/useActiveDownloads";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { supabase } from "../../lib/supabase";
import { createEpisode, loadEpisodes } from "../../lib/db/projects";
import type { Episode, Project } from "../../lib/db/types";

export type WsView =
  | "timeline" | "storyboard" | "bible" | "library" | "watch" | "render" | "home" | "workflows" | "projects"
  // The guided path (one-shot), as workspace pages: /project/:pid/ep/:eid/guide/:step
  | "guide";

/* The bar's four glyphs, drawn exactly as the design draws them (16px,
   1.5 stroke): a lucide stand-in is close and visibly not the same. */
const G = { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
  strokeWidth: 1.5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
const ChatGlyph = () => (
  <svg {...G}><path d="M2.5 4.5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7.5l-3 2.5v-2.5a2 2 0 0 1-2-2z" /></svg>
);
const EditGlyph = () => <svg {...G} strokeWidth={1.6}><path d="M2 4h7M5 8h9M2 12h6" /></svg>;
const ActivityGlyph = () => (
  <svg {...G}><path d="M1.5 8h3l2-4.5 3 9 2-4.5h3" /></svg>
);
const ExportGlyph = () => (
  <svg {...G} width={14} height={14}><path d="M8 10V2.5M5 5.2l3-3 3 3M3 10.5v3h10v-3" /></svg>
);

/** Anchored dropdown that closes on outside click or Escape. */
function Menu({ open, onClose, children, width = 260, align = "left" }: {
  open: boolean; onClose: () => void; children: React.ReactNode; width?: number;
  /** which edge of the trigger the menu hangs from — a menu at the right end
   *  of the bar opening rightwards is a menu half off the screen */
  align?: "left" | "right";
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // defer: the click that opened the menu is still propagating
    const t = setTimeout(() => document.addEventListener("mousedown", onDown), 0);
    document.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="ws-menu ns-l2 ns-pop" role="menu" ref={ref}
         style={align === "right" ? { width, left: "auto", right: 0 } : { width }}>
      {children}
    </div>
  );
}

export default function TopBar({
  project, episode, view, hasProject,
}: {
  project: Project | null;
  episode: Episode | null;
  view: WsView;
  hasProject?: boolean;
}) {
  const nav = useNavigate();
  const ws = useWorkspaceStore();
  const downloads = useActiveDownloads();
  const role = useProjectRole(project?.id ?? null);
  const [menu, setMenu] = useState<"episode" | null>(null);

  const isProjectSelected = hasProject ?? Boolean(project);

  // The queue badge. No timer: realtime-driven on `jobs`, which during a
  // render pass means a job-progress write every few seconds — and the count
  // changes on almost none of them (a job being queued, starting or ending
  // does; its progress does not). So it is throttled: at most one read per
  // 2.5 s however fast the ticks come, and none while the page cannot be seen
  // (see hooks/liveSchedule.ts).
  const { data } = useLiveQuery(
    async () => {
      const [{ count }, planRes] = await Promise.all([
        supabase.from("jobs").select("id", { count: "exact", head: true })
          .in("status", ["queued", "running"]),
        project?.id
          ? supabase.from("jobs").select("id,payload")
              .eq("project_id", project.id).eq("kind", "llm_task")
              .in("status", ["queued", "running"]).limit(10)
          : Promise.resolve({ data: [] as { id: string; payload?: unknown }[] }),
      ]);
      const planning = ((planRes.data ?? []) as { id: string; payload?: { task?: string } | null }[])
        .some((j) => j.payload?.task === "plan_storyboard");
      return { active: count ?? 0, planning };
    },
    ["jobs"], [project?.id], 400, 0, { minIntervalMs: 2500 }
  );
  const { data: episodes } = useLiveQuery(
    () => (project ? loadEpisodes(project.id) : Promise.resolve([] as Episode[])),
    ["episodes"], [project?.id]);

  const base = project && episode ? `/project/${project.id}/ep/${episode.id}` : null;
  // Film and music videos have exactly one auto-created MAIN episode — it's an
  // implementation detail, not something to switch between. Only a series (or
  // anything that really grew a second episode) gets the episode switcher.
  const showEpisodes = !!project && (project.medium === "series" || (episodes?.length ?? 0) > 1);

  const goEpisode = async (ep: Episode) => {
    setMenu(null);
    nav(`/project/${project!.id}/ep/${ep.id}/${view === "projects" ? "storyboard" : view}`);
  };

  // WHICH MODE IS ON SCREEN. Chat and Edit are the two ways to work on an
  // episode; every other view (projects, workflows) is studio-wide and
  // shows neither as chosen. The mode is read off the route, never stored: a
  // link, a reload and the back button all agree with it.
  const mode: "chat" | "edit" | null =
    view === "timeline" ? "edit"
      : view === "storyboard" || view === "bible" || view === "library" || view === "watch"
        || view === "render" || view === "guide" ? "chat"
      : null;
  // Chat mode keeps the tab you were on; from anywhere else it opens the
  // storyboard, which is what the conversation is about.
  const chatHref = base ? `${base}/${mode === "chat" ? view : "storyboard"}` : null;
  const editHref = base ? `${base}/timeline` : null;
  const activeN = (data?.active ?? 0) + downloads.length;

  return (
    <header className="ws-top qs-top">
      {/* The identity cluster is the only part that carries user-supplied text,
          so it is the only part allowed to shrink. */}
      <div className={"ws-top-left qs-top-left" + (showEpisodes && episode && view !== "home" ? " qs-has-ep" : "")}>
        {mode === "edit" && chatHref && (
          <button type="button" className="qs-phone-back" aria-label="Back to episode"
                  onClick={() => nav(chatHref)}>
            <ChevronLeft size={20} />
          </button>
        )}
        <Link to="/" className="ws-mark" title="Qamba Studio — all projects" aria-label="Qamba Studio home">
          <img src="/logo/mark.png" alt="" />
        </Link>
        {(!project || view === "home") && <span className="qs-wordmark">Qamba Studio</span>}

        {/* THE PROJECT NAME IS A LINK HOME. The project's own page (its
            episodes, cast and the next-episode composer) is where it is
            switched, set up and shared; in the bar it is a breadcrumb. */}
        {project && view !== "home" && (
          <Link to={`/project/${project.id}`} className="qs-crumb qs-projcrumb" title={`${project.title} — project home`}>
            <span className="t">{project.title}</span>
          </Link>
        )}

        {showEpisodes && episode && view !== "home" && (
          <>
            <span className="qs-slash" aria-hidden>/</span>
            <div style={{ position: "relative", minWidth: 0, flex: "0 1 auto" }}>
              <button className="qs-crumb strong"
                      title={`${episode.code}${episode.title ? ` · ${episode.title}` : ""} — switch episode`}
                      aria-haspopup="menu" aria-expanded={menu === "episode"}
                      onClick={() => setMenu((m) => (m === "episode" ? null : "episode"))}>
                <span className="t">{episode.title || episode.code}</span>
                <ChevronDown size={14} aria-hidden />
              </button>
              <Menu open={menu === "episode"} onClose={() => setMenu(null)} width={280}>
                <div className="ws-menu-label">Episodes</div>
                {(episodes ?? []).map((ep) => (
                  <button key={ep.id} className={"ws-menu-row" + (ep.id === episode.id ? " on" : "")}
                          onClick={() => goEpisode(ep)}>
                    <span className="ep-badge mono">{ep.code}</span>
                    <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {ep.title || `Episode ${ep.code}`}
                    </span>
                    {ep.id === episode.id && <Check size={14} style={{ color: "var(--acc)", flex: "none" }} />}
                  </button>
                ))}
                {project?.medium === "series" && role.canEdit && (
                  <>
                    <div className="ws-menu-sep" />
                    <button
                      className="ws-menu-row"
                      onClick={async () => {
                        setMenu(null);
                        const nextNum = (episodes?.length ?? 0) + 1;
                        const code = `EP${String(nextNum).padStart(2, "0")}`;
                        const newEp = await createEpisode(project.id, code, `Episode ${nextNum}`);
                        nav(`/project/${project.id}/ep/${newEp.id}/storyboard`);
                      }}
                    >
                      <Plus size={14} />New episode
                    </button>
                  </>
                )}
              </Menu>
            </div>
          </>
        )}

        {/* A shared project says so, permanently. Read-only that is only
            discovered by pressing a button is the failure this replaces. */}
        {role.isShared && (
          <span className={"ws-rolechip" + (role.canEdit ? " editor" : "")}
                title={role.canEdit
                  ? "Shared with you as an editor — you can change the storyboard and queue renders"
                  : "Shared with you as a viewer — read-only"}>
            {role.canEdit ? <Pencil size={12} /> : <Eye size={12} />}
            {role.canEdit ? "Editor" : "Viewer"}
          </span>
        )}
      </div>

      {/* THE MODE SWITCH. Two ways to work on the same episode: talk to the
          director and watch the storyboard fill in (Chat), or cut it on a
          timeline (Edit). Rendered only inside an episode — on the projects
          page there is nothing for either to act on. */}
      {isProjectSelected && view !== "home" && chatHref && editHref && (
        <div className="qs-mode" role="group" aria-label="Mode">
          <button className={mode === "chat" ? "on" : ""} aria-pressed={mode === "chat"}
                  onClick={() => nav(chatHref)}>
            <ChatGlyph /><span className="lbl">Chat</span>
          </button>
          <button className={mode === "edit" ? "on" : ""} aria-pressed={mode === "edit"}
                  onClick={() => nav(editHref)}>
            <EditGlyph /><span className="lbl">Edit</span>
          </button>
        </div>
      )}

      <div className="ws-top-right qs-top-right">
        {project && data?.planning && (
          <button className="qs-chip busy"
                  title="Storyboard is planning. Open the guide to watch it fill in."
                  onClick={() => ws.openModal({ kind: "wizard", projectId: project.id })}>
            <Loader2 size={14} className="ns-spin" aria-hidden />
            <span className="lbl">Planning…</span>
          </button>
        )}

        {/* ACTIVITY is the queue and the inbox. One chip says whether anything
            is rendering and opens everything that is: the jobs on this
            computer, weight downloads, and what needs your eye. The dot is
            green when idle, the accent while busy. */}
        <button className={"qs-chip" + (activeN ? " busy" : "") + (ws.queueOpen ? " on" : "")}
                title="Activity: what is rendering, waiting and finished"
                aria-expanded={ws.queueOpen}
                onClick={() => ws.toggle("queueOpen")}>
          <ActivityGlyph />
          <span className="lbl num">
            Activity{activeN ? `, ${activeN} ${data?.active ? "rendering" : "downloading"}` : ""}
          </span>
          <span className={"dot" + (activeN ? " live" : "")} aria-hidden />
        </button>

        {/* Export is Edit mode's one primary action (Render settings, then the
            render). TimelineView owns the dialog and listens for this. */}
        {mode === "edit" && (
          <button className="qs-export"
                  onClick={() => window.dispatchEvent(new CustomEvent("qamba:open-render"))}>
            <ExportGlyph />Export
          </button>
        )}

        <StudioMenu projectId={project?.id ?? null} />
      </div>
    </header>
  );
}
