// The projects home: start something new, start from a video you already
// have, or open what you were working on.
//
// THE COMPOSER IS THE FRONT DOOR. One sentence, a look, a frame
// and which video model it renders on; Start creates the project and
// opens the director's interview with that sentence as the first message.
// Everything else on the old create form (logline, presets, frame) is a chip
// here or a setting later.
//
// The projects list below keeps everything the old page did: FIND one
// (search), sort, see what was touched last, and delete from the card.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  AlertTriangle, AlignLeft, ArrowUp, Check, ChevronDown, ChevronRight, Clapperboard, FileText, Film,
  Layers, Loader2, Mic, Music, Palette, Paperclip, Plus, Search, Trash2, Tv, Users, X,
} from "lucide-react";
import AspectGlyph from "../ui/AspectGlyph";
import Dropdown from "../ui/Dropdown";
import TieredModelMenu, { TierIcon, modelGlyph } from "../ui/TieredModelMenu";
import ImportVideoDialog from "../modals/ImportVideoDialog";
import { loadProjectCovers, loadProjects, mainEpisode, createProject, type ProjectCover } from "../../lib/db/projects";
import type { Medium, ModelCatalogRow, Project } from "../../lib/db/types";
import { supabase } from "../../lib/supabase";
import { localStoreFor } from "../../lib/localPlane";
import { loadCatalog } from "../../lib/catalog";
import { tierOf } from "../../lib/localModels";
import { resolveDefaults, STYLE_PRESETS } from "../../lib/projectSettings";
import { ratioOf } from "../../lib/resolution";
import { isVideoFile, titleFromFiles, uploadKindOf, uploadToProject, type UploadedFile } from "../../lib/importVideo";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { useLocalEngine } from "../../hooks/useLocalEngine";
import { useMarkedCatalog } from "../../hooks/useSheetModels";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import "../../styles/redesign.css";
import "../../styles/qs-pages.css";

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

const KINDS: { id: Medium; label: string; desc: string; icon: typeof Film }[] = [
  { id: "film", label: "A film", desc: "One story, start to finish.", icon: Film },
  { id: "series", label: "A series", desc: "Episodes that share a cast and a world.", icon: Layers },
  { id: "music_video", label: "A music video", desc: "Cut to a song you bring or one we write.", icon: Music },
];

const FRAMES: { id: string; label: string }[] = [
  { id: "16:9", label: "Widescreen" },
  { id: "9:16", label: "Vertical" },
  { id: "2.39:1", label: "Anamorphic" },
  { id: "4:3", label: "Classic" },
  { id: "1:1", label: "Square" },
];

/** Starting points. They fill the composer — the description, the look and
 *  the kind — and nothing is created until Start, so each one is an idea to
 *  change, not a copy of someone else's project. */
const EXAMPLES: { title: string; sub: string; image: string; text: string; medium: Medium; preset: string }[] = [
  { title: "The glasshouse", sub: "Anime series, a strange greenhouse", image: "/presets/anime.png",
    medium: "series", preset: "anime",
    text: "Rei finds an old glasshouse in the woods behind her school. Its panes show memories that are not hers, and one of them is of tomorrow." },
  { title: "Night market", sub: "Music video, 3D, rain", image: "/presets/3d.png",
    medium: "music_video", preset: "3d",
    text: "A delivery robot weaves through a rain-soaked night market, cut to the beat of a slow synth track. It is looking for someone." },
  { title: "Two at a counter", sub: "Live-action short, two people", image: "/presets/live.png",
    medium: "film", preset: "live",
    text: "Two old friends meet at a late-night diner counter. One of them has a secret, and the other already knows it." },
];

/** A working title from the first sentence: its first six words, capitalised.
 *  The director's interview can rename it, and so can project settings. */
function titleFromBrief(text: string): string {
  const first = text.trim().split(/(?<=[.!?])\s|\n/)[0] ?? "";
  const words = first.replace(/[^\p{L}\p{N}'\s-]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 6);
  const t = words.join(" ");
  if (!t) return "Untitled project";
  return t.charAt(0).toUpperCase() + t.slice(1);
}

interface SpeechRecognitionLike {
  lang: string; continuous: boolean; interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }>; resultIndex: number }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void;
}

