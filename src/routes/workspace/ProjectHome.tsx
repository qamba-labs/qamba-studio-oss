// THE PROJECT'S OWN PAGE (the design's "Main" board). A project is more than
// its newest episode: it is the episodes, the cast and places every episode
// shares, and the next thing to make. So this page is a sidebar that holds all
// of that (switch project, episodes, cast and world, library, and where you
// left off) beside one composer that starts the next episode with the
// director, which already knows the series.
//
// Reads only: everything it shows is a query over rows the episode views
// already own. Starting an episode is the wizard's job; this page hands it the
// sentence, the attachments and the picks so nothing is typed twice.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  ArrowUp, Check, ChevronDown, Clock, FileText, Film, Loader2, MessageSquare, Mic, Music, Plus, X,
} from "lucide-react";
import AspectGlyph from "../../components/ui/AspectGlyph";
import Dropdown from "../../components/ui/Dropdown";
import { PickChip, VideoModelChip, useDictation } from "../../components/shell/ProjectsView";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useProjectRole } from "../../hooks/useProjectRole";
import { supabase, mediaUrl } from "../../lib/supabase";
import { loadEpisodes, loadProjects, createEpisode } from "../../lib/db/projects";
import { loadBible, loadBibleAssets } from "../../lib/db/director";
import { beatImageId } from "../../lib/panelSpec";
import { resolveDefaults, saveProjectSettings, type ProjectSettings } from "../../lib/projectSettings";
import { ratioOf } from "../../lib/resolution";
import { uploadKindOf, uploadToProject } from "../../lib/importVideo";
import type { Beat, BibleEntry, Episode, Project } from "../../lib/db/types";
import "../../styles/qs-pages.css";
import "../../styles/qs-phome.css";

const MEDIUM_NAME: Record<string, string> = { series: "Series", film: "Film", music_video: "Music video" };
const NUMBER_WORD = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen",
  "nineteen", "twenty"];
const LENGTHS = [
  { id: "60", label: "About 1 minute" }, { id: "180", label: "About 3 minutes" },
  { id: "300", label: "About 5 minutes" }, { id: "600", label: "About 10 minutes" },
] as const;
const FRAMES = [
  { id: "16:9", label: "Widescreen" }, { id: "9:16", label: "Vertical" }, { id: "1:1", label: "Square" },
  { id: "2.39:1", label: "Cinemascope" },
] as const;

interface EpisodeRow {
  ep: Episode;
  sbId: string | null;
  updatedAt: string;
  durationMs: number;
  shots: number;
  rendered: number;
  thumb: string | null;
}
interface CastCard { entry: BibleEntry; thumb: string | null }
interface HomeData {
  episodes: EpisodeRow[];
  cast: CastCard[];
  counts: { character: number; environment: number; prop: number };
  cover: string | null;
}

