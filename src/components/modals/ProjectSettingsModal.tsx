// Project settings: general identity & style guide, default models and LoRAs,
// and finishing defaults.
//
// Reads and writes `projects.settings` (with `appDefaults()` fallback where
// inherited) plus `projects.title` for inline rename.
import React, { useEffect, useState } from "react";
import {
  Check, ChevronDown, Film, Globe, HardDrive, Image as ImageIcon,
  Loader2, MessageSquareQuote, Music, Settings2, SlidersHorizontal,
} from "lucide-react";
import ModalShell from "./ModalShell";
import DialogueModePicker from "../ui/DialogueModePicker";
import { localProjectBytes } from "../../lib/localPlane";
import Dropdown from "../ui/Dropdown";
import { LoraStack, styleLoras, validLoras } from "../ui/ImageModelPicker";
import TieredModelMenu, { type Quality } from "../ui/TieredModelMenu";
import StylePresetGrid from "../ui/StylePresetGrid";
import PostChainToggles from "../ui/PostChainToggles";
import PostOptionsPanel from "../ui/PostOptionsPanel";
import PostRefPicker from "../ui/PostRefPicker";
import { describeChain, normalizePostOptions } from "../../lib/postChain";
import {
  describeOutput, normalizeOutput, RESOLUTIONS, VIDEO_FORMATS,
  type RenderOutput, type VideoFormatId,
} from "../../lib/renderOutput";
import { useMarkedCatalog } from "../../hooks/useSheetModels";
import { useLocalEngine } from "../../hooks/useLocalEngine";
import { useVideoLoras } from "../../hooks/useVideoLoras";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { invalidateTables, useLiveQuery } from "../../hooks/useLiveQuery";
import { mediaUrl, supabase } from "../../lib/supabase";
import { loadCatalog } from "../../lib/catalog";
import {
  appDefaults, resolveDefaults, saveProjectSettings, setAppDefaults,
  type ProjectSettings,
} from "../../lib/projectSettings";
import type { ModelCatalogRow, Project } from "../../lib/db/types";
import "../../styles/qs-pages.css";

export type ProjectSettingsTab = "general" | "models" | "finishing";

const NAV_ITEMS: { id: ProjectSettingsTab; label: string; icon: React.ReactNode }[] = [
  { id: "general",   label: "General",            icon: <Settings2 size={15} aria-hidden="true" /> },
  { id: "models",    label: "Models and add-ons", icon: <SlidersHorizontal size={15} aria-hidden="true" /> },
  { id: "finishing", label: "Finishing",          icon: <Film size={15} aria-hidden="true" /> },
];

const ASPECT_LABELS: Record<string, string> = {
  "16:9": "Widescreen (16:9)",
  "9:16": "Vertical (9:16)",
  "1:1": "Square (1:1)",
  "4:3": "Classic (4:3)",
  "2.39:1": "Scope (2.39:1)",
};