/** Hold-to-talk-free dictation: the browser's own recogniser, final results
 *  appended to the description. Says so when the browser has none. */
export function useDictation(onText: (t: string) => void) {
  const [listening, setListening] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const rec = useRef<SpeechRecognitionLike | null>(null);
  useEffect(() => () => rec.current?.stop(), []);
  const toggle = () => {
    setErr(null);
    if (listening) { rec.current?.stop(); return; }
    const w = window as unknown as Record<string, unknown>;
    const Ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as (new () => SpeechRecognitionLike) | undefined;
    if (!Ctor) { setErr("Dictation needs a browser with speech input, like Chrome or Edge."); return; }
    const r = new Ctor();
    r.lang = navigator.language || "en-US"; r.continuous = true; r.interimResults = false;
    r.onresult = (ev) => {
      let t = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) t += ev.results[i][0].transcript;
      if (t.trim()) onText(t.trim());
    };
    r.onend = () => setListening(false);
    rec.current = r; r.start(); setListening(true);
  };
  return { listening, err, toggle };
}

/** A chip-sized model name: "MiniMax H3 · PDD 8-step" reads "H3 PDD". The
 *  menu beside it carries the full name, so nothing is lost. */
export function shortModelName(row: ModelCatalogRow | undefined, id: string): string {
  const raw = row?.display_name ?? id.replace(/^local:/, "").replace(/-local$/, "").replace(/-/g, " ");
  const s = raw.replace(/^(MiniMax|Black Forest Labs|Alibaba|Google|OpenAI|ByteDance|Lightricks)\s+/i, "")
    .replace(/\s*·\s*/g, " ").replace(/\s+\d+-step\b/i, "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  const out = s.split(/\s+/).filter(Boolean)
    .map((w) => (/^[a-z]\d/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
  return out.length > 22 ? out.slice(0, 21).trimEnd() + "…" : out;
}

/** The video model the new project renders on, from the same three sources the
 *  new-project dialog uses (catalog, your keys, this machine). Null = inherit
 *  your app default, which is what an untouched pick means everywhere else. */
export function VideoModelChip({ value, onPick }: { value: string; onPick: (id: string) => void }) {
  const engine = useLocalEngine();
  const { data: catalog } = useLiveQuery(() => loadCatalog(), [], []);
  const marked = useMarkedCatalog(catalog);
  const models = useMemo(
    () => [...marked, ...engine.rows].filter((m) => m.kind === "video"), [marked, engine.rows]);
  const row: ModelCatalogRow | undefined = models.find((m) => m.id === value);
  const Glyph = row ? modelGlyph(row) : null;
  return (
    <Dropdown width={330} className="qs-hm-anchor"
      trigger={({ toggle, open }) => (
        <button type="button" className="qs-hm-chip" aria-expanded={open} onClick={toggle}
                title="The video model this project renders on. Change it any time in project settings.">
          {Glyph ? <Glyph size={16} aria-hidden="true" className="qs-hm-glyph" data-fam={row?.family ?? ""} />
                 : <TierIcon tier={row ? tierOf(row) : null} />}
          <span className="qs-hm-chiplabel" title={row?.display_name ?? value}>{shortModelName(row, value)}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      )}>
      {(close) => (models.length
        ? <TieredModelMenu models={models} value={value} close={close} onPick={onPick} />
        : <div className="gd-tierblurb" style={{ padding: "10px 12px" }}>
            No video models to choose from yet. Download one, or add a provider key, in the engine window.
          </div>)}
    </Dropdown>
  );
}

export function PickChip<T extends string>({ label, icon, value, options, onPick, title }: {
  label: string; icon?: React.ReactNode; value: T; title: string;
  options: { id: T; label: string; sub?: string; icon?: React.ReactNode }[]; onPick: (v: T) => void;
}) {
  return (
    <Dropdown width={240} className="qs-hm-anchor"
      trigger={({ toggle, open }) => (
        <button type="button" className="qs-hm-chip" aria-expanded={open} onClick={toggle} title={title}>
          {icon}<span className="qs-hm-chiplabel">{label}</span><ChevronDown size={14} aria-hidden="true" />
        </button>
      )}>
      {(close) => (
        <div role="menu">
          {options.map((o) => (
            <button key={o.id} type="button" role="menuitemradio" aria-checked={o.id === value}
                    className={"ws-menu-row" + (o.id === value ? " on" : "")}
                    onClick={() => { onPick(o.id); close(); }}>
              {o.icon}
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block" }}>{o.label}</span>
                {o.sub && <span style={{ display: "block", fontSize: 12, color: "var(--ink3)" }}>{o.sub}</span>}
              </span>
              {o.id === value && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}
    </Dropdown>
  );
}

interface Attached { file: File; url: string | null }
type StartMode = "brief" | "script" | "sheets" | "song";

/** The front-door composer. */
function HomeComposer({ onImport, focusRef }: {
  onImport: (files?: File[]) => void;
  focusRef: React.MutableRefObject<(() => void) | null>;
}) {
  const nav = useNavigate();
  const ws = useWorkspaceStore();
  const [text, setText] = useState("");
  const [medium, setMedium] = useState<Medium>("series");
  const [preset, setPreset] = useState("anime");
  const [frame, setFrame] = useState("16:9");
  const [videoPick, setVideoPick] = useState<string | null>(null);
  const [mode, setMode] = useState<StartMode>("brief");
  const [attached, setAttached] = useState<Attached[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement | null>(null);
  const pick = useRef<HTMLInputElement | null>(null);
  const pickAccept = useRef("image/*,audio/*,video/*");
  const inherited = useMemo(() => resolveDefaults(null), []);
  const dict = useDictation((t) => setText((d) => (d ? d.replace(/\s*$/, " ") : "") + t));
  const presetRow = STYLE_PRESETS.find((p) => p.id === preset) ?? STYLE_PRESETS[0];
  focusRef.current = () => { box.current?.focus(); box.current?.scrollIntoView({ block: "center", behavior: "smooth" }); };

  // Grow with the text, to a ceiling, so a pasted script does not push the
  // page off screen and a sentence does not sit in a box built for a script.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, mode === "script" ? 360 : 220)}px`;
  }, [text, mode]);
  // Object URLs are the thumbnails; they go when the chip does.
  useEffect(() => () => attached.forEach((a) => a.url && URL.revokeObjectURL(a.url)), []);  // eslint-disable-line react-hooks/exhaustive-deps

  const attach = (list: FileList | null) => {
    const files = list ? Array.from(list).filter((f) => uploadKindOf(f)) : [];
    if (!files.length) return;
    setAttached((cur) => [...cur, ...files.map((file) => ({
      file, url: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
    }))]);
  };
  const choose = (accept: string, next?: StartMode) => {
    pickAccept.current = accept;
    if (pick.current) { pick.current.accept = accept; pick.current.click(); }
    if (next) setMode(next);
  };

  const canStart = !!text.trim() || attached.length > 0;
  const start = async () => {
    if (!canStart || busy) return;
    const t = text.trim();
    setBusy("Creating the project…"); setErr(null);
    try {
      const p = await createProject({
        medium,
        title: mode === "script" ? "Untitled script" : t ? titleFromBrief(t) : titleFromFiles(attached.map((a) => a.file)),
        style: presetRow.id,
        aspect: frame,
        logline: mode === "brief" && t && t.length <= 280 ? t : undefined,
        settings: {
          style_guide: presetRow.guide,
          aspect: frame,
          ...(videoPick ? { video_model: videoPick } : {}),
        },
      });
      // Files go into the new project's own library first, so the director
      // can find them by name and the brief can point at them.
      let up: UploadedFile[] = [];
      if (attached.length) {
        setBusy(`Copying ${attached.length} file${attached.length === 1 ? "" : "s"}…`);
        up = await uploadToProject(p.id, attached.map((a) => a.file), mode === "sheets" ? "sheet" : mode === "song" ? "song" : "ref",
          (d, n) => setBusy(`Copying ${Math.min(n, Math.floor(d) + 1)} of ${n}…`));
      }
      const ep = await mainEpisode(p.id);
      const names = up.map((u) => u.name).join(", ");
      const lead = mode === "script" ? `Here is my script. Plan the episode from it.\n\n${t}`
        : t || (mode === "song" ? "I want a music video for this song." : mode === "sheets" ? "I have character sheets for the cast." : "Here are my references.");
      const tail = !up.length ? ""
        : mode === "sheets" ? `\n\nThese are my character sheets, already in the project library: ${names}. Use them as the cast's looks.`
        : mode === "song" ? `\n\nThe song is in the project library: ${names}. Cut the video to it.`
        : `\n\nI added ${up.length === 1 ? "a reference" : `${up.length} references`} to the project library: ${names}.`;
      nav(ep ? `/project/${p.id}/ep/${ep.id}/storyboard` : `/project/${p.id}`);
      // `seedAssets` names the uploads so the interview can attach them to its
      // first turn; the sentence names them too, for a wizard that does not.
      ws.openModal({
        kind: "wizard", projectId: p.id, seed: lead + tail,
        ...(up.length ? { seedAssets: up.map((u) => u.id) } : {}),
        ...(mode === "script" ? { start: "script" } : mode === "song" ? { start: "song" } : {}),
        aspect: frame,
        ...(videoPick ? { model: videoPick } : {}),
      } as Parameters<typeof ws.openModal>[0]);
      setText(""); setAttached([]); setMode("brief");
    } catch (e) {
      setErr(String((e as Error)?.message ?? e).replace(/^Error:\s*/, "").slice(0, 160));
    } finally {
      setBusy(null);
    }
  };

  const takeExample = (x: (typeof EXAMPLES)[number]) => {
    setText(x.text); setMedium(x.medium); setPreset(x.preset); setMode("brief");
    box.current?.focus();
  };
  const placeholder = mode === "script"
    ? "Paste the script here. The director reads it and drafts the cast and storyboard from it."
    : mode === "sheets" ? "Who are they? Attach the sheets with +, and say what the story is."
    : mode === "song" ? "What should the video show? Attach the song with +."
    : "Describe it in a sentence or two. Who is it about, and what does it look like?";

  return (
    <>
      <input ref={pick} type="file" multiple hidden accept={pickAccept.current}
             onChange={(e) => { attach(e.target.files); e.target.value = ""; }} />
      <div className="qs-hm-composer" data-mode={mode}
           onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); e.stopPropagation(); } }}
           onDrop={(e) => {
             const files = Array.from(e.dataTransfer.files);
             if (!files.length) return;
             e.preventDefault(); e.stopPropagation();
             // Only videos start an import; anything else is a reference.
             if (files.every(isVideoFile)) onImport(files); else attach(e.dataTransfer.files);
           }}>
        <textarea ref={box} className="qs-hm-input" value={text} rows={3}
          aria-label={mode === "script" ? "Your script" : "Describe what you want to make"}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // A sentence starts on Enter; a script is prose with line breaks,
            // so it starts on ⌘/Ctrl+Enter only.
            const go = e.key === "Enter" && !e.shiftKey && (mode !== "script" || e.metaKey || e.ctrlKey);
            if (go) { e.preventDefault(); void start(); }
          }} />
        {attached.length > 0 && (
          <div className="qs-hm-atts" aria-label="Attached">
            {attached.map((a, i) => (
              <span key={i} className="qs-hm-att">
                {a.url ? <img src={a.url} alt="" />
                  : <span className="ph" aria-hidden="true">{a.file.type.startsWith("audio") ? <Music size={14} /> : <Film size={14} />}</span>}
                <span className="n">{a.file.name}</span>
                <button type="button" aria-label={`Remove ${a.file.name}`}
                        onClick={() => setAttached((cur) => cur.filter((_, j) => j !== i))}><X size={13} /></button>
              </span>
            ))}
          </div>
        )}
        <div className="qs-hm-bar">
          <Dropdown width={280} className="qs-hm-anchor"
            trigger={({ toggle, open }) => (
              <button type="button" className="qs-hm-sq" aria-label="Add" aria-expanded={open}
                      title="Attach files, paste a script, or start from what you have" onClick={toggle}>
                <Plus size={16} />
              </button>
            )}>
            {(close) => (
              <div role="menu">
                <button type="button" role="menuitem" className="ws-menu-row" onClick={() => { close(); choose("image/*,audio/*,video/*"); }}>
                  <Paperclip size={15} aria-hidden="true" /> Attach pictures, sound or video
                </button>
                <button type="button" role="menuitem" className="ws-menu-row" onClick={() => { close(); setMode("script"); box.current?.focus(); }}>
                  <FileText size={15} aria-hidden="true" /> Paste a script
                </button>
                <button type="button" role="menuitem" className="ws-menu-row" onClick={() => { close(); choose("image/*", "sheets"); }}>
                  <Users size={15} aria-hidden="true" /> Bring your own character sheets
                </button>
                <button type="button" role="menuitem" className="ws-menu-row" onClick={() => { close(); setMedium("music_video"); choose("audio/*", "song"); }}>
                  <Music size={15} aria-hidden="true" /> Start from a song
                </button>
                <button type="button" role="menuitem" className="ws-menu-row" onClick={() => { close(); onImport(); }}>
                  <Clapperboard size={15} aria-hidden="true" /> Start from a video you have
                </button>
              </div>
            )}
          </Dropdown>
          <span className="qs-hm-phone">
            {(() => {
              const kindRow = KINDS.find((k) => k.id === medium)!;
              const KindIcon = kindRow.icon;
              return (
                <PickChip<Medium> label={kindRow.label.replace(/^An? /, "").replace(/^./, (c) => c.toUpperCase())}
                          icon={<KindIcon size={14} aria-hidden="true" />}
                          value={medium} title="What kind of project"
                          options={KINDS.map((k) => {
                            const Icon = k.icon;
                            return { id: k.id, label: k.label, sub: k.desc, icon: <Icon size={14} aria-hidden="true" /> };
                          })} onPick={setMedium} />
              );
            })()}
          </span>
          <PickChip label={LOOK_LABEL[presetRow.id] ?? presetRow.label}
                    icon={<Palette size={14} aria-hidden="true" />}
                    value={preset} title="The look. Every project can change it later."
                    options={STYLE_PRESETS.map((p) => ({ id: p.id, label: p.label, icon: <Palette size={14} aria-hidden="true" /> }))} onPick={setPreset} />
          <span className="qs-hm-wide">
            <PickChip label={FRAMES.find((f) => f.id === frame)?.label ?? frame}
                      icon={<AspectGlyph ratio={ratioOf(frame)} size={14} />}
                      value={frame}
                      title="The frame of every shot"
                      options={FRAMES.map((f) => ({ id: f.id, label: f.label, sub: f.id, icon: <AspectGlyph ratio={ratioOf(f.id)} size={14} /> }))} onPick={setFrame} />
          </span>
          <span className="qs-hm-wide"><VideoModelChip value={videoPick ?? inherited.video_model} onPick={setVideoPick} /></span>
          <span className="qs-hm-flex" />
          <button type="button" className={"qs-hm-mic" + (dict.listening ? " on" : "")}
                  aria-label={dict.listening ? "Stop dictating" : "Dictate"} aria-pressed={dict.listening}
                  title={dict.listening ? "Stop dictating" : "Dictate"} onClick={dict.toggle}>
            <Mic size={16} />
          </button>
          <button type="button" className="qs-hm-start" disabled={!!busy} aria-disabled={!canStart && !busy}
                  onClick={() => { if (!canStart) { box.current?.focus(); return; } void start(); }}
                  aria-label="Start">
            {busy ? <Loader2 size={15} className="ns-spin" aria-hidden="true" /> : null}
            <span className="lbl">{busy ? "Starting…" : "Start"}</span>
            {!busy && <ArrowUp size={16} aria-hidden="true" />}
          </button>
        </div>
      </div>
      {(err || dict.err || busy) && (
        <p className={"qs-hm-err" + (busy && !err ? " quiet" : "")} role={err ? "alert" : "status"}>
          {err ? <AlertTriangle size={14} aria-hidden="true" /> : busy ? <Loader2 size={14} className="ns-spin" aria-hidden="true" /> : null}
          {err ? `Couldn't create the project: ${err}` : dict.err ?? busy}
        </p>
      )}
      <p className="qs-hm-hint">
        The director names the project, asks a few questions, then drafts the cast and the first
        storyboard. Everything here can change later in project settings.
      </p>
      <div className="qs-hm-kinds" role="radiogroup" aria-label="What kind of project">
        {KINDS.map((k) => {
          const I = k.icon;
          return (
            <button key={k.id} type="button" role="radio" aria-checked={medium === k.id}
                    className={"qs-hm-kind" + (medium === k.id ? " on" : "")} onClick={() => setMedium(k.id)}>
              <span className="h"><I size={14} aria-hidden="true" />{k.label}</span>
              <span className="d">{k.desc}</span>
            </button>
          );
        })}
      </div>
      <div className="qs-hm-starts">
        <button type="button" className={"qs-hm-pill" + (mode === "script" ? " on" : "")} aria-pressed={mode === "script"}
                onClick={() => { setMode((m) => (m === "script" ? "brief" : "script")); box.current?.focus(); }}>
          <AlignLeft size={14} aria-hidden="true" /> Paste a script
        </button>
        <button type="button" className={"qs-hm-pill" + (mode === "sheets" ? " on" : "")} aria-pressed={mode === "sheets"}
                onClick={() => choose("image/*", "sheets")}
                title="Attach your character sheets. They go into the project's library and the director uses them as the cast's looks.">
          <Users size={14} aria-hidden="true" /> Bring your own character sheets
        </button>
        <button type="button" className={"qs-hm-pill" + (mode === "song" ? " on" : "")} aria-pressed={mode === "song"}
                onClick={() => { setMedium("music_video"); choose("audio/*", "song"); }}
                title="Makes it a music video and attaches your song. No song yet? The director can write one.">
          <Music size={14} aria-hidden="true" /> Start from a song
        </button>
      </div>

      <section className="qs-hm-samples" aria-labelledby="qs-hm-samples-h">
        <div className="qs-hm-shead">
          <h2 id="qs-hm-samples-h">Or start from an example</h2>
          <span>It fills in the description, the look and the kind. Change anything before you start.</span>
        </div>
        <div className="qs-hm-sgrid">
          {EXAMPLES.map((x) => (
            <button key={x.title} type="button" className="qs-hm-sample" onClick={() => takeExample(x)}>
              <img src={x.image} alt="" loading="lazy" />
              <span className="b"><span className="t">{x.title}</span><span className="d">{x.sub}</span></span>
            </button>
          ))}
          <button type="button" className="qs-hm-sample qs-hm-import" onClick={() => onImport()}>
            <span className="ic"><Clapperboard size={22} aria-hidden="true" /></span>
            <span className="b">
              <span className="t">Start from a video you have</span>
              <span className="d">We find the shots and lay them on the timeline</span>
            </span>
          </button>
        </div>
      </section>
    </>
  );
}

/** The short names the chip shows for a look. */
const LOOK_LABEL: Record<string, string> = {
  anime: "Anime look", "3d": "3D look", live: "Live action", watercolor: "Watercolour",
  retro: "Retro film", cinematic35: "35mm film",
};

const kindLine = (p: Project, eps: number) => {
  const k = p.medium === "music_video" ? "Music video" : p.medium === "series" ? "Series" : "Film";
  const e = p.medium === "series" ? `, ${eps} episode${eps === 1 ? "" : "s"}` : "";
  return `${k}${e}`;
};

function Avatar({ p, cover }: { p: Project; cover?: ProjectCover }) {
  return cover?.still
    ? <img className="qs-hm-av" src={cover.still} alt="" loading="lazy" />
    : <span className="qs-hm-av ph" aria-hidden="true">{(p.title.trim()[0] ?? "?").toUpperCase()}</span>;
}

export function ProjectsView() {
  const nav = useNavigate();
  const ws = useWorkspaceStore();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("recent");
  const [importing, setImporting] = useState<File[] | null>(null);
  const [dropping, setDropping] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const focusComposer = useRef<(() => void) | null>(null);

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
        const ls = localStats(p.id);
        if (ls) stats.set(p.id, ls);
      }
      return { projects, cover, stats };
    },
    ["projects", "assets", "generation_blocks"], []
  );

  const all = data?.projects ?? [];
  const recent = useMemo(() => [...all].sort((a, b) => Date.parse(b.updated_at ?? "") - Date.parse(a.updated_at ?? "")), [all]);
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
  const fileInput = useRef<HTMLInputElement | null>(null);
  const openImport = (files?: File[]) => {
    if (files?.length) setImporting(files);
    else fileInput.current?.click();
  };
  // The blurred picture behind the page: the newest project's own frame, or a
  // look's sample when there is nothing yet.
  const amb = recent.map((p) => data?.cover.get(p.id)?.still).find(Boolean) ?? "/presets/anime.png";

  return (
    <div className="qs-home"
         // Drop videos anywhere on the page to start from them — the most
         // direct version of "start from a video you have".
         onDragOver={(e) => {
           if (!importing && e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDropping(true); }
         }}
         onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false); }}
         onDrop={(e) => {
           setDropping(false);
           if (importing) return;
           e.preventDefault();
           const vids = Array.from(e.dataTransfer.files).filter(isVideoFile);
           if (vids.length) setImporting(Array.from(e.dataTransfer.files));
         }}>
      <img className="qs-hm-amb" src={amb} alt="" aria-hidden="true" />
      <input ref={fileInput} type="file" accept="video/*,.mkv,.mov,.m4v" multiple hidden
             onChange={(e) => { const f = e.target.files ? Array.from(e.target.files) : []; e.target.value = ""; if (f.length) setImporting(f); }} />
      {dropping && <div className="qs-hm-dropveil" aria-hidden="true"><Clapperboard size={22} />Drop videos to start a project from them</div>}

      <nav className="qs-hm-side" aria-label="Projects">
        <div className="qs-hm-sidelabel">Projects</div>
        <button type="button" className="qs-hm-srow new" aria-current="page"
                onClick={() => focusComposer.current?.()}>
          <span className="ic"><Plus size={16} aria-hidden="true" /></span>
          <span className="t">New project</span>
        </button>
        <div className="qs-hm-slist ns-scroll">
          {recent.map((p) => (
            <button key={p.id} type="button" className="qs-hm-srow" onClick={() => void openProj(p)}
                    title={p.title}>
              <Avatar p={p} cover={data?.cover.get(p.id)} />
              <span className="txt">
                <span className="t">{p.title}</span>
                <span className="s">{kindLine(p, data?.stats.get(p.id)?.episodes ?? 0)}</span>
              </span>
            </button>
          ))}
          {loading && !all.length && <span className="qs-hm-sidenote">Loading…</span>}
        </div>
      </nav>

      <div className="qs-hm-main ns-scroll">
        <div className="qs-hm-first">
          <section className="qs-hm-hero" aria-labelledby="qs-hm-h1">
            <h1 id="qs-hm-h1" className="qs-hm-h1">What are you making?</h1>
            <HomeComposer onImport={openImport} focusRef={focusComposer} />
          </section>
        </div>

        <section className="qs-hm-projects" aria-labelledby="qs-hm-projects-h">
          <div className="qs-hm-phead">
            <h2 id="qs-hm-projects-h">Your projects</h2>
            {!!all.length && <span className="num">{all.length}</span>}
            <span className="qs-hm-flex" />
            <button type="button" className="qs-hm-link" onClick={() => ws.openModal({ kind: "newProject" })}
                    title="Name it and choose every setting yourself, without the interview">
              Set one up by hand
            </button>
          </div>

          {!!all.length && (
            <div className="qs-hm-tools" role="search">
              <label className="qs-hm-search">
                <Search size={14} aria-hidden="true" />
                <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)}
                       placeholder="Search by title, logline or look"
                       aria-label="Search projects"
                       onKeyDown={(e) => { if (e.key === "Escape" && query) { e.stopPropagation(); setQuery(""); } }} />
                {query && (
                  <button type="button" aria-label="Clear search" onClick={() => { setQuery(""); searchRef.current?.focus(); }}>
                    <X size={14} />
                  </button>
                )}
              </label>
              <span className="qs-hm-flex" />
              <label className="qs-hm-sort">
                <span>Sort</span>
                <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort projects">
                  <option value="recent">Recently edited</option>
                  <option value="name">Name</option>
                </select>
              </label>
            </div>
          )}

          {error && !all.length && (
            <div className="qs-hm-state err" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>Couldn't load projects: {error.message}</span>
              <button className="ws-ghost" onClick={reload}>Try again</button>
            </div>
          )}
          {/* Skeleton cards in the grid's own shape, so nothing jumps when the
              projects land — a one-line "Loading…" reflowed the whole page. */}
          {loading && !all.length && !error && (
            <ul className="qs-hm-grid" aria-busy="true" aria-label="Loading projects">
              {Array.from({ length: 3 }, (_, i) => (
                <li key={i} className="qs-hm-card skel" aria-hidden="true">
                  <span className="qs-hm-cover" />
                  <span className="qs-hm-cbody"><i style={{ width: "58%" }} /><i style={{ width: "36%" }} /></span>
                </li>
              ))}
              <li className="ws-sr-only" aria-live="polite">Loading projects…</li>
            </ul>
          )}
          {!loading && !error && !all.length && (
            <p className="qs-hm-state">Nothing here yet. Describe something above, or start from a video you have.</p>
          )}
          {!!all.length && !shown.length && (
            <div className="qs-hm-state">
              No project matches{query ? ` “${query.trim()}”` : ""}.
              <button className="ws-ghost" onClick={() => setQuery("")}>Show all</button>
            </div>
          )}

          <ul className="qs-hm-grid" aria-label="Projects">
            {shown.map((p) => {
              const cover = data?.cover.get(p.id);
              const st = data?.stats.get(p.id);
              const ago = editedAgo(p.updated_at);
              return (
                <li key={p.id} className="qs-hm-card">
                  <button type="button" className="qs-hm-open" onClick={() => void openProj(p)}
                          aria-label={`Open ${p.title}`}>
                    <span className="qs-hm-cover">
                      {cover
                        ? <ProjectCoverArt cover={cover} />
                        : <span className="ph" aria-hidden="true">
                            {p.medium === "music_video" ? <Music size={22} /> : p.medium === "series" ? <Tv size={22} /> : <Clapperboard size={22} />}
                          </span>}
                      <span className="qs-hm-phav" aria-hidden="true"><Avatar p={p} cover={cover} /></span>
                    </span>
                    <span className="qs-hm-cbody">
                      <span className="t">{p.title}</span>
                      <span className="m">{kindLine(p, st?.episodes ?? 0)}{ago ? `, ${ago}` : ""}</span>
                      {st && st.total > 0 ? (
                        <span className="pr">
                          <span className="qs-hm-prog" aria-hidden="true"><i style={{ transform: `scaleX(${st.kept / st.total})` }} /></span>
                          <span className="num">{st.kept} of {st.total} shots rendered</span>
                        </span>
                      ) : <span className="pr"><span>No shots rendered yet</span></span>}
                    </span>
                    <ChevronRight className="qs-hm-chev" size={16} aria-hidden="true" />
                  </button>
                  <span className="qs-hm-acts">
                    <button type="button" className="qs-hm-act danger" title="Delete" aria-label={`Delete ${p.title}`}
                            onClick={() => ws.openModal({ kind: "deleteProject", projectId: p.id, title: p.title })}>
                      <Trash2 size={14} />
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      </div>

      {importing && <ImportVideoDialog initialFiles={importing} onClose={() => setImporting(null)} />}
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
