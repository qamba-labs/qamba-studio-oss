// New preset, or the one a card / take / the composer is about to save.
// Samples are image or video files: dropped, picked, or already attached.
import React, { useEffect, useState } from "react";
import { Bookmark, Image as ImageIcon, Trash2, Upload, X } from "lucide-react";
import ModalShell from "./ModalShell";
import VideoPreviewThumb from "../ui/VideoPreviewThumb";
import { assetUrl } from "../../lib/db/assets";
import {
  addPresetSampleFromAsset, addPresetSampleFromFile, fileKind, listPresetTags,
  loadPresetSamples, removePresetSample, savePromptPreset, setPresetCover,
} from "../../lib/db/promptPresets";
import type { PresetSample } from "../../lib/db/promptPresets";
import type { PromptPreset } from "../../lib/db/types";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";

export default function PromptPresetDialog({
  presetId, projectId, draft, sampleAssetId,
}: {
  presetId?: string;
  projectId?: string | null;
  draft?: Partial<PromptPreset>;
  sampleAssetId?: string;
}) {
  const close = useWorkspaceStore((s) => s.closeModal);
  const [name, setName] = useState(draft?.name ?? "");
  const [prompt, setPrompt] = useState(draft?.prompt ?? "");
  const [negative, setNegative] = useState(draft?.negative ?? "");
  const [kind, setKind] = useState<"image" | "video">(draft?.kind ?? "video");
  const [scope, setScope] = useState<"studio" | "project">(draft?.project_id ? "project" : "studio");
  const [tags, setTags] = useState<string[]>(draft?.tags ?? []);
  const [draftTag, setDraftTag] = useState("");
  const [known, setKnown] = useState<string[]>([]);
  const [samples, setSamples] = useState<PresetSample[]>([]);
  const [id, setId] = useState<string | null>(presetId ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { void listPresetTags().then(setKnown); }, [tags.length]);
  useEffect(() => { if (presetId) void refresh(presetId); }, [presetId]);

  const refresh = async (preset: string) => {
    const map = await loadPresetSamples([preset]);
    setSamples(map.get(preset) ?? []);
  };

  const ensure = async (): Promise<string> => {
    if (id) return id;
    const saved = await savePromptPreset({
      name: name.trim() || "Untitled preset",
      prompt,
      negative: negative.trim() || null,
      kind,
      tags,
      project_id: scope === "project" ? (projectId ?? null) : null,
      recipe: draft?.recipe ?? {},
      source: draft?.source ?? "manual",
      source_asset_id: draft?.source_asset_id ?? sampleAssetId ?? null,
      source_job_id: draft?.source_job_id ?? null,
    }, sampleAssetId ? [sampleAssetId] : undefined);
    setId(saved.id);
    setName(saved.name);
    await refresh(saved.id);
    return saved.id;
  };

  const addTag = (raw: string) => {
    const t = raw.trim().replace(/,$/, "");
    if (!t) return;
    setTags((prev) => prev.some((x) => x.toLowerCase() === t.toLowerCase()) ? prev : [...prev, t]);
    setDraftTag("");
  };

  const onFiles = async (list: FileList | File[] | null) => {
    const files = Array.from(list ?? []);
    if (!files.length) return;
    setBusy(true);
    setErr(null);
    try {
      const preset = await ensure();
      for (const file of files) {
        if (!fileKind(file)) { setErr("Only image and video files can be samples."); continue; }
        await addPresetSampleFromFile(preset, file, { cover: samples.length === 0 });
      }
      await refresh(preset);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!name.trim() || !prompt.trim()) { setErr("A preset needs a name and a prompt."); return; }
    setBusy(true);
    setErr(null);
    try {
      const saved = await savePromptPreset({
        id: id ?? undefined,
        name: name.trim(),
        prompt,
        negative: negative.trim() || null,
        kind,
        tags,
        project_id: scope === "project" ? (projectId ?? null) : null,
        recipe: draft?.recipe ?? {},
        source: draft?.source ?? "manual",
        source_asset_id: draft?.source_asset_id ?? null,
        source_job_id: draft?.source_job_id ?? null,
      }, id ? undefined : (sampleAssetId ? [sampleAssetId] : undefined));
      setId(saved.id);
      close();
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const suggestions = known.filter((t) =>
    t.toLowerCase().includes(draftTag.trim().toLowerCase()) && !tags.some((x) => x.toLowerCase() === t.toLowerCase()),
  ).slice(0, 6);

  return (
    <ModalShell icon={<Bookmark size={16} />} title={presetId ? "Edit prompt preset" : "New prompt preset"} onClose={close}
      context={kind} width={640}
      footer={<>
        <span className="sum">{err ?? "Samples are copied into the studio library."}</span>
        <button className="ws-primary" disabled={busy} onClick={() => void save()}>Save preset</button>
      </>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}
           onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }}
           onDrop={(e) => { e.preventDefault(); void onFiles(e.dataTransfer.files); }}>
        <input className="ws-input" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <textarea className="ws-input" rows={4} placeholder="Prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        <input className="ws-input" placeholder="Negative (optional)" value={negative ?? ""} onChange={(e) => setNegative(e.target.value)} />
        <div style={{ display: "flex", gap: 8 }}>
          {(["video", "image"] as const).map((k) => (
            <button key={k} className={"ws-ghost" + (kind === k ? " on" : "")} onClick={() => setKind(k)}>{k}</button>
          ))}
          <button className={"ws-ghost" + (scope === "studio" ? " on" : "")} onClick={() => setScope("studio")}>Studio-wide</button>
          {projectId && (
            <button className={"ws-ghost" + (scope === "project" ? " on" : "")} onClick={() => setScope("project")}>This project</button>
          )}
        </div>
        <div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {tags.map((t) => (
              <button key={t} className="ws-ghost" onClick={() => setTags(tags.filter((x) => x !== t))}>
                {t} <X size={11} />
              </button>
            ))}
          </div>
          <input className="ws-input" style={{ marginTop: 6 }} placeholder="Tag, then Enter"
            value={draftTag}
            onChange={(e) => setDraftTag(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === ",") { e.preventDefault(); addTag(draftTag); }
              if (e.key === "Backspace" && !draftTag) setTags(tags.slice(0, -1));
            }} />
          {!!draftTag && !!suggestions.length && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
              {suggestions.map((t) => (
                <button key={t} className="ws-ghost" onClick={() => addTag(t)}>{t}</button>
              ))}
            </div>
          )}
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {samples.map((s) => {
            const url = assetUrl(s.asset);
            const video = s.asset.kind === "video" || s.asset.kind === "render";
            return (
              <div key={s.asset.id} style={{ width: 96 }}>
                <div style={{ height: 72, borderRadius: 8, overflow: "hidden", background: "rgba(255,255,255,.04)" }}>
                  {video ? <VideoPreviewThumb src={url ?? undefined} /> : url ? <img src={url} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <ImageIcon size={16} />}
                </div>
                <button className="ws-ghost" onClick={() => id && void setPresetCover(id, s.asset.id).then(() => refresh(id))}>
                  {s.role === "cover" ? "Cover" : "Set cover"}
                </button>
                <button className="ws-ghost" title="Remove sample" onClick={() => id && void removePresetSample(id, s.asset.id).then(() => refresh(id))}>
                  <Trash2 size={11} />
                </button>
              </div>
            );
          })}
          <label className="ws-ghost" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Upload size={13} /> Add image or video
            <input type="file" hidden accept="image/*,video/*" multiple onChange={(e) => void onFiles(e.target.files)} />
          </label>
        </div>
      </div>
    </ModalShell>
  );
}
