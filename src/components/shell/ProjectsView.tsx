// The Projects page (COSTU-54): browse, find, create, open and manage.
//
// It used to share the screen with the Creative Director column, which on this
// page could only ever say "open a project first" — the director works inside
// a project. That column is gone from here (Workspace.tsx) and the space is the
// grid's. What this page adds instead is what a list of projects is for: FIND
// one (search), and see what was touched last.
import React, { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  AlertTriangle, Clapperboard, Music, Plus, Search, Trash2, Tv, X,
} from "lucide-react";
import { loadProjectCovers, loadProjects, mainEpisode, type ProjectCover } from "../../lib/db/projects";
import type { Project } from "../../lib/db/types";
import { supabase } from "../../lib/supabase";
import { isLocalProject, localStoreFor } from "../../lib/localPlane";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import "../../styles/redesign.css";

type Sort = "recent" | "name";

interface Stats { kept: number; total: number; episodes: number }

/** Episode and block counts for one project. A project's rows are a file on
 *  this machine, so they are read from its store. */
function localStats(pid: string): Stats | null {
  const st = localStoreFor(pid);
  if (!st) return null;
  const blocks = st.rows("generation_blocks") as { status?: string }[];
  return {
    episodes: st.rows("episodes").length,
    total: blocks.length,
    kept: blocks.filter((b) => b.status === "generated").length,
  };
}

const rtf = typeof Intl !== "undefined" && "RelativeTimeFormat" in Intl
  ? new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }) : null;

/** "edited 3 hours ago" — from the row's own updated_at, never invented. */
export function editedAgo(iso: string | null | undefined, now = Date.now()): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const s = Math.round((t - now) / 1000);
  const abs = Math.abs(s);
  const [n, unit]: [number, Intl.RelativeTimeFormatUnit] =
    abs < 60 ? [s, "second"] : abs < 3600 ? [Math.round(s / 60), "minute"]
    : abs < 86400 ? [Math.round(s / 3600), "hour"] : abs < 86400 * 30 ? [Math.round(s / 86400), "day"]
    : abs < 86400 * 365 ? [Math.round(s / (86400 * 30)), "month"] : [Math.round(s / (86400 * 365)), "year"];
  if (abs < 45) return "edited just now";
  return rtf ? `edited ${rtf.format(n, unit)}` : `edited ${new Date(t).toLocaleDateString()}`;
}

