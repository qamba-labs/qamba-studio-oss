// The episode's CUE SHEET (COSTU-59): music, ambience, effects and deliberate
// silence per scene — derived from the composer's score, rendered at each
// cue's own length, placed on the cut with ducking under dialogue. The
// decisions live on the worker (worker/cue_sheet.py); this screen EDITS cues
// (through the golden-pinned twin in lib/cueSheet.ts) and queues the four
// `cue_sheet` operations. Nothing renders or places until a button says so.
import React from "react";
import { AudioLines, Layers, ListChecks, Loader2, Lock, Play, RefreshCw, Unlock, Wand2 } from "lucide-react";
import ModalShell from "./ModalShell";
import { mediaUrl, supabase } from "../../lib/supabase";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { enqueueJob } from "../../lib/db/jobs";
import { timelinesForEpisode } from "../../lib/db/timeline";
import {
  BACKEND_IDS, KIND_LABEL, KINDS, POLICIES, STATUS_TONE, applyCuePatch, withCue,
  type Cue, type CueSheet,
} from "../../lib/cueSheet";

type Op = "derive" | "render" | "place" | "check";

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/** Seams for the review harness (`/ui/cuesheet`): a review screen must not be
 *  able to queue GPU work or write a storyboard by being opened, and it has no
 *  session to read one with. The app passes none of them. */
export interface CueSheetSeams {
  load?: () => Promise<{ sheet: CueSheet; score: unknown; timelines: { id: string; name?: string }[];
                          jobs: { id: string; status: string; payload?: unknown; error_msg?: string | null }[] }>;
  enqueue?: (payload: Record<string, unknown>) => Promise<void>;
  saveSheet?: (sheet: CueSheet) => Promise<void>;
}

