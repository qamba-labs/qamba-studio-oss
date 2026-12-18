// "Start from a video you have": the dialog the projects home and the
// new-project dialog both open. It owns the choices (title, kind, whether to
// split at each cut) and the progress list; the work itself is
// `lib/importVideo.ts`, which creates the project, finds the cuts, copies the
// files into the project's folder and lays the clips on the Main cut.
// On success it opens the episode's timeline.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, Check, Film, Loader2, Plus, Trash2, Upload, X } from "lucide-react";
import ModalShell from "./ModalShell";
import {
  filePhaseLabel, isVideoFile, orderImportFiles, overallProgress, runVideoImport, titleFromFiles,
  type ImportState,
} from "../../lib/importVideo";
import "../../styles/qs-pages.css";

type Kind = "film" | "series" | "music_video";

const KINDS: { id: Kind; label: string }[] = [
  { id: "film", label: "Film" },
  { id: "series", label: "Series" },
  { id: "music_video", label: "Music video" },
];

const fmtBytes = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(0)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;

export default function ImportVideoDialog({
  initialFiles = [], defaults, z, onClose,
}: {
  initialFiles?: File[];
  defaults?: { medium?: Kind; title?: string };
  z?: number;
  onClose: () => void;
}) {
  const nav = useNavigate();
  const [files, setFiles] = useState<File[]>(() => orderImportFiles(initialFiles.filter(isVideoFile)));
  const [skipped, setSkipped] = useState(() => initialFiles.length - initialFiles.filter(isVideoFile).length);
  const [title, setTitle] = useState(defaults?.title ?? "");
  const [medium, setMedium] = useState<Kind>(defaults?.medium ?? "film");
  const [split, setSplit] = useState(true);
  const [state, setState] = useState<ImportState | null>(null);
  const [drag, setDrag] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const pick = useRef<HTMLInputElement | null>(null);
  const running = !!state && state.phase !== "failed" && state.phase !== "done";

  const add = (list: FileList | File[] | null) => {
    if (!list?.length) return;
    const all = Array.from(list);
    const vids = all.filter(isVideoFile);
    setSkipped((s) => s + all.length - vids.length);
    setFiles((cur) => {
      const seen = new Set(cur.map((f) => `${f.name}:${f.size}`));
      return orderImportFiles([...cur, ...vids.filter((f) => !seen.has(`${f.name}:${f.size}`))]);
    });
  };

  // Stop an import in flight if the dialog goes away (route change, Escape).
  useEffect(() => () => abort.current?.abort(), []);

  const start = async () => {
    if (!files.length || running) return;
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      const res = await runVideoImport(files, {
        title: title.trim() || titleFromFiles(files), medium, splitShots: split, signal: ctl.signal,
      }, setState);
      const href = `/project/${res.projectId}/ep/${res.episodeId}/timeline`;
      nav(href);
      // The URL now names the project, so a routed job lands on its plane.
      // Ingest draws the waveform and confirms the size — the same follow-up
      // every library upload gets. Best effort: the clips are already placed.
      void import("../../lib/db/jobs").then(({ enqueueJob }) => Promise.all(res.assetIds.map((id) =>
        enqueueJob({ kind: "asset_ingest", lane: "cpu", priority: 60, payload: { asset_id: id } })
          .catch(() => null))));
      onClose();
    } catch {
      /* the state already says what failed */
    } finally {
      abort.current = null;
    }
  };

  const total = useMemo(() => files.reduce((n, f) => n + f.size, 0), [files]);
  const pct = state ? overallProgress(state) : 0;
  const placeholder = files.length ? titleFromFiles(files) : "Named after the first video";

  const footer = state ? (
    <>
      <span className="sum">
        {state.phase === "creating" && "Creating the project…"}
        {state.phase === "files" && `${state.files.filter((f) => f.phase === "done").length} of ${state.files.length} ready`}
        {state.phase === "placing" && "Laying the clips on the cut…"}
        {state.phase === "done" && `Done. ${state.clips ?? 0} clip${state.clips === 1 ? "" : "s"} on the cut.`}
        {state.phase === "failed" && (
          <span className="qs-imp-err" role="alert"><AlertTriangle size={14} aria-hidden="true" />
            {state.error ?? "The import stopped."}
            {state.projectId ? " The project was created and is in your projects." : ""}
          </span>
        )}
      </span>
      {running
        ? <button type="button" className="ws-ghost" onClick={() => abort.current?.abort()}>Stop</button>
        : (
          <>
            {state.phase === "failed" && state.projectId && state.episodeId && (
              <button type="button" className="ws-ghost"
                      onClick={() => { nav(`/project/${state.projectId}/ep/${state.episodeId}/timeline`); onClose(); }}>
                Open the project
              </button>
            )}
            <button type="button" className="ws-primary" onClick={onClose}>Close</button>
          </>
        )}
    </>
  ) : (
    <>
      <span className="sum">
        {files.length
          ? `${files.length} video${files.length === 1 ? "" : "s"}, ${fmtBytes(total)}. ${split ? "Each cut becomes its own shot." : "One clip per video."}`
          : "Nothing is uploaded until you press Import."}
      </span>
      <button type="button" className="ws-ghost" onClick={onClose}>Cancel</button>
      <button type="button" className="ws-primary" disabled={!files.length} onClick={() => void start()}>
        <Upload size={14} aria-hidden="true" /> Import {files.length > 1 ? `${files.length} videos` : "video"}
      </button>
    </>
  );

  return (
    <ModalShell icon={<Film size={16} />} title="Start from a video you have" width={640} z={z}
                context="Bring a finished cut or loose clips. They land on the timeline in order, ready to edit."
                onClose={running ? () => abort.current?.abort() : onClose}
                footer={footer}>
      <div className="ws-modal-body qs-imp">
        {!state && (
          <>
            <div className={"qs-imp-drop" + (drag ? " on" : "")}
                 onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDrag(true); } }}
                 onDragLeave={() => setDrag(false)}
                 onDrop={(e) => { e.preventDefault(); setDrag(false); add(e.dataTransfer.files); }}>
              {files.length === 0 ? (
                <button type="button" className="qs-imp-empty" onClick={() => pick.current?.click()}>
                  <Film size={20} aria-hidden="true" />
                  <span className="t">Choose videos, or drop them here</span>
                  <span className="d">MP4, MOV or WebM. Several files go on the cut in name order.</span>
                </button>
              ) : (
                <ul className="qs-imp-list" aria-label="Videos to import">
                  {files.map((f, i) => (
                    <li key={`${f.name}:${f.size}`} className="qs-imp-row">
                      <span className="qs-imp-n num" aria-hidden="true">{i + 1}</span>
                      <span className="qs-imp-name">{f.name}</span>
                      <span className="qs-imp-size num">{fmtBytes(f.size)}</span>
                      <button type="button" className="qs-imp-x" aria-label={`Remove ${f.name}`}
                              onClick={() => setFiles((cur) => cur.filter((x) => x !== f))}>
                        <Trash2 size={14} />
                      </button>
                    </li>
                  ))}
                  <li>
                    <button type="button" className="qs-imp-more" onClick={() => pick.current?.click()}>
                      <Plus size={14} aria-hidden="true" /> Add more
                    </button>
                  </li>
                </ul>
              )}
              <input ref={pick} type="file" accept="video/*,.mkv,.mov,.m4v" multiple hidden
                     onChange={(e) => { add(e.target.files); e.target.value = ""; }} />
            </div>
            {skipped > 0 && (
              <p className="qs-imp-note">{skipped} file{skipped === 1 ? " is" : "s are"} not a video and {skipped === 1 ? "was" : "were"} left out.</p>
            )}

            <div className="qs-imp-field">
              <label htmlFor="qs-imp-title">Project name</label>
              <input id="qs-imp-title" className="ws-input" value={title} placeholder={placeholder}
                     onChange={(e) => setTitle(e.target.value)} maxLength={120} />
            </div>
            <div className="qs-imp-field">
              <span id="qs-imp-kind">Kind</span>
              <div className="qs-seg" role="radiogroup" aria-labelledby="qs-imp-kind">
                {KINDS.map((k) => (
                  <button key={k.id} type="button" role="radio" aria-checked={medium === k.id}
                          className={medium === k.id ? "on" : ""} onClick={() => setMedium(k.id)}>{k.label}</button>
                ))}
              </div>
            </div>
            <label className="qs-imp-switchrow">
              <span className="txt">
                <span className="t">Split into shots at each cut</span>
                <span className="d">Finds every hard cut first, so each shot can be retaken, extended or swapped on its own.</span>
              </span>
              <button type="button" role="switch" aria-checked={split} className={"qs-switch" + (split ? " on" : "")}
                      onClick={() => setSplit((s) => !s)}><i /></button>
            </label>
          </>
        )}

        {state && (
          <div className="qs-imp-run" aria-live="polite">
            <div className="qs-imp-total" role="progressbar" aria-valuemin={0} aria-valuemax={100}
                 aria-valuenow={Math.round(pct * 100)} aria-label="Import progress">
              <i style={{ transform: `scaleX(${pct})` }} />
            </div>
            <ul className="qs-imp-list" aria-label="Import progress by video">
              {state.files.map((f, i) => (
                <li key={i} className={"qs-imp-row prog " + f.phase}>
                  <span className="qs-imp-n" aria-hidden="true">
                    {f.phase === "done" ? <Check size={14} />
                      : f.phase === "failed" ? <X size={14} />
                      : f.phase === "waiting" ? <span className="num">{i + 1}</span>
                      : <Loader2 size={14} className="ns-spin" />}
                  </span>
                  <span className="qs-imp-name">
                    {f.name}
                    <span className="sub">{filePhaseLabel(f)}</span>
                  </span>
                  {(f.phase === "cuts" || f.phase === "uploading") && (
                    <span className="qs-imp-bar" aria-hidden="true"><i style={{ transform: `scaleX(${f.progress})` }} /></span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </ModalShell>
  );
}