export default function ProjectSettingsModal({
  projectId,
  initialTab = "general",
}: {
  projectId: string;
  initialTab?: ProjectSettingsTab;
}) {
  const ws = useWorkspaceStore();
  const [tab, setTab] = useState<ProjectSettingsTab>(initialTab);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [editingLook, setEditingLook] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const [guide, setGuide] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** write the same choice to localStorage so the next project inherits it */
  const [alsoGlobal, setAlsoGlobal] = useState(true);
  const engine = useLocalEngine();

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const { data, error: loadError, reload } = useLiveQuery(async () => {
    const [{ data: project }, models, { count: episodeCount }] = await Promise.all([
      supabase.from("projects").select("*").eq("id", projectId).single(),
      loadCatalog(),
      supabase.from("episodes").select("id", { count: "exact", head: true }).eq("project_id", projectId),
    ]);
    const p = project as Project;
    let coverKey: string | null = null;
    if (p?.cover_asset_id) {
      const { data: cov } = await supabase
        .from("assets")
        .select("b2_key")
        .eq("id", p.cover_asset_id)
        .maybeSingle();
      coverKey = (cov as { b2_key?: string } | null)?.b2_key ?? null;
    }
    return { project: p, models, episodeCount: episodeCount ?? 0, coverKey };
  }, [], [projectId]);

  const settings = (data?.project.settings ?? {}) as ProjectSettings;
  // ABOVE the early return: hooks cannot sit behind conditional returns.
  const marked = useMarkedCatalog(data?.models);
  const videoRow = useVideoLoras(
    [...(data?.models ?? []), ...engine.rows].find(
      (m) => m.kind === "video"
        && m.id === resolveDefaults((data?.project.settings ?? {}) as ProjectSettings).video_model));

  useEffect(() => {
    if (data && guide == null) setGuide(settings.style_guide ?? "");
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!data) {
    return (
      <ModalShell width={880} maxH={780} tall z={93}
                  icon={<Settings2 size={16} />} title="Project settings"
                  loading loadingLabel="Loading project…" loadError={loadError} />
    );
  }

  const eff = resolveDefaults(settings);
  const app = appDefaults();
  const all = [...marked, ...engine.rows];
  const imageModels = all.filter((m) => m.kind === "image");
  const videoModels = all.filter((m) => m.kind === "video");
  const musicModels = all.filter((m) => m.kind === "audio");
  const loras = styleLoras(imageModels.find((m) => m.id === eff.image_model));
  const vLoras = styleLoras(videoRow);

  const imageName = imageModels.find((m) => m.id === eff.image_model)?.display_name ?? eff.image_model;
  const videoName = videoModels.find((m) => m.id === eff.video_model)?.display_name ?? eff.video_model;
  const musicName = musicModels.find((m) => m.id === eff.music_model)?.display_name ?? eff.music_model;

  const save = async (patch: Partial<ProjectSettings>, label: string) => {
    setBusy(true);
    try {
      await saveProjectSettings(projectId, patch);
      if (alsoGlobal) setAppDefaults(patch);
      setNote({ text: `${label} saved${alsoGlobal ? " · also the new default for new projects" : ""}.` });
      reload();
    } catch (e) {
      setNote({ text: `Could not save: ${String((e as Error).message || e).slice(0, 110)}`, bad: true });
    } finally { setBusy(false); }
  };

  /** Project-only save for settings read directly off `projects.settings` at launch
   *  (dialogue mode, finishing chain, render output defaults). */
  const saveProjectOnly = async (patch: Partial<ProjectSettings>, label: string) => {
    setBusy(true);
    try {
      await saveProjectSettings(projectId, patch);
      setNote({ text: `${label} saved for this project.` });
      reload();
    } catch (e) {
      setNote({ text: `Could not save: ${String((e as Error).message || e).slice(0, 110)}`, bad: true });
    } finally { setBusy(false); }
  };

  const commitRename = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === data.project.title) {
      setEditingName(false);
      return;
    }
    setBusy(true);
    try {
      const { error } = await supabase.from("projects").update({ title: trimmed }).eq("id", projectId);
      if (error) throw error;
      invalidateTables(["projects"]);
      reload();
      setNote({ text: "Name saved." });
      setEditingName(false);
    } catch (e) {
      setNote({ text: `Could not rename: ${String((e as Error).message || e).slice(0, 110)}`, bad: true });
    } finally {
      setBusy(false);
    }
  };

  const saveOutputPatch = (patch: Partial<RenderOutput>) => {
    const next = normalizeOutput({ ...eff.render_output, ...patch });
    void saveProjectOnly({ render_output: next }, "Export format");
  };

  const kindText = data.project.medium === "series"
    ? `Series${data.episodeCount ? `, ${data.episodeCount} episode${data.episodeCount === 1 ? "" : "s"}` : ""}`
    : data.project.medium === "music_video" ? "Music video" : "Film";

  const frameAspect = ASPECT_LABELS[eff.aspect] ?? eff.aspect;
  const frameRes = eff.render_output.resolution == null
    ? "timeline size"
    : RESOLUTIONS.find((r) => r.value === eff.render_output.resolution)?.label ?? `${eff.render_output.resolution}p`;
  const finishingSummary = describeChain(eff.post);
  const coverUrl = data.coverKey ? mediaUrl(data.coverKey) : null;
  const initial = (data.project.title.trim()[0] ?? "Q").toUpperCase();
  const postOptions = normalizePostOptions(settings);

  const ModelPicker = ({ kindLabel, models, value, onPick, quality, onQuality }: {
    kindLabel: string; models: ModelCatalogRow[]; value: string;
    onPick: (id: string) => void;
    quality?: Quality | null; onQuality?: (q: Quality) => void;
  }) => (
    <div style={{ flex: 1, minWidth: 220 }}>
      <div className="ws-mlabel" style={{ marginBottom: 6 }}>{kindLabel}</div>
      <Dropdown width={330}
        trigger={({ toggle }) => (
          <button type="button" className="qs-obtn" onClick={toggle}
                  style={{ height: 38, width: "100%", justifyContent: "space-between", padding: "0 12px" }}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {models.find((m) => m.id === value)?.display_name ?? value}
            </span>
            <ChevronDown size={13} />
          </button>
        )}>
        {(close) => (
          <TieredModelMenu models={models} value={value} close={close} onPick={onPick}
                           quality={quality} onQuality={onQuality} />
        )}
      </Dropdown>
    </div>
  );

  const aside = (
    <nav aria-label="Settings sections" style={{ display: "contents" }}>
      <div className="qs-snav-who">
        {coverUrl
          ? <img src={coverUrl} alt="" />
          : <span className="ph" aria-hidden="true">{initial}</span>}
        <span>{data.project.title}</span>
      </div>
      {NAV_ITEMS.map((item) => (
        <button
          key={item.id}
          type="button"
          className="qs-snav"
          aria-current={tab === item.id ? "page" : undefined}
          onClick={() => setTab(item.id)}
        >
          {item.icon}
          <span>{item.label}</span>
        </button>
      ))}
    </nav>
  );

  return (
    <ModalShell
      width={880} maxH={780} tall z={93}
      icon={<Settings2 size={16} />}
      title="Project settings"
      aside={aside}
      headActions={busy ? <Loader2 size={14} className="ns-spin" style={{ color: "var(--ink3)" }} /> : undefined}
      footer={<>
        {tab === "models" ? (
          <label className="qs-check" style={{ marginRight: "auto" }}>
            <input type="checkbox" checked={alsoGlobal} onChange={(e) => setAlsoGlobal(e.target.checked)} />
            <Globe size={12} aria-hidden="true" /> also make these my defaults for new projects
          </label>
        ) : (
          <span className="qs-foot-note">
            New episodes start with these settings. Each episode can change them when exporting.
          </span>
        )}
        {note && <span className={"qs-saved" + (note.bad ? " bad" : "")}>{note.text}</span>}
        <button type="button" className="qs-btnpri" onClick={ws.closeModal}>Done</button>
      </>}
    >
      <div className="ws-modal-body ns-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
        {tab === "general" && (
          <div className="qs-rows">
            {/* Name */}
            <div className="qs-row">
              <span className="l">Name</span>
              {editingName ? (
                <div className="v qs-inline">
                  <input
                    className="ws-input"
                    value={nameDraft}
                    autoFocus
                    aria-label="Project name"
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void commitRename();
                      if (e.key === "Escape") { e.stopPropagation(); setEditingName(false); }
                    }}
                  />
                  <button type="button" className="qs-btnpri" style={{ height: 34 }} disabled={busy}
                          onClick={() => void commitRename()}>
                    <Check size={13} /> Save
                  </button>
                  <button type="button" className="qs-obtn" style={{ height: 34 }}
                          onClick={() => setEditingName(false)}>
                    Cancel
                  </button>
                </div>
              ) : (
                <>
                  <span className="v">{data.project.title}</span>
                  <span className="a">
                    <button type="button" className="qs-obtn"
                            onClick={() => { setNameDraft(data.project.title); setEditingName(true); }}>
                      Rename
                    </button>
                  </span>
                </>
              )}
            </div>

            {/* Kind */}
            <div className="qs-row">
              <span className="l">Kind</span>
              <span className="v">{kindText}</span>
            </div>

            {/* Look */}
            <div className={"qs-row" + (editingLook ? " stack" : "")}>
              {!editingLook ? (
                <>
                  <span className="l">Look</span>
                  <span className="v">
                    <span className="clamp">
                      {(guide ?? "").trim()
                        || `Uses the project style tag (${data.project.style || "unset"}) alone.`}
                    </span>
                  </span>
                  <span className="a">
                    <button type="button" className="qs-obtn" onClick={() => setEditingLook(true)}>
                      Edit
                    </button>
                  </span>
                </>
              ) : (
                <>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <span style={{ fontSize: 13, color: "var(--ink2)" }}>Look &amp; style guide</span>
                    <button type="button" className="qs-obtn" onClick={() => setEditingLook(false)}>
                      Close editor
                    </button>
                  </div>
                  <StylePresetGrid
                    wide
                    disabled={busy}
                    isActive={(p) => {
                      const g = (guide ?? "").trim();
                      if (g) return g === p.guide.trim();
                      const legacy = (data.project.style ?? "").trim().toLowerCase();
                      return !!legacy && (legacy === p.id.toLowerCase() || legacy === p.label.toLowerCase());
                    }}
                    onPick={(p) => { setGuide(p.guide); void save({ style_guide: p.guide }, p.label); }}
                  />
                  <textarea
                    className="ws-input ns-scroll"
                    rows={5}
                    value={guide ?? ""}
                    placeholder="Describe the look this project holds to — medium, shading, lighting, lens, what it must never look like."
                    style={{ fontSize: 13.5, lineHeight: 1.65, padding: "12px 14px", borderRadius: 14 }}
                    onChange={(e) => setGuide(e.target.value)}
                    onBlur={() => {
                      if ((guide ?? "") !== (settings.style_guide ?? "")) {
                        void save({ style_guide: guide ?? "" }, "Style guide");
                      }
                    }}
                  />
                  <p className="qs-fine" style={{ marginTop: 0 }}>
                    Prepended to reference sheets, stills, and block prompts. Say what it must <i>not</i> look
                    like as well as what it should. Leave empty to fall back to{" "}
                    <span className="mono">{data.project.style || "unset"}</span>.
                  </p>
                </>
              )}
            </div>

            {/* Frame */}
            <div className="qs-row">
              <span className="l">Frame</span>
              <span className="v">{frameAspect}, {frameRes}</span>
            </div>

            {/* Default models */}
            <div className="qs-row">
              <span className="l">Default models</span>
              <span className="v">
                <span className="qs-chips">
                  <span className="qs-mchip"><Film size={13} aria-hidden="true" /><span>{videoName}</span></span>
                  <span className="qs-mchip"><ImageIcon size={13} aria-hidden="true" /><span>{imageName}</span></span>
                  <span className="qs-mchip"><Music size={13} aria-hidden="true" /><span>{musicName}</span></span>
                </span>
              </span>
              <span className="a">
                <button type="button" className="qs-obtn" onClick={() => setTab("models")}>Change</button>
              </span>
            </div>

            {/* Finishing */}
            <div className="qs-row">
              <span className="l">Finishing</span>
              <span className="v">
                {finishingSummary === "None"
                  ? `No generative passes · ${describeOutput(eff.render_output)}`
                  : `${finishingSummary} · ${describeOutput(eff.render_output)}`}
              </span>
              <span className="a">
                <button type="button" className="qs-obtn" onClick={() => setTab("finishing")}>Change</button>
              </span>
            </div>

            {/* WHERE THIS PROJECT LIVES, said in the one place someone goes to
                ask about the project. There is one answer on this build — the
                app's own folder on this disk — so it is a fact rather than a
                control, and the size is the part worth knowing. */}
            <div className="qs-row">
              <span className="l">Storage</span>
              <span className="v">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <HardDrive size={14} aria-hidden="true" /> On this computer
                  <span className="mono num" style={{ marginLeft: 4, fontSize: 11.5, color: "var(--ink3)" }}>
                    {fmtBytes(localProjectBytes(projectId))} on disk
                  </span>
                </span>
                <span className="sub">
                  Rows and media live in this app&rsquo;s own folder. Nothing is uploaded anywhere and
                  nothing is backing it up — copy that folder if you want one.
                </span>
              </span>
            </div>

            {/* Storyboard */}
            <label className="qs-row" style={{ cursor: "pointer" }}>
              <span className="l">Storyboard</span>
              <span className="v">
                3D blocking for panels
                <span className="sub">
                  Lays each scene out in 3D and draws its panels from one frame per shot. Costs a layout
                  call per scene; the panel models follow the frames' camera only some of the time.
                </span>
              </span>
              <span className="a">
                <button
                  type="button"
                  role="switch"
                  aria-checked={!!settings.blocking_3d}
                  aria-label="3D blocking for panels"
                  className={"qs-switch" + (settings.blocking_3d ? " on" : "")}
                  onClick={() => void save({ blocking_3d: !settings.blocking_3d }, "3D blocking")}
                >
                  <i />
                </button>
              </span>
            </label>
          </div>
        )}

        {tab === "models" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div className="ws-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <span className="qs-sechead" style={{ marginTop: 0 }}>Default models</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
                <ModelPicker
                  kindLabel="Images (references, stills)"
                  models={imageModels}
                  value={eff.image_model}
                  onPick={(id) => void save({ image_model: id }, "Image model")}
                  quality={eff.image_quality}
                  onQuality={(q) => void save({ image_quality: q }, "Image quality")}
                />
                <ModelPicker
                  kindLabel="Video (blocks)"
                  models={videoModels}
                  value={eff.video_model}
                  onPick={(id) => void save({ video_model: id }, "Video model")}
                />
                {musicModels.length > 0 && (
                  <ModelPicker
                    kindLabel="Music (soundtrack)"
                    models={musicModels}
                    value={eff.music_model}
                    onPick={(id) => void save({ music_model: id }, "Music model")}
                  />
                )}
              </div>
              <p className="qs-fine">
                {settings.image_model || settings.video_model || settings.music_model
                  ? "Set on this project — new projects inherit defaults when enabled below."
                  : app.image_model || app.video_model
                    ? "Inherited from your defaults; picking here overrides for this project only."
                    : "Built-in defaults. Pick anything here to pin it."}{" "}
                A model with references attached falls back to one that accepts them — Krea has no
                reference path, so ref-carrying jobs route to Klein.
              </p>

              {loras.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8,
                              borderTop: "1px solid var(--line)", paddingTop: 12 }}>
                  <span className="ws-mlabel">Image LoRA stack</span>
                  <LoraStack
                    model={imageModels.find((m) => m.id === eff.image_model)}
                    value={validLoras(imageModels.find((m) => m.id === eff.image_model), eff.image_loras)}
                    onChange={(v) => void save({ image_loras: v }, "LoRA stack")}
                  />
                  <p className="qs-fine" style={{ marginTop: 0 }}>
                    Applied in order to references and stills on {imageName}. Local weights only.
                  </p>
                </div>
              )}

              {vLoras.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8,
                              borderTop: "1px solid var(--line)", paddingTop: 12 }}>
                  <span className="ws-mlabel">Video LoRA stack</span>
                  <LoraStack
                    model={videoRow}
                    value={validLoras(videoRow, eff.video_loras)}
                    onChange={(v) => void save({ video_loras: v }, "Video LoRA stack")}
                  />
                  <p className="qs-fine" style={{ marginTop: 0 }}>
                    Carried onto every block queued from the wizard so the look holds shot to shot.
                  </p>
                </div>
              )}
            </div>

            <div className="ws-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <span style={{ fontSize: 13.5, fontWeight: 500, display: "flex", alignItems: "center", gap: 8 }}>
                <MessageSquareQuote size={14} aria-hidden="true" /> Dialogue
              </span>
              <DialogueModePicker
                value={eff.dialogue_mode}
                onPick={(m) => void saveProjectOnly({ dialogue_mode: m }, "Dialogue")}
              />
              {eff.dialogue_mode === "locked_fx" && (
                <p className="qs-fine warn">
                  There is no voice-stripping step for the effects bed on this computer yet — its lines
                  will play over room tone, as with “Recorded voices only”.
                </p>
              )}
              <p className="qs-fine" style={{ marginTop: 0 }}>
                {settings.dialogue_mode
                  ? "Set on this project."
                  : "The studio default — pick one to pin it for this project."}{" "}
                Applies to the next episode you queue; takes already rendered keep the way they were made.
              </p>
            </div>
          </div>
        )}

        {tab === "finishing" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div className="ws-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <span className="qs-sechead" style={{ marginTop: 0 }}>Default export passes</span>
              <PostChainToggles
                chain={eff.post}
                disabled={busy}
                onChange={(next) => void saveProjectOnly({ post: next }, "Finishing")}
              />
              <PostOptionsPanel
                chain={eff.post}
                value={postOptions}
                disabled={busy}
                showHints
                onChange={(patch) => void saveProjectOnly(patch, "Finishing options")}
              />
              {eff.post.color_match && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6,
                              borderTop: "1px solid var(--line)", paddingTop: 10 }}>
                  <span className="ws-mlabel">Grade reference</span>
                  <PostRefPicker
                    projectId={projectId}
                    disabled={busy}
                    strength={eff.post_ref_strength}
                    onStrength={(v) => void saveProjectOnly({ post_ref_strength: v }, "Grade strength")}
                    value={eff.post_ref_asset_id}
                    onChange={(id) => void saveProjectOnly({ post_ref_asset_id: id }, "Grade reference")}
                    mode={eff.post_ref_mode}
                    onMode={(m) => void saveProjectOnly({ post_ref_mode: m }, "Grade mode")}
                  />
                </div>
              )}
            </div>

            <div className="ws-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <span className="qs-sechead" style={{ marginTop: 0 }}>Default delivery format</span>
              <div>
                <span className="qs-exp-label">Format</span>
                <div className="qs-exp-seg">
                  {VIDEO_FORMATS.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      className={eff.render_output.format === f.id ? "on" : ""}
                      onClick={() => saveOutputPatch({ format: f.id as VideoFormatId })}
                    >
                      <span className="t">{f.label}</span>
                      <span className="s">.{f.ext}</span>
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <span className="qs-exp-label">Size</span>
                <div className="qs-exp-seg">
                  <button
                    type="button"
                    className={eff.render_output.resolution === null ? "on" : ""}
                    onClick={() => saveOutputPatch({ resolution: null })}
                  >
                    <span className="t">Timeline</span>
                  </button>
                  {RESOLUTIONS.map((r) => (
                    <button
                      key={r.value}
                      type="button"
                      className={eff.render_output.resolution === r.value ? "on" : ""}
                      onClick={() => saveOutputPatch({ resolution: r.value })}
                    >
                      <span className="t num">{r.label}</span>
                    </button>
                  ))}
                </div>
              </div>
              <p className="qs-fine" style={{ marginTop: 0 }}>
                Current default: <span className="mono">{describeOutput(eff.render_output)}</span>
              </p>
            </div>
          </div>
        )}
      </div>
    </ModalShell>
  );
}

function fmtBytes(n: number): string {
  if (!n) return "no media yet";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}