export default function CueSheetModal({ storyboardId, episodeId, projectId, onClose, seams }: {
  storyboardId: string; episodeId: string; projectId?: string | null; onClose: () => void;
  seams?: CueSheetSeams;
}) {
  const { data, loading, error, reload } = useLiveQuery(async () => {
    if (seams?.load) return seams.load();
    const { data: sb, error: e } = await supabase.from("storyboards")
      .select("id,audio_meta").eq("id", storyboardId).single();
    if (e) throw e;
    const tls = await timelinesForEpisode(episodeId);
    const { data: jobs } = await supabase.from("jobs")
      .select("id,status,payload,error_msg,created_at").eq("kind", "cue_sheet")
      .eq("episode_id", episodeId).order("created_at", { ascending: false }).limit(4);
    return { sheet: ((sb?.audio_meta as any)?.cue_sheet ?? {}) as CueSheet,
             score: (sb?.audio_meta as any)?.score ?? null, timelines: tls, jobs: jobs ?? [] };
  }, ["storyboards", "jobs", "timelines"], [storyboardId, episodeId]);

  const [tl, setTl] = React.useState<string>("");
  const [busy, setBusy] = React.useState<Op | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const [open, setOpen] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!tl && data?.timelines?.length) setTl(data.timelines[0].id);
  }, [data, tl]);

  const sheet = data?.sheet ?? {};
  const cues: Cue[] = sheet.cues ?? [];
  const byScene = React.useMemo(() => {
    const m = new Map<string, Cue[]>();
    for (const c of cues) {
      const k = c.scene_slug || "—";
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(c);
    }
    return [...m.entries()];
  }, [cues]);

  async function queue(op: Op) {
    setBusy(op); setNote(null);
    try {
      const payload: Record<string, unknown> = { op, storyboard_id: storyboardId,
                                                 label: `cue sheet · ${op}` };
      if (op === "place" || op === "check" || op === "derive") {
        if (tl) payload.timeline_id = tl;
        else if (op !== "derive") throw new Error("pick a timeline first");
      }
      if (seams?.enqueue) await seams.enqueue(payload);
      else await enqueueJob({ kind: "cue_sheet", lane: "cpu", payload, priority: 5,
                              project_id: projectId ?? undefined, episode_id: episodeId });
      setNote(op === "render" ? "Render queued — each cue becomes its own job on the GPU."
        : `${op[0].toUpperCase()}${op.slice(1)} queued.`);
    } catch (e) {
      setNote(String((e as Error).message ?? e));
    } finally { setBusy(null); }
  }

  async function edit(cue: Cue, patch: Record<string, unknown>) {
    const [next, errs] = applyCuePatch(cue, patch, { by: "user", now: new Date().toISOString() });
    if (errs.length) { setNote(errs.join("; ")); return; }
    if (seams?.saveSheet) { await seams.saveSheet(withCue(sheet, next)); reload(); return; }
    // Merge into the CURRENT audio_meta — a score or a master track written
    // meanwhile by a job must not be overwritten by this screen's copy.
    const { data: cur } = await supabase.from("storyboards").select("audio_meta")
      .eq("id", storyboardId).single();
    const meta = { ...((cur?.audio_meta as object) ?? {}) } as Record<string, any>;
    const live: CueSheet = meta.cue_sheet ?? sheet;
    meta.cue_sheet = withCue(live, next);
    const { error: e } = await supabase.from("storyboards").update({ audio_meta: meta })
      .eq("id", storyboardId);
    if (e) setNote(e.message); else reload();
  }

  const last = data?.jobs?.[0];
  const lastResult = (last?.payload as any)?.result;

  return (
    <ModalShell icon={<AudioLines size={16} />} title="Cue sheet" tall width={880}
                context={`${cues.length} cues · ${data?.score ? "score written" : "no composer score yet"}`}
                loading={loading && !data} loadError={error ?? null}
                onClose={onClose}
                footer={
                  <div className="cs-foot">
                    <select className="ws-select" value={tl} onChange={(e) => setTl(e.target.value)}
                            title="The cut to resolve against, place on and check">
                      {(data?.timelines ?? []).map((t: any) => (
                        <option key={t.id} value={t.id}>{t.name || "Timeline"}</option>))}
                    </select>
                    <button className="ws-ghost" disabled={!!busy} onClick={() => queue("derive")}
                            title="Build or refresh the sheet from the composer's score. Cues you edited or locked are kept.">
                      {busy === "derive" ? <Loader2 size={14} className="ws-spin" /> : <RefreshCw size={14} />}
                      <span>Derive</span></button>
                    <button className="ws-ghost" disabled={!!busy || !cues.length} onClick={() => queue("render")}
                            title="Queue a render for every cue that needs audio (silence and keep-policy cues render nothing).">
                      {busy === "render" ? <Loader2 size={14} className="ws-spin" /> : <Wand2 size={14} />}
                      <span>Render cues</span></button>
                    <button className="ws-ghost" disabled={!!busy || !cues.length || !tl} onClick={() => queue("place")}
                            title="Put rendered cues on Music / Ambience / SFX lanes with fades, and duck them under dialogue. Clips you moved by hand are kept.">
                      {busy === "place" ? <Loader2 size={14} className="ws-spin" /> : <Layers size={14} />}
                      <span>Place on cut</span></button>
                    <button className="ws-ghost" disabled={!!busy || !tl} onClick={() => queue("check")}
                            title="Report doubled sound, levels against dialogue and unscored gaps.">
                      {busy === "check" ? <Loader2 size={14} className="ws-spin" /> : <ListChecks size={14} />}
                      <span>Check mix</span></button>
                  </div>}>
      {note && <p className="cs-note">{note}</p>}
      {last && (
        <p className="cs-note cs-dim">
          Last: {(last.payload as any)?.op} · {last.status}
          {last.error_msg ? ` — ${last.error_msg}` : ""}
          {lastResult?.findings ? ` · ${lastResult.findings.length} finding(s)` : ""}
          {lastResult?.queued ? ` · ${lastResult.queued.length} queued` : ""}
          {lastResult?.inserted !== undefined ? ` · ${lastResult.inserted} placed` : ""}
        </p>)}
      {!cues.length && !loading && (
        <p className="cs-empty">No cue sheet yet. Derive it from the composer's score — every
          scene gets a music cue (0 intensity is deliberate silence) and, where the take's own
          sound is thin, ambience and effects.</p>)}
      {byScene.map(([slug, list]) => (
        <section key={slug} className="cs-scene">
          <h4>{slug}</h4>
          {list.map((c) => {
            const isOpen = open === c.id;
            return (
              <div key={c.id} className="cs-cue" data-kind={c.kind}>
                <button className="cs-head" onClick={() => setOpen(isOpen ? null : c.id)}>
                  <span className="cs-kind">{KIND_LABEL[c.kind] ?? c.kind}</span>
                  <span className="cs-purpose">{c.purpose || c.prompt || c.id}</span>
                  <span className="mono cs-win">{secs(c.start_ms ?? 0)}–{secs(c.end_ms ?? 0)}</span>
                  {c.kind === "music" && <span className="mono">I{c.intensity ?? 3}</span>}
                  <span className="cs-status" style={{ color: STATUS_TONE[c.status] ?? "#8a93a6" }}>
                    {c.status}{c.needs_review ? " · review" : ""}</span>
                  {c.locked ? <Lock size={12} /> : null}
                </button>
                {isOpen && (
                  <div className="cs-body">
                    {c.asset_id && <AssetPlayer assetId={c.asset_id} />}
                    <div className="cs-grid">
                      <label>Kind
                        <select className="ws-select" value={c.kind}
                                onChange={(e) => edit(c, { kind: e.target.value })}>
                          {KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
                        </select></label>
                      {(c.kind === "music" || c.kind === "silence") && (
                        <label>Intensity {c.intensity ?? 3}
                          <input type="range" min={0} max={5} step={1} value={c.intensity ?? 3}
                                 onChange={(e) => edit(c, { intensity: Number(e.target.value) })} />
                        </label>)}
                      {c.kind !== "silence" && (
                        <label>Backend
                          <select className="ws-select" value={c.backend ?? ""}
                                  onChange={(e) => edit(c, { backend: e.target.value })}>
                            {BACKEND_IDS.map((b) => <option key={b} value={b}>{b}</option>)}
                          </select></label>)}
                      {(c.kind === "ambience" || c.kind === "sfx") && (
                        <label title="keep = the take already carries this sound; sweeten = layer under it; replace = re-score the block (no-dialogue blocks only)">
                          Take's own sound
                          <select className="ws-select" value={c.native_audio_policy ?? "sweeten"}
                                  onChange={(e) => edit(c, { native_audio_policy: e.target.value })}>
                            {POLICIES.map((p) => <option key={p} value={p}>{p}</option>)}
                          </select></label>)}
                      <label>Fade in (ms)
                        <input className="ws-input" type="number" min={0} max={30000} step={100}
                               defaultValue={c.fade_in_ms ?? ""}
                               onBlur={(e) => edit(c, { fade_in_ms: e.target.value })} /></label>
                      <label>Fade out (ms)
                        <input className="ws-input" type="number" min={0} max={30000} step={100}
                               defaultValue={c.fade_out_ms ?? ""}
                               onBlur={(e) => edit(c, { fade_out_ms: e.target.value })} /></label>
                    </div>
                    <label className="cs-wide">Purpose
                      <input className="ws-input" defaultValue={c.purpose ?? ""}
                             onBlur={(e) => edit(c, { purpose: e.target.value })} /></label>
                    <label className="cs-wide">Prompt (leave empty to compose from the theme)
                      <textarea className="ws-input" rows={2} defaultValue={c.prompt ?? ""}
                                onBlur={(e) => edit(c, { prompt: e.target.value })} /></label>
                    <div className="cs-row">
                      <label><input type="checkbox" checked={c.duck !== false}
                                    onChange={(e) => edit(c, { duck: e.target.checked })} /> Duck under dialogue</label>
                      <button className="ws-microbtn" onClick={() => edit(c, { locked: !c.locked })}
                              title="A locked cue is never changed by a re-derivation">
                        {c.locked ? <Unlock size={12} /> : <Lock size={12} />}
                        {c.locked ? " Unlock" : " Lock"}</button>
                      {c.needs_review && (
                        <button className="ws-microbtn" onClick={() => edit(c, { reviewed: true })}
                                title={String(c.needs_review)}>Accept as is</button>)}
                      {c.error && <span className="cs-err">{String(c.error)}</span>}
                    </div>
                  </div>)}
              </div>);
          })}
        </section>))}
    </ModalShell>
  );
}

function AssetPlayer({ assetId }: { assetId: string }) {
  const { data } = useLiveQuery(async () => {
    const { data: a } = await supabase.from("assets").select("b2_key,duration_ms")
      .eq("id", assetId).maybeSingle();
    return a;
  }, ["assets"], [assetId]);
  if (!data?.b2_key) return null;
  return (
    <div className="cs-player">
      <Play size={12} />
      <audio controls preload="none" src={mediaUrl(data.b2_key) ?? undefined} />
      {data.duration_ms ? <span className="mono">{secs(data.duration_ms)}</span> : null}
    </div>);
}