export function ProjectsView() {
  const nav = useNavigate();
  const ws = useWorkspaceStore();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("recent");
  const searchRef = useRef<HTMLInputElement | null>(null);

  const { data, loading, error, reload } = useLiveQuery(
    async () => {
      // Covers, blocks, storyboards and episodes are mutually independent —
      // this was five sequential rounds on the screen you land on.
      const [projects, { data: blocks }, { data: sbs }, { data: eps }] = await Promise.all([
        loadProjects(),
        supabase.from("generation_blocks").select("id,status,storyboard_id"),
        supabase.from("storyboards").select("id,episode_id"),
        supabase.from("episodes").select("id,project_id,code,title,status"),
      ]);
      const cover = await loadProjectCovers(projects.map((p) => p.id));
      const sbEp = new Map((sbs ?? []).map((s) => [s.id, s.episode_id]));
      const epProj = new Map((eps ?? []).map((e) => [e.id, e.project_id]));
      const stats = new Map<string, Stats>();
      const at = (pid: string) => {
        const s = stats.get(pid) ?? { kept: 0, total: 0, episodes: 0 };
        stats.set(pid, s);
        return s;
      };
      for (const b of blocks ?? []) {
        const pid = epProj.get(sbEp.get(b.storyboard_id) ?? "") as string | undefined;
        if (!pid) continue;
        const s = at(pid);
        s.total++; if (b.status === "generated") s.kept++;
      }
      for (const e of eps ?? []) if (e.project_id) at(e.project_id).episodes++;
      for (const p of projects) {
        if (!isLocalProject(p.id)) continue;
        const ls = localStats(p.id);
        if (ls) stats.set(p.id, ls);
      }
      return { projects, cover, stats };
    },
    ["projects", "assets", "generation_blocks"], []
  );

  const all = data?.projects ?? [];
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = all.filter((p) => {
      if (!q) return true;
      return [p.title, p.logline, p.style, p.medium].some((f) => (f ?? "").toLowerCase().includes(q));
    });
    return [...list].sort((a, b) => sort === "name"
      ? a.title.localeCompare(b.title)
      : Date.parse(b.updated_at ?? "") - Date.parse(a.updated_at ?? ""));
  }, [all, query, sort]);

  const openProj = async (p: Project) => {
    const ep = await mainEpisode(p.id);
    nav(ep ? `/project/${p.id}/ep/${ep.id}/timeline` : `/project/${p.id}`);
  };

  return (
    <div className="pj">
      <div className="pj-head">
        <div className="pj-title">
          <h1 className="ws-h1">Projects</h1>
          {!!all.length && <span className="ws-mlabel">{all.length} total</span>}
        </div>
        <button className="ws-primary" onClick={() => ws.openModal({ kind: "newProject" })}>
          <Plus size={14} /> New project
        </button>
      </div>

      {!!all.length && (
        <div className="pj-tools" role="search">
          <label className="pj-search">
            <Search size={14} aria-hidden="true" />
            <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)}
                   placeholder="Search by title, logline or style"
                   aria-label="Search projects"
                   onKeyDown={(e) => { if (e.key === "Escape" && query) { e.stopPropagation(); setQuery(""); } }} />
            {query && (
              <button type="button" aria-label="Clear search" onClick={() => { setQuery(""); searchRef.current?.focus(); }}>
                <X size={13} />
              </button>
            )}
          </label>
          <label className="pj-sort">
            <span className="ws-mlabel">Sort</span>
            <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort projects">
              <option value="recent">Recently edited</option>
              <option value="name">Name</option>
            </select>
          </label>
        </div>
      )}

      {error && !all.length && (
        <div className="pj-state err" role="alert">
          <AlertTriangle size={16} />
          <span>Couldn't load projects — {error.message}</span>
          <button className="ws-ghost" onClick={reload}>Try again</button>
        </div>
      )}
      {/* Skeleton cards in the grid's own shape, so nothing jumps when the
          projects land — a one-line "Loading…" reflowed the whole page. */}
      {loading && !all.length && !error && (
        <ul className="pj-grid" aria-busy="true" aria-label="Loading projects">
          {Array.from({ length: 6 }, (_, i) => (
            <li key={i} className="pj-card pj-skel" aria-hidden="true">
              <span className="pj-cover" />
              <span className="pj-body">
                <i style={{ width: "58%" }} /><i style={{ width: "36%" }} /><i style={{ width: "82%" }} />
              </span>
            </li>
          ))}
          <li className="ws-sr-only" aria-live="polite">Loading projects…</li>
        </ul>
      )}
      {!loading && !error && !all.length && (
        <div className="pj-empty">
          <Clapperboard size={22} aria-hidden="true" />
          <div className="t">No projects yet</div>
          <div className="d">A project holds one film, series or music video — its episodes, cast, storyboard and cuts.</div>
          <button className="ws-primary" onClick={() => ws.openModal({ kind: "newProject" })}>
            <Plus size={14} /> Create your first project
          </button>
        </div>
      )}
      {!!all.length && !shown.length && (
        <div className="pj-state">
          No project matches{query ? ` “${query.trim()}”` : ""}.
          <button className="ws-ghost" onClick={() => setQuery("")}>Show all</button>
        </div>
      )}

      <ul className="pj-grid" aria-label="Projects">
        {shown.map((p) => {
          const cover = data?.cover.get(p.id);
          const st = data?.stats.get(p.id);
          const ago = editedAgo(p.updated_at);
          const eps = st?.episodes ?? 0;
          return (
            <li key={p.id} className="pj-card">
              <button type="button" className="pj-open" onClick={() => void openProj(p)}
                      aria-label={`Open ${p.title}`}>
                <span className="pj-cover">
                  {cover
                    ? <ProjectCoverArt cover={cover} />
                    : p.medium === "music_video" ? <Music size={22} aria-hidden="true" />
                    : p.medium === "series" ? <Tv size={22} aria-hidden="true" />
                    : <Clapperboard size={22} aria-hidden="true" />}
                </span>
                <span className="pj-body">
                  <span className="pj-name">{p.title}</span>
                  <span className="pj-meta">
                    <span className="med">{p.medium.replace("_", " ")}</span>
                    <span aria-hidden="true">·</span>
                    <span>{eps} episode{eps === 1 ? "" : "s"}</span>
                  </span>
                  {p.logline && <span className="pj-log">{p.logline}</span>}
                  <span className="pj-foot mono">
                    {st && st.total > 0
                      ? <><span className="ws-bar" aria-hidden="true"><i style={{ width: `${(st.kept / st.total) * 100}%` }} /></span>
                          <span>{st.kept}/{st.total} blocks generated</span></>
                      : <span>No blocks yet</span>}
                    {ago && <span className="pj-ago">{ago}</span>}
                  </span>
                </span>
              </button>
              <span className="pj-acts">
                <button type="button" className="pj-act danger" title="Delete project" aria-label={`Delete ${p.title}`}
                        onClick={() => ws.openModal({ kind: "deleteProject", projectId: p.id, title: p.title })}>
                  <Trash2 size={13} />
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The picture on a project card.
 *
 * A `<video>` THAT HAS NEVER PLAYED AND NEVER BEEN SEEKED PAINTS NOTHING, and
 * it does not have the courtesy to fail — this was a bare
 * `<video src muted preload="metadata">`, and the grid rendered a black box for
 * every project that HAD a cover while the projects that had none at least drew
 * their medium icon. That is exactly what the home grid showed.
 *
 * Measured rather than assumed, because the obvious reading is wrong twice
 * over. It is not a load failure and it is not thrift: mounting the four covers
 * this studio's data resolves, cold, reports `readyState 4 · buffered 1 · no
 * error` on all four — Chrome fetched every one of those files IN FULL (~20MB
 * for four cards) and then declined to decode a frame for any of them. One such
 * element on its own does paint, which is presumably how this shipped.
 *
 * So the still is what paints. It is the take's own last frame, extracted and
 * registered by the worker at render time (`loadProjectCovers` says where), and
 * as a `poster` it lands at `readyState 0 · buffered 0` — the picture arrives
 * and not one byte of video is fetched. Same four covers, same cold cache: four
 * blank boxes and 20MB before, four frames and 3MB of png after.
 *
 * The take is still mounted, at `preload="none"`, so hovering plays the shot
 * and nothing loads until then. Without a still there is nothing to paint until
 * a frame is decoded, so that one element has to ask for one — `#t=0.1` is a
 * media fragment, i.e. a seek, which is the thing a never-seeked element is
 * missing. (One take of 491 here has no still, so this is the rare path.)
 */
export function ProjectCoverArt({ cover }: { cover: ProjectCover }) {
  const ref = useRef<HTMLVideoElement | null>(null);

  if (!cover.video) {
    return cover.still ? <img src={cover.still} alt="" /> : null;
  }
  return (
    <video
      ref={ref}
      src={cover.still ? cover.video : `${cover.video}#t=0.1`}
      poster={cover.still ?? undefined}
      preload={cover.still ? "none" : "metadata"}
      muted
      loop
      playsInline
      aria-hidden="true"
      onPointerEnter={() => { void ref.current?.play().catch(() => {}); }}
      onPointerLeave={() => {
        const v = ref.current;
        if (!v) return;
        v.pause();
        // Back to the top rather than back to the poster: once playback has
        // begun the poster is gone for good, and frame 0 is the nearest thing
        // to it that does not cost a re-fetch.
        try { v.currentTime = 0; } catch { /* not seekable yet */ }
      }}
    />
  );
}

export default ProjectsView;
