// "Add sound at 0:08.6" — the timeline's way into the audio & voice studio.
//
// The studio used to be one of the icon rail's six panels; in Edit mode it
// opens from the toolbar's Add sound (and the phone's Sound bar), as a glass
// popover over the timeline that grows from the playhead. It is the same
// studio — voice, music, an effect, sound written from the picture, and the
// project's audio library — with one difference that is the point of opening
// it here: a finished row's button is Place, which puts it on the timeline at
// the time the popover opened at.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { supabase } from "../../lib/supabase";
import { loadAssets } from "../../lib/db/assets";
import { loadCatalog } from "../../lib/catalog";
import { loadRecentJobs } from "../../lib/db/jobs";
import { AudioVoiceStudio } from "../shell/AudioVoiceStudio";
import {
  AUDIO_OUTPUT_KINDS, dragData, loadCast, selectIn, useAudioPreview,
} from "../shell/ContextPanel";
import { useEditUi } from "./editUiStore";
import type { Asset, Job, ModelCatalogRow } from "../../lib/db/types";
import type { ProjectSettings } from "../../lib/projectSettings";

const fmt = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};

export default function AddSoundPopover({ projectId }: { projectId: string }) {
  const open = useEditUi((s) => s.addSound);
  if (!open) return null;
  return <Popover projectId={projectId} atMs={open.atMs} tab={open.tab} />;
}

function Popover({ projectId, atMs, tab }: { projectId: string; atMs: number; tab?: string }) {
  const ws = useWorkspaceStore();
  const close = useEditUi((s) => s.closeAddSound);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number; origin: string } | null>(null);
  const [note, setNote] = useState<{ msg: string; bad: boolean } | null>(null);
  const { playingId, toggle } = useAudioPreview();

  // Anchored above the timeline, over the playhead, and kept inside the
  // window. Measured once on open: the popover is about the instant it was
  // opened at, so it does not chase a playhead that moves afterwards.
  useLayoutEffect(() => {
    const W = Math.min(452, window.innerWidth - 24);
    const tl = document.querySelector<HTMLElement>(".qs-tl");
    const head = document.querySelector<HTMLElement>(".qs-tl .qs-head");
    const tlTop = tl?.getBoundingClientRect().top ?? window.innerHeight - 300;
    const hx = head?.getBoundingClientRect().left ?? window.innerWidth / 2;
    const left = Math.max(12, Math.min(window.innerWidth - W - 12, hx - 120));
    const phone = window.innerWidth <= 720;
    setPos({
      left: phone ? 12 : left,
      bottom: phone ? 12 : Math.max(12, window.innerHeight - tlTop + 10),
      origin: `${Math.max(0, hx - left)}px 100%`,
    });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]')) return;   // a modal owns Escape
      close();
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      // Its own menus and the dialogs it opens are not "outside" it.
      if (!t?.closest || t.closest(".qs-addsound, .ws-menu, .ws-scrim, [role='dialog'], .ws-hover")) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [close]);

  const { data: jobsData } = useLiveQuery(
    () => loadRecentJobs(60), ["jobs"], [projectId], 400, 0, { minIntervalMs: 1500 });
  const jobs = useMemo(() => (jobsData ?? []) as Job[], [jobsData]);
  const { data: cast } = useLiveQuery(
    () => loadCast(projectId), ["bible_entries", "bible_assets"], [projectId], 400, 0, { minIntervalMs: 2000 });
  const { data: catalog } = useLiveQuery(() => loadCatalog(), [], []);
  const { data: recent } = useLiveQuery(
    () => loadAssets({ projectId, limit: 24 }), ["assets"], [projectId], 400, 0, { minIntervalMs: 2000 });
  const { data: project } = useLiveQuery(
    async () => (await supabase.from("projects").select("settings").eq("id", projectId).maybeSingle()).data as
      { settings?: ProjectSettings } | null,
    ["projects"], [projectId]);
  // The studio resolves a job's output through one map, as the old panel did.
  const outKey = useMemo(() => [...new Set(jobs
    .filter((j) => AUDIO_OUTPUT_KINDS.has(j.kind))
    .map((j) => j.output_asset_id).filter(Boolean) as string[])].sort().join(","), [jobs]);
  const { data: outs } = useLiveQuery(
    () => selectIn<Asset>("assets", "id", outKey ? outKey.split(",") : []), [], [outKey]);
  const assetById = useMemo(() => new Map<string, Asset>([
    ...(cast?.assetById ?? []), ...((outs ?? []).map((a) => [a.id, a] as [string, Asset])),
  ]), [cast, outs]);
  const settings = project?.settings;

  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 5000);
    return () => clearTimeout(t);
  }, [note]);

  if (!pos) return null;
  return createPortal(
    <div ref={ref} className="qs-addsound qs-pop" role="dialog" aria-label={`Add sound at ${fmt(atMs)}`}
         style={{ left: pos.left, bottom: pos.bottom, transformOrigin: pos.origin }}>
      <div className="qs-addsound-head">
        <h2>Add sound at <span className="num">{fmt(atMs)}</span></h2>
        <button type="button" aria-label="Close" title="Close (Esc)" onClick={close}><X size={16} /></button>
      </div>
      {note && (
        <div className={"qs-addsound-note" + (note.bad ? " bad" : "")} role="status" onClick={() => setNote(null)}>
          {note.msg}
        </div>
      )}
      <div className="qs-addsound-body ns-scroll">
        <AudioVoiceStudio
          projectId={projectId}
          say={(msg, bad = true) => setNote({ msg, bad })}
          jobs={jobs}
          assetById={assetById}
          cast={(cast?.entries ?? []).filter((e) => e.kind === "character")}
          catalog={(catalog ?? []) as ModelCatalogRow[]}
          recentAssets={(recent ?? []) as Asset[]}
          playingId={playingId}
          toggle={toggle}
          onDrag={dragData}
          onOpen={(id) => ws.openModal({ kind: "asset", assetId: id })}
          llmBackend={settings?.director_backend || "auto"}
          placeAt={atMs}
          initialTab={(tab as "voice" | "sfx" | "music" | "v2a" | "library" | undefined) ?? "sfx"}
        />
      </div>
    </div>,
    document.body,
  );
}
