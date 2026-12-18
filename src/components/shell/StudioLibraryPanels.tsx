// The Prompts and Bible library tabs inside Library view.
import React, { useEffect, useState } from "react";
import { Film, Image as ImageIcon, Trash2 } from "lucide-react";
import VideoPreviewThumb from "../ui/VideoPreviewThumb";
import { assetUrl } from "../../lib/db/assets";
import { deletePromptPreset, loadPresetSamples, loadPromptPresets } from "../../lib/db/promptPresets";
import type { PresetSample } from "../../lib/db/promptPresets";
import { loadLibraryBible } from "../../lib/db/libraryBible";
import { presetToGenPreset } from "../../lib/genRecipe";
import { studioRows } from "../../lib/studioLibrary";
import type { Asset, LibraryBibleEntry, PromptPreset } from "../../lib/db/types";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";

export function PromptLibraryPanel({ projectId }: { projectId: string | null }) {
  const ws = useWorkspaceStore();
  const [rows, setRows] = useState<PromptPreset[]>([]);
  const [samples, setSamples] = useState<Map<string, PresetSample[]>>(new Map());
  const [kind, setKind] = useState<"" | "image" | "video">("");
  const [tag, setTag] = useState("");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  const reload = () => {
    void loadPromptPresets({
      projectId, kind: kind || undefined, tag: tag || undefined, search: search || undefined,
    }).then(async (list) => {
      setRows(list);
      setSamples(await loadPresetSamples(list.map((p) => p.id)));
    });
  };
  useEffect(reload, [projectId, kind, tag, search]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button className="ws-primary" onClick={() => ws.openModal({ kind: "promptPreset", projectId })}>New preset</button>
        <input className="ws-input" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
        <input className="ws-input" placeholder="Tag" value={tag} onChange={(e) => setTag(e.target.value)} />
        {(["", "image", "video"] as const).map((k) => (
          <button key={k || "all"} className={"ws-ghost" + (kind === k ? " on" : "")} onClick={() => setKind(k)}>{k || "All"}</button>
        ))}
      </div>
      <div className="ws-libgrid">
        {rows.map((p) => {
          const mine = samples.get(p.id) ?? [];
          const cover = mine.find((s) => s.role === "cover") ?? mine[0];
          const url = cover ? assetUrl(cover.asset) : null;
          const video = cover && (cover.asset.kind === "video" || cover.asset.kind === "render");
          return (
            <div key={p.id} className="ws-libcard" style={{ textAlign: "left" }}>
              <button className="ws-libthumb" onClick={() => setOpen(open === p.id ? null : p.id)} style={{ display: "block", width: "100%" }}>
                {cover && video ? <VideoPreviewThumb src={url ?? undefined} />
                  : url ? <img src={url} alt="" /> : <ImageIcon size={20} />}
                <span className="ws-badge">{p.kind}</span>
                {mine.length > 1 && <span className="ws-badge" style={{ left: 8 }}>+{mine.length - 1}</span>}
              </button>
              <div style={{ padding: "8px 10px 10px" }}>
                <div style={{ fontWeight: 600 }}>{p.name}</div>
                <div className="mono" style={{ fontSize: 10.5, color: "var(--low)" }}>{p.tags.join(" · ")}</div>
              </div>
              {open === p.id && (
                <div style={{ padding: "0 10px 10px", display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: 12.5 }}>{p.prompt}</div>
                  <div style={{ display: "flex", gap: 6, overflow: "auto" }}>
                    {mine.map((s) => {
                      const u = assetUrl(s.asset);
                      const v = s.asset.kind === "video" || s.asset.kind === "render";
                      return (
                        <div key={s.asset.id} style={{ width: 72, flex: "none" }}>
                          {v ? <VideoPreviewThumb src={u ?? undefined} /> : u ? <img src={u} alt="" style={{ width: 72, height: 48, objectFit: "cover" }} /> : null}
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button className="ws-ghost" onClick={() => void presetToGenPreset(p).then((g) => ws.reuseGeneration(g))}>Apply in composer</button>
                    <button className="ws-ghost" onClick={() => ws.openModal({ kind: "promptPreset", presetId: p.id, projectId, draft: p })}>Edit</button>
                    <button className="ws-ghost" onClick={() => void deletePromptPreset(p.id).then(reload)}><Trash2 size={12} /></button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {!rows.length && <div className="ws-empty">No prompt presets yet.</div>}
    </div>
  );
}

export function BibleLibraryPanel({ projectId }: { projectId: string | null }) {
  const ws = useWorkspaceStore();
  const [rows, setRows] = useState<LibraryBibleEntry[]>([]);
  const [kind, setKind] = useState("");
  useEffect(() => {
    void loadLibraryBible(kind ? { kind: kind as LibraryBibleEntry["kind"] } : {}).then(setRows);
  }, [kind]);
  const links = studioRows("library_bible_assets");
  const assets = new Map(studioRows("studio_assets").map((a) => [String(a.id), a as Asset]));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", gap: 8 }}>
        {["", "character", "environment", "prop", "style", "lore"].map((k) => (
          <button key={k || "all"} className={"ws-ghost" + (kind === k ? " on" : "")} onClick={() => setKind(k)}>{k || "All"}</button>
        ))}
        {projectId && (
          <button className="ws-primary" onClick={() => ws.openModal({ kind: "libraryImport", projectId, bibleKind: kind || undefined })}>
            Add to this project
          </button>
        )}
      </div>
      <div className="ws-entrygrid">
        {rows.map((e) => {
          const sheet = links.filter((l) => l.entry_id === e.id).map((l) => assets.get(String(l.asset_id))).filter(Boolean) as Asset[];
          const cover = sheet[0];
          return (
            <div key={e.id} className="ws-entrycard">
              <div style={{ height: 120, background: "rgba(255,255,255,.04)" }}>
                {cover && assetUrl(cover) ? <img src={assetUrl(cover) ?? ""} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <Film size={18} />}
              </div>
              <div style={{ padding: 8 }}>
                <div style={{ fontWeight: 600 }}>{e.name}</div>
                <div className="mono" style={{ fontSize: 10.5 }}>{e.kind}{sheet.length ? ` · ${sheet.length} refs` : ""}</div>
              </div>
            </div>
          );
        })}
      </div>
      {!rows.length && <div className="ws-empty">The global Bible is empty.</div>}
    </div>
  );
}