const fmt = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** One loader, a fixed number of round trips however many episodes there are. */
async function loadHome(project: Project): Promise<HomeData> {
  const pid = project.id;
  const [eps, bible] = await Promise.all([loadEpisodes(pid), loadBible(pid, { committedOnly: true })]);
  const epIds = eps.map((e) => e.id);
  const { data: sbRows } = epIds.length
    ? await supabase.from("storyboards").select("id,episode_id,version,updated_at").in("episode_id", epIds)
    : { data: [] as { id: string; episode_id: string; version: number; updated_at: string }[] };
  // The newest version is the episode: a re-plan inserts max+1 and keeps the rest.
  const latest = new Map<string, { id: string; updated_at: string; version: number }>();
  for (const sb of (sbRows ?? []) as { id: string; episode_id: string; version: number; updated_at: string }[]) {
    const cur = latest.get(sb.episode_id);
    if (!cur || sb.version > cur.version) latest.set(sb.episode_id, sb);
  }
  const sbIds = [...latest.values()].map((s) => s.id);
  const people = bible.filter((b) => !(b.doc as { variant_of?: string }).variant_of
    && (b.kind === "character" || b.kind === "environment" || b.kind === "prop"));
  const [blocksR, scenesR, sheetLinks] = await Promise.all([
    sbIds.length
      ? supabase.from("generation_blocks").select("storyboard_id,t_end_ms,beat_ids,active_take_id").in("storyboard_id", sbIds)
      : Promise.resolve({ data: [] }),
    sbIds.length
      ? supabase.from("scenes").select("id,storyboard_id,idx").in("storyboard_id", sbIds).order("idx")
      : Promise.resolve({ data: [] }),
    loadBibleAssets(people.map((p) => p.id)),
  ]);
  type BlockRow = { storyboard_id: string; t_end_ms: number; beat_ids: string[] | null; active_take_id: string | null };
  const blocks = (blocksR.data ?? []) as BlockRow[];
  const firstScene = new Map<string, string>();
  for (const s of (scenesR.data ?? []) as { id: string; storyboard_id: string; idx: number }[]) {
    if (!firstScene.has(s.storyboard_id)) firstScene.set(s.storyboard_id, s.id);
  }
  const sceneIds = [...firstScene.values()];
  const { data: beatRows } = sceneIds.length
    ? await supabase.from("beats").select("id,scene_id,idx,meta").in("scene_id", sceneIds).order("idx")
    : { data: [] };
  const sceneThumb = new Map<string, string>();
  for (const b of (beatRows ?? []) as Beat[]) {
    if (sceneThumb.has(b.scene_id)) continue;
    const pick = beatImageId(b);
    if (pick.id) sceneThumb.set(b.scene_id, pick.id);
  }
  // A person is shown by their face, a place by its master plate, a prop by
  // its reference: the picture each kind's sheet leads with. Archived sheets
  // (slot >= 90) are withdrawn, not candidates.
  const leadRole: Record<string, string[]> = {
    character: ["face", "turnaround", "full_body", "ref"],
    environment: ["master", "alt_angle", "ref"],
    prop: ["ref", "master"],
  };
  const sheetFor = new Map<string, string>();
  for (const p of people) {
    const mine = sheetLinks.filter((l) => l.entry_id === p.id && l.slot < 90);
    const roles = leadRole[p.kind] ?? ["ref"];
    const hit = roles.map((r) => mine.find((l) => l.role === r)).find(Boolean) ?? mine[0];
    if (hit) sheetFor.set(p.id, hit.asset_id);
  }
  const assetIds = [...new Set([...sceneThumb.values(), ...sheetFor.values(),
    ...(project.cover_asset_id ? [project.cover_asset_id] : [])])];
  const { data: assetRows } = assetIds.length
    ? await supabase.from("assets").select("id,b2_key,kind").in("id", assetIds)
    : { data: [] };
  const url = new Map<string, string>();
  for (const a of (assetRows ?? []) as { id: string; b2_key: string; kind: string }[]) {
    if (a.kind === "image" || a.kind === "frame") { const u = mediaUrl(a.b2_key); if (u) url.set(a.id, u); }
  }

  const episodes: EpisodeRow[] = eps.map((ep) => {
    const sb = latest.get(ep.id) ?? null;
    const mine = sb ? blocks.filter((b) => b.storyboard_id === sb.id) : [];
    const shots = mine.reduce((n, b) => n + (b.beat_ids?.length ?? 1), 0);
    const rendered = mine.filter((b) => b.active_take_id).reduce((n, b) => n + (b.beat_ids?.length ?? 1), 0);
    const scene = sb ? firstScene.get(sb.id) : undefined;
    const thumbId = scene ? sceneThumb.get(scene) : undefined;
    return {
      ep, sbId: sb?.id ?? null, updatedAt: sb?.updated_at ?? ep.created_at,
      durationMs: mine.reduce((m, b) => Math.max(m, b.t_end_ms ?? 0), 0),
      shots, rendered, thumb: thumbId ? url.get(thumbId) ?? null : null,
    };
  });
  const order = { character: 0, environment: 1, prop: 2 } as Record<string, number>;
  const cast = people
    .map((entry) => ({ entry, thumb: sheetFor.has(entry.id) ? url.get(sheetFor.get(entry.id)!) ?? null : null }))
    .sort((a, b) => (order[a.entry.kind] - order[b.entry.kind]) || Number(!a.thumb) - Number(!b.thumb));
  return {
    episodes,
    cast,
    counts: {
      character: people.filter((p) => p.kind === "character").length,
      environment: people.filter((p) => p.kind === "environment").length,
      prop: people.filter((p) => p.kind === "prop").length,
    },
    cover: (project.cover_asset_id && url.get(project.cover_asset_id))
      || episodes.find((e) => e.thumb)?.thumb || cast.find((c) => c.thumb)?.thumb || null,
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export default function ProjectHome({ project }: { project: Project }) {
  const nav = useNavigate();
  const ws = useWorkspaceStore();
  const role = useProjectRole(project.id);
  const canEdit = !role.isShared || role.canEdit;
  const { data, loading } = useLiveQuery(
    () => loadHome(project),
    ["episodes", "storyboards", "generation_blocks", "scenes", "beats", "bible_entries", "bible_assets"],
    [project.id, project.cover_asset_id], 400);

  const series = project.medium === "series";
  const eps = data?.episodes ?? [];
  const nextN = eps.length + 1;
  // The episode you were last in: the newest storyboard write wins.
  const recent = useMemo(
    () => [...eps].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null, [eps]);
  const main = recent ?? null;
  const hasPlan = eps.some((e) => e.sbId);
  const episodeHref = (row: EpisodeRow, view = "storyboard") => `/project/${project.id}/ep/${row.ep.id}/${view}`;

  const heading = series
    ? `What happens in episode ${NUMBER_WORD[nextN] ?? nextN}?`
    : hasPlan ? "What would you change?" : "What are you making?";
  const castLabel = series ? "The director already knows your series" : "The director already knows your story";

  return (
    <div className="qs-home qs-phome">
      <nav className="qs-ph-side" aria-label="Project">
        <ProjectSwitcher project={project} cover={data?.cover ?? null} />

        <div className="qs-ph-group">
          <div className="qs-ph-label">{series ? "Episodes" : MEDIUM_NAME[project.medium] ?? "Project"}</div>
          {series && canEdit && (
            <button type="button" className="qs-ph-row on" aria-current="page"
                    onClick={() => document.querySelector<HTMLTextAreaElement>(".qs-phome .qs-hm-input")?.focus()}>
              <Plus size={16} aria-hidden="true" /><span className="t strong">New episode</span>
            </button>
          )}
          {loading && !data && <div className="qs-ph-row muted"><Loader2 size={14} className="ns-spin" />Loading…</div>}
          {eps.map((row) => (
            <button type="button" key={row.ep.id} className="qs-ph-row" onClick={() => nav(episodeHref(row))}>
              {row.thumb ? <img className="ico" src={row.thumb} alt="" /> : <span className="ico ph" aria-hidden="true"><Film size={11} /></span>}
              <span className="t">{series ? row.ep.title || `Episode ${row.ep.idx + 1}` : project.title}</span>
              <span className="meta num">{row.rendered > 0 ? fmt(row.durationMs) : row.sbId ? "Draft" : "Empty"}</span>
            </button>
          ))}
        </div>

        <div className="qs-ph-group">
          <div className="qs-ph-label">{series ? "Series" : "Story"}</div>
          <button type="button" className="qs-ph-row" disabled={!main}
                  onClick={() => main && nav(episodeHref(main, "bible"))}>
            <svg className="glyph" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="6" cy="5.5" r="2.3" /><path d="M2 13c.4-2.3 2-3.5 4-3.5s3.6 1.2 4 3.5M11 3.6a2.2 2.2 0 0 1 0 4M12.2 10c1 .5 1.6 1.5 1.8 3" /></svg>
            <span className="t">Cast and world</span>
            {!!data && <span className="meta num">{data.cast.length}</span>}
          </button>
          <button type="button" className="qs-ph-row" disabled={!main}
                  onClick={() => main && nav(episodeHref(main, "library"))}>
            <svg className="glyph" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M2.5 3.5h11v9h-11z" /><path d="M2.5 10.5l3-3 3 3 2-2 3 3" /></svg>
            <span className="t">Library</span>
          </button>
        </div>

        <span className="qs-ph-flex" />
        {recent && (
          <button type="button" className="qs-ph-resume" onClick={() => nav(episodeHref(recent))}>
            {recent.thumb
              ? <img src={recent.thumb} alt="" />
              : <span className="ph" aria-hidden="true"><Film size={20} /></span>}
            <span className="body">
              <span className="k">Pick up where you left off</span>
              <span className="t">{series ? recent.ep.title || `Episode ${recent.ep.idx + 1}` : project.title}</span>
              <span className="pbar" aria-hidden="true">
                <i style={{ width: `${recent.shots ? Math.round((recent.rendered / recent.shots) * 100) : 0}%` }} />
              </span>
              <span className="s num">
                {recent.shots
                  ? `${recent.rendered} of ${plural(recent.shots, "shot", "shots")} rendered`
                  : recent.sbId ? "Planned, nothing rendered yet" : "Not planned yet"}
              </span>
            </span>
          </button>
        )}
      </nav>

      <main className="qs-ph-main">
        <div className="qs-hm-hero qs-ph-hero">
          <h1 className="qs-hm-h1">{heading}</h1>
          {canEdit
            ? <EpisodeComposer project={project} cast={data?.cast ?? []} series={series}
                               hasPlan={hasPlan} recent={recent} episodeCount={eps.length} />
            : <p className="qs-hm-hint">You can watch and comment on this project. Only its editors can plan episodes.</p>}

          {!!data && data.cast.length > 0 && (
            <section className="qs-ph-cast" aria-label="What carries over">
              <div className="head">
                <h2>{castLabel}</h2>
                <span className="c">
                  {[plural(data.counts.character, "character", "characters"),
                    plural(data.counts.environment, "place", "places"),
                    plural(data.counts.prop, "prop", "props")].join(", ")}
                </span>
                <span className="qs-ph-flex" />
                {main && <button type="button" className="lnk" onClick={() => nav(episodeHref(main, "bible"))}>Open cast and world</button>}
              </div>
              <div className="strip">
                {data.cast.slice(0, 8).map(({ entry, thumb }) => (
                  <figure key={entry.id} className={entry.kind === "character" ? "sq" : "wide"}
                          title={entry.summary ?? entry.name}>
                    {thumb ? <img src={thumb} alt="" loading="lazy" /> : <span className="ph" aria-hidden="true">{entry.name.slice(0, 1)}</span>}
                    <figcaption>{entry.name}</figcaption>
                  </figure>
                ))}
              </div>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}

/** The sidebar's project chip: which project this is, and the way to any
 *  other one, plus the project-level settings that used to sit in the bar. */
function ProjectSwitcher({ project, cover }: { project: Project; cover: string | null }) {
  const nav = useNavigate();
  const ws = useWorkspaceStore();
  const { data: projects } = useLiveQuery(() => loadProjects(), ["projects"], []);
  const sub = [MEDIUM_NAME[project.medium] ?? project.medium, project.style].filter(Boolean).join(", ");
  return (
    <Dropdown width={300} className="qs-ph-switchwrap"
      trigger={({ toggle, open }) => (
        <button type="button" className="qs-ph-switch" aria-expanded={open} onClick={toggle}
                title={`${project.title} — switch project, project settings`}>
          {cover ? <img src={cover} alt="" /> : <span className="ph" aria-hidden="true">{project.title.slice(0, 1).toUpperCase()}</span>}
          <span className="body"><span className="t">{project.title}</span><span className="s">{sub}</span></span>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      )}>
      {(close) => (
        <div role="menu">
          <div className="ws-menu-label">Projects</div>
          {(projects ?? []).map((p) => (
            <button key={p.id} type="button" role="menuitem"
                    className={"ws-menu-row" + (p.id === project.id ? " on" : "")}
                    onClick={() => { close(); nav(`/project/${p.id}`); }}>
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.title}</span>
              <span className="qs-kind">{MEDIUM_NAME[p.medium] ?? p.medium}</span>
              {p.id === project.id && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
          {!projects && <div className="ws-menu-empty"><Loader2 size={13} className="ns-spin" /> Loading…</div>}
          <div className="ws-menu-sep" />
          <button type="button" role="menuitem" className="ws-menu-row"
                  onClick={() => { close(); ws.openModal({ kind: "projectSettings", projectId: project.id }); }}>
            Project settings
          </button>
          <div className="ws-menu-sep" />
          <button type="button" role="menuitem" className="ws-menu-row" onClick={() => { close(); nav("/"); }}>
            <Plus size={14} aria-hidden="true" />New project
          </button>
        </div>
      )}
    </Dropdown>
  );
}

interface Attached { file: File; url: string | null }

/** The composer for the next episode. A series plans into a NEW episode; a
 *  film plans its one episode, or — once it has a plan — hands the sentence to
 *  the director in that episode's chat, where changes are made. */
function EpisodeComposer({ project, cast, series, hasPlan, recent, episodeCount }: {
  project: Project; cast: CastCard[]; series: boolean; hasPlan: boolean;
  recent: EpisodeRow | null; episodeCount: number;
}) {
  const nav = useNavigate();
  const ws = useWorkspaceStore();
  const settings = (project.settings ?? {}) as ProjectSettings;
  const defaults = useMemo(() => resolveDefaults(settings), [project.settings]);  // eslint-disable-line react-hooks/exhaustive-deps
  const [text, setText] = useState("");
  const [length, setLength] = useState<string>(series ? "180" : "180");
  const [frame, setFrame] = useState<string>(
    (settings as { aspect?: string }).aspect || project.aspect || "16:9");
  const [model, setModel] = useState<string>(defaults.video_model);
  const [attached, setAttached] = useState<Attached[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement | null>(null);
  const pick = useRef<HTMLInputElement | null>(null);
  const dict = useDictation((t) => setText((d) => (d ? d.replace(/\s*$/, " ") : "") + t));
  useEffect(() => { setModel(defaults.video_model); }, [defaults.video_model]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);
  useEffect(() => () => attached.forEach((a) => a.url && URL.revokeObjectURL(a.url)), []);  // eslint-disable-line react-hooks/exhaustive-deps

  // Whoever the sentence names, the director already has a sheet for: say so,
  // so it reads as continuity rather than as a request to invent them again.
  const mentioned = useMemo(() => {
    const low = ` ${text.toLowerCase()} `;
    return cast.filter(({ entry }) => {
      const n = entry.name.toLowerCase().trim();
      if (n.length < 3) return false;
      return new RegExp(`[^a-z0-9]${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^a-z0-9]`).test(low);
    }).slice(0, 6);
  }, [text, cast]);

  const attach = (list: FileList | null) => {
    const files = list ? Array.from(list).filter((f) => uploadKindOf(f)) : [];
    if (!files.length) return;
    setAttached((cur) => [...cur, ...files.map((file) => ({
      file, url: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
    }))]);
  };

  const pickModel = (id: string) => {
    setModel(id);
    // The pick is the project's default from here on, which is what the
    // wizard and every render read — a chip that changed only this plan
    // would be overruled by the project the moment the plan queued.
    void saveProjectSettings(project.id, { video_model: id }).catch(() => {});
  };

  const go = async (start?: "script" | "song" | "talk") => {
    if (busy) return;
    const t = text.trim();
    if (!start && !t && !attached.length) { box.current?.focus(); return; }
    setErr(null);
    try {
      let seedAssets: string[] = [];
      let names = "";
      if (attached.length) {
        setBusy(`Copying ${attached.length === 1 ? "1 file" : `${attached.length} files`}…`);
        const up = await uploadToProject(project.id, attached.map((a) => a.file), "ref",
          (d, n) => setBusy(`Copying ${Math.min(n, Math.floor(d) + 1)} of ${n}…`));
        seedAssets = up.map((u) => u.id);
        names = up.map((u) => u.name).join(", ");
      }
      const tail = names ? `\n\nI added ${seedAssets.length === 1 ? "a reference" : `${seedAssets.length} references`} to the project library: ${names}.` : "";
      // A film that already has a plan changes in its own chat: the wizard
      // plans from nothing, and this is a change to what exists.
      if (!series && hasPlan && recent && !start) {
        nav(`/project/${project.id}/ep/${recent.ep.id}/storyboard`);
        ws.askDirector?.((t + tail).trim());
        setText(""); setAttached([]); setBusy(null);
        return;
      }
      if (series) {
        setBusy("Opening a new episode…");
        const n = episodeCount + 1;
        const ep = await createEpisode(project.id, `EP${String(n).padStart(2, "0")}`, `Episode ${n}`);
        nav(`/project/${project.id}/ep/${ep.id}/storyboard`);
      } else if (recent) {
        nav(`/project/${project.id}/ep/${recent.ep.id}/storyboard`);
      }
      ws.openModal({
        kind: "wizard", projectId: project.id,
        ...(t || tail ? { seed: (t + tail).trim() } : {}),
        ...(seedAssets.length ? { seedAssets } : {}),
        ...(start ? { start } : {}),
        lengthSec: Number(length), aspect: frame, model,
      } as Parameters<typeof ws.openModal>[0]);
      setText(""); setAttached([]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const action = series ? "Plan the episode"
    : hasPlan ? "Ask the director"
    : project.medium === "music_video" ? "Plan the video" : "Plan the film";

  return (
    <>
      <input ref={pick} type="file" multiple hidden accept="image/*,audio/*,video/*"
             onChange={(e) => { attach(e.target.files); e.target.value = ""; }} />
      <div className="qs-hm-composer"
           onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); e.stopPropagation(); } }}
           onDrop={(e) => {
             if (!e.dataTransfer.files.length) return;
             e.preventDefault(); e.stopPropagation(); attach(e.dataTransfer.files);
           }}>
        <textarea ref={box} className="qs-hm-input" value={text} rows={3}
          aria-label={series ? "What happens in the next episode" : "What you want to change"}
          placeholder={series
            ? "What happens next? Who is in it, and where does it go?"
            : hasPlan ? "Tell the director what to change." : "Describe it in a sentence or two. Who is it about, and what does it look like?"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void go(); } }} />
        {(mentioned.length > 0 || attached.length > 0) && (
          <div className="qs-ph-mentions" aria-label="In this episode">
            {mentioned.map(({ entry, thumb }) => (
              <span key={entry.id} className="qs-ph-mention" title={`${entry.name} is already in the cast and world`}>
                {thumb ? <img src={thumb} alt="" /> : <span className="ph" aria-hidden="true">{entry.name.slice(0, 1)}</span>}
                {entry.name}
              </span>
            ))}
            {attached.map((a, i) => (
              <span key={`f${i}`} className="qs-ph-mention file">
                {a.url ? <img src={a.url} alt="" />
                  : <span className="ph" aria-hidden="true">{a.file.type.startsWith("audio") ? <Music size={13} /> : <Film size={13} />}</span>}
                <span className="n">{a.file.name}</span>
                <button type="button" aria-label={`Remove ${a.file.name}`}
                        onClick={() => setAttached((cur) => cur.filter((_, j) => j !== i))}><X size={13} /></button>
              </span>
            ))}
          </div>
        )}
        <div className="qs-hm-bar">
          <button type="button" className="qs-hm-sq" aria-label="Add a reference"
                  title="Attach pictures, sound or video for the director" onClick={() => pick.current?.click()}>
            <Plus size={16} />
          </button>
          {!(!series && hasPlan) && (
            <PickChip label={LENGTHS.find((l) => l.id === length)?.label ?? `${length}s`}
                      icon={<Clock size={14} aria-hidden="true" />}
                      value={length as typeof LENGTHS[number]["id"]}
                      title="How long the episode runs" options={LENGTHS.map((l) => ({ id: l.id, label: l.label }))}
                      onPick={setLength} />
          )}
          {!(!series && hasPlan) && (
            <span className="qs-hm-wide">
              <PickChip label={FRAMES.find((f) => f.id === frame)?.label ?? frame}
                        icon={<AspectGlyph ratio={ratioOf(frame)} size={14} />}
                        value={frame as typeof FRAMES[number]["id"]}
                        title="The frame of every shot"
                        options={FRAMES.map((f) => ({ id: f.id, label: f.label, sub: f.id, icon: <AspectGlyph ratio={ratioOf(f.id)} size={14} /> }))} onPick={setFrame} />
            </span>
          )}
          <span className="qs-hm-wide"><VideoModelChip value={model} onPick={pickModel} /></span>
          <span className="qs-hm-flex" />
          <button type="button" className={"qs-hm-mic" + (dict.listening ? " on" : "")}
                  aria-label={dict.listening ? "Stop dictating" : "Dictate"} aria-pressed={dict.listening}
                  title={dict.listening ? "Stop dictating" : "Dictate"} onClick={dict.toggle}>
            <Mic size={16} />
          </button>
          <button type="button" className="qs-hm-start" disabled={!!busy} onClick={() => void go()}>
            {busy && <Loader2 size={15} className="ns-spin" aria-hidden="true" />}
            <span className="lbl">{busy ?? action}</span>
            {!busy && <ArrowUp size={16} aria-hidden="true" />}
          </button>
        </div>
      </div>
      {(err || dict.err) && <p className="qs-hm-err" role="alert">{err ?? dict.err}</p>}
      {!err && !dict.err && (
        <p className="qs-hm-hint">
          {!series && hasPlan
            ? "The director makes the change in the storyboard and says what it will cost before anything renders."
            : "The director asks a few questions, then drafts the cast, the storyboard and the cut. Nothing renders until you queue it."}
        </p>
      )}
      {!(!series && hasPlan) && (
        <div className="qs-hm-starts">
          <button type="button" className="qs-hm-pill" onClick={() => void go("script")}>
            <FileText size={16} aria-hidden="true" />Paste a script
          </button>
          <button type="button" className="qs-hm-pill" onClick={() => void go("song")}>
            <Music size={16} aria-hidden="true" />Start from a song
          </button>
          <button type="button" className="qs-hm-pill" onClick={() => void go("talk")}>
            <MessageSquare size={16} aria-hidden="true" />Just talk it through
          </button>
        </div>
      )}
    </>
  );
}
