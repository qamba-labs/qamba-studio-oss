// A character's voice, on their bible sheet — and the dialog that makes a new
// one (board "VoiceClone", phone "PhoneVoice").
//
// WHAT IT REPLACED: one line of grey text reading "no timbre clip yet — one is
// made with the first block". That was never quite true (the clip is made at
// PLAN time, not at render time) and it stopped being true at all when the
// plan became a choice — so the one screen that is entirely about a character
// reported a missing voice as something that would sort itself out, and
// offered nothing.
//
// THE WAYS TO GET ONE, which is why this is a card and a dialog rather than a
// button: record it from the character's own description on a speech engine
// (the DESIGNED voice — the card's engine line and the dialog's "cast voice"
// pane), upload a recording you already have as the timbre anchor, or MAKE A
// VOICE from a recording — your microphone, a file, or the library — and give
// it to a character (the dialog's "New voice" pane, which registers a voice
// clone on the engine you pick). Leaving it alone means each block invents a
// voice per shot, which is the one worth naming because it is invisible until
// you play two blocks back to back.
import React from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle, Check, ChevronDown, ChevronRight, Image as ImageIcon, Loader2, Mic, Pause, Play, Plus, Trash2,
  Upload, X,
} from "lucide-react";
import Dropdown from "../ui/Dropdown";
import BrandIcon from "../ui/BrandIcon";
import AssetPickerModal from "./AssetPickerModal";
import { Z_OVER_MODAL } from "./ModalShell";
import { assetUrl, registerAsset } from "../../lib/db/assets";
import { saveEntry } from "../../lib/db/director";
import { enqueueJob } from "../../lib/db/jobs";
import { createVoiceClone, deleteVoiceClone, loadVoiceClones } from "../../lib/db/voices";
import { EL_VOICES, elVoiceName } from "../../lib/elVoices";
import { probedUploadMeta } from "../../lib/mediaProbe";
import { uploadMedia } from "../../lib/upload";
import { supabase } from "../../lib/supabase";
import { baseName, pickTtsVoice, providerForEntry, TTS_VOICES, voiceRefPayload } from "../../lib/voiceRefs";
import { LOCAL_ENGINES, type DialogueProvider } from "../../lib/speechProviders";
import { useByok } from "../../hooks/useByok";
import { invalidateTables } from "../../hooks/useLiveQuery";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { isDesktop } from "../../lib/desktop";
import type { Brand } from "../../lib/brands";
import type { Asset, BibleEntry, JobLane, VoiceClone } from "../../lib/db/types";
import "../../styles/qs-tools.css";
import "../../styles/qs-tools-cast.css";

/** Every engine this sheet can record a character's timbre clip on.
 *
 *  `DialogueProvider` is the plan-time set (local engines + ElevenLabs);
 *  `openai` is here and not there because it is the per-clip fallback rather
 *  than something an episode is cast on — `resolve_provider` refuses it. */
export type TtsProvider = DialogueProvider | "openai";

const TTS_PROVIDERS: readonly string[] = [...LOCAL_ENGINES, "elevenlabs", "openai"];

const ENGINE_NAMES: Record<string, string> = {
  breeze: "Breeze TTS 2",
  qwen: "Qwen3-TTS 1.7B",
  elevenlabs: "ElevenLabs v3",
  openai: "OpenAI",
};

/** The maker's mark per engine — the AT-A-GLANCE signal on a closed picker,
 *  where the name is small and the logo is what you read. A TABLE, for the
 *  reason the tint table it replaced was one: a second local engine fell
 *  through four nested ternaries and wore OpenAI's colour, so a Qwen-cast
 *  character was indistinguishable from a stock-voice one. */
const ENGINE_BRAND: Record<string, Brand> = {
  breeze: "breeze", qwen: "qwen", elevenlabs: "elevenlabs", openai: "openai",
  fish: "fish", "fish-local": "fish", drama: "fish",
};

/** A stored `doc.voice_provider` read back, or null when it names nothing this
 *  sheet can record on. One parser rather than three copies of the same
 *  disjunction, which is what let a second local engine be missed by two of
 *  them and silently fall back to Breeze. */
const asTtsProvider = (v: unknown): TtsProvider | null => {
  const p = typeof v === "string" ? v.toLowerCase() : "";
  return TTS_PROVIDERS.includes(p) ? (p as TtsProvider) : null;
};

/** Engines whose voice is a DESIGNED CLIP kept at `doc.<engine>_voice`. */
const isLocalEngine = (p: string): boolean =>
  (LOCAL_ENGINES as readonly string[]).includes(p);

export type VoiceJobInfo = {
  id: string;
  kind: string;
  status: string;
  progress: number | null;
  progress_note: string | null;
  error_msg: string | null;
};

const fmtClock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/* ═══════════════════════════════════════════════════ shared small parts ══ */

/**
 * The dialog shell this file and the reference-module flow share: a glass2
 * card under the app's scrim, portalled to <body> at `Z_OVER_MODAL` so it
 * stacks over the entry modal that opened it rather than replacing it.
 *
 * Its own Escape and Tab handling, because ModalShell's only know about
 * ModalShells: listening in the CAPTURE phase and marking the event is what
 * stops one Escape closing both this and the entry modal underneath (ModalShell
 * skips a defaultPrevented press). An open dropdown inside gets the press
 * first — it is the innermost layer.
 */
const openDialogs: symbol[] = [];
export function QsDialog({ label, width, className = "", onClose, children }: {
  label: string; width: number; className?: string; onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const closeRef = React.useRef(onClose);
  closeRef.current = onClose;
  React.useEffect(() => {
    const me = Symbol("qs-dialog");
    openDialogs.push(me);
    const opener = document.activeElement as HTMLElement | null;
    const root = ref.current;
    if (root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (openDialogs[openDialogs.length - 1] !== me || !root) return;
      // A dropdown panel is portalled to <body>; while one is open it owns
      // the press (Dropdown peels itself on Escape).
      if (document.querySelector("body > .ws-menu")) return;
      if (e.key === "Escape") {
        e.preventDefault(); e.stopPropagation();
        const a = document.activeElement as HTMLElement | null;
        if (a && root.contains(a) && (a instanceof HTMLTextAreaElement
          || (a instanceof HTMLInputElement && !["checkbox", "radio", "button", "range"].includes(a.type)))) {
          root.focus({ preventScroll: true });
          return;
        }
        closeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = [...root.querySelectorAll<HTMLElement>(
        "a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])",
      )].filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      const a = document.activeElement;
      if (e.shiftKey && (a === first || a === root)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      const i = openDialogs.indexOf(me);
      if (i >= 0) openDialogs.splice(i, 1);
      if (opener && document.contains(opener)
          && (!document.activeElement || document.activeElement === document.body)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);
  return createPortal(
    <div className="ws-scrim qs-dlgscrim" style={{ zIndex: Z_OVER_MODAL }}
         onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className={`qs-dlg ${className}`} role="dialog" aria-modal="true"
           aria-label={label} tabIndex={-1} style={{ maxWidth: width }}>
        <span className="qs-grab" aria-hidden="true" />
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** `n` bars from a peak list: the loudest sample in each chunk, normalised to
 *  the loudest overall so a quiet recording still reads as speech. */
export function barsFrom(peaks: readonly number[] | null | undefined, n: number): number[] {
  if (!peaks?.length) return [];
  const out: number[] = [];
  const per = peaks.length / n;
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = Math.floor(i * per); j < Math.max(Math.floor((i + 1) * per), Math.floor(i * per) + 1); j++) {
      const v = Math.abs(Number(peaks[Math.min(j, peaks.length - 1)]) || 0);
      if (v > m) m = v;
    }
    out.push(m);
  }
  const top = Math.max(...out, 1e-6);
  return out.map((v) => Math.max(0.14, v / top));
}

/** A waveform of bars; `played` (0..1) is drawn in ink, the rest in --ctl. */
export function Wave({ bars, played = 0, size = "", label }: {
  bars: number[]; played?: number; size?: "" | "lg" | "xl"; label?: string;
}) {
  const flat = !bars.length;
  const list = flat ? Array.from({ length: 48 }, (_, i) => 0.14 + 0.08 * Math.abs(Math.sin(i * 1.7))) : bars;
  const cut = Math.round(played * list.length);
  return (
    <span className={`qs-wave ${size}${flat ? " flat" : ""}`} role="img"
          aria-label={label ?? (flat ? "No recording yet" : "Recording")}>
      {list.map((h, i) => (
        <i key={i} className={!flat && i < cut ? "on" : ""} style={{ height: `${Math.round(h * 100)}%` }} />
      ))}
    </span>
  );
}

/** One <audio> for a card: play/pause, how far through, how long. */
function usePlayer(src: string | null) {
  const el = React.useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = React.useState(false);
  const [pos, setPos] = React.useState(0);
  const [dur, setDur] = React.useState(0);
  React.useEffect(() => {
    if (!src) { setPlaying(false); setPos(0); setDur(0); return; }
    const a = new Audio();
    a.preload = "metadata";
    a.src = src;
    el.current = a;
    const tick = () => setPos(a.currentTime);
    const meta = () => setDur(Number.isFinite(a.duration) ? a.duration : 0);
    const end = () => { setPlaying(false); setPos(0); };
    a.addEventListener("timeupdate", tick);
    a.addEventListener("loadedmetadata", meta);
    a.addEventListener("durationchange", meta);
    a.addEventListener("ended", end);
    a.addEventListener("pause", () => setPlaying(false));
    a.addEventListener("play", () => setPlaying(true));
    return () => {
      a.pause();
      a.removeEventListener("timeupdate", tick);
      a.removeEventListener("loadedmetadata", meta);
      a.removeEventListener("durationchange", meta);
      a.removeEventListener("ended", end);
      el.current = null;
      setPlaying(false); setPos(0);
    };
  }, [src]);
  const toggle = () => {
    const a = el.current;
    if (!a) return;
    if (a.paused) void a.play().catch(() => setPlaying(false));
    else a.pause();
  };
  return { playing, toggle, played: dur > 0 ? pos / dur : 0, pos, dur };
}

/* ═══════════════════════════════════════════════ the designed-voice state ══ */

/**
 * Everything the card and the dialog's cast pane need about this entry's
 * designed voice — the engine, its voice choice, recording it from the
 * description, uploading a clip as the timbre anchor, and the job in flight.
 * A hook rather than two copies, so the card's engine menu and the dialog's
 * engine cards cannot disagree about which engine this character is on.
 */
function useVoiceControls({ entry, asset, voiceJob, onSaveDoc, onChanged }: {
  entry: BibleEntry; asset: Asset | null; voiceJob?: VoiceJobInfo | null;
  onSaveDoc?: (key: string, val: unknown) => Promise<void>; onChanged: () => void;
}) {
  const [busy, setBusy] = React.useState<null | "record" | "upload">(null);
  const [pct, setPct] = React.useState<number | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [localQueued, setLocalQueued] = React.useState(false);
  const doc = (entry.doc ?? {}) as Record<string, unknown>;

  // Initial provider: explicit voice_provider > inferred providerForEntry > "breeze" default
  const [provider, setProvider] = React.useState<TtsProvider>(() =>
    asTtsProvider(doc.voice_provider)
      ?? (providerForEntry(doc) as TtsProvider)
      ?? "breeze");
  const [elVoiceId, setElVoiceId] = React.useState<string>(() =>
    (typeof doc.el_voice_id === "string" && doc.el_voice_id) || EL_VOICES[0].id);
  const [openaiVoice, setOpenaiVoice] = React.useState<string>(() =>
    (typeof doc.openai_voice === "string" && doc.openai_voice)
      || pickTtsVoice(String(doc.voice ?? ""), new Set()));

  const isRunning = voiceJob?.status === "running";
  const isError = voiceJob?.status === "error";
  const isQueued = !isError && !isRunning && (voiceJob?.status === "queued" || localQueued);
  const isInFlight = isQueued || isRunning;

  // Clear local queue when a new asset arrives
  const prevAssetIdRef = React.useRef<string | null>(asset?.id ?? null);
  React.useEffect(() => {
    if (asset?.id && asset.id !== prevAssetIdRef.current) {
      prevAssetIdRef.current = asset.id;
      setLocalQueued(false);
      setErr(null);
    }
  }, [asset?.id]);
  // Clear local queue if backend job fails
  React.useEffect(() => {
    if (voiceJob?.status === "error") setLocalQueued(false);
  }, [voiceJob?.status]);
  // Safety timer for local queue state
  React.useEffect(() => {
    if (!localQueued) return;
    if (voiceJob?.status === "queued" || voiceJob?.status === "running") {
      setLocalQueued(false);
      return;
    }
    const t = setTimeout(() => setLocalQueued(false), 25000);
    return () => clearTimeout(t);
  }, [localQueued, voiceJob?.status]);
  // Sync if entry prop doc changes from outside
  React.useEffect(() => {
    const prov = asTtsProvider(doc.voice_provider);
    if (prov) setProvider(prov);
    if (typeof doc.el_voice_id === "string" && doc.el_voice_id) setElVoiceId(doc.el_voice_id);
    if (typeof doc.openai_voice === "string" && doc.openai_voice) setOpenaiVoice(doc.openai_voice);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.doc]);

  const persistDoc = async (key: string, val: unknown) => {
    if (onSaveDoc) await onSaveDoc(key, val);
    else await saveEntry(entry.id, { doc: { ...(entry.doc ?? {}), [key]: val } });
  };

  const selectProvider = async (p: TtsProvider) => {
    setProvider(p);
    await persistDoc("voice_provider", p);
    if (p === "elevenlabs" && !doc.el_voice_id) await persistDoc("el_voice_id", elVoiceId);
  };
  const selectElVoice = async (id: string) => { setElVoiceId(id); await persistDoc("el_voice_id", id); };
  const selectOpenaiVoice = async (v: string) => { setOpenaiVoice(v); await persistDoc("openai_voice", v); };

  const record = async (chosenProvider = provider, chosenVoice?: string) => {
    setBusy("record");
    setErr(null);
    setLocalQueued(true);
    try {
      const activeVoice = chosenVoice ?? (
        chosenProvider === "elevenlabs" ? elVoiceId
          : chosenProvider === "openai" ? openaiVoice
          : null
      );
      // THE SAME ROUTING THE PLAN USES. With a speech key or a Breeze of your
      // own this records HERE; `cpu` is the studio's queue, and hardcoding it
      // would leave a desktop with a key waiting on a pod nobody started.
      const { planLanesHere } = await import("../../lib/desktopPlanner");
      const lanes = await planLanesHere(null, entry.project_id)
        .catch(() => ({} as Record<string, string>));
      // RE-RECORDING A LOCAL ENGINE CLEARS ITS DESIGNED CLIP, so it designs a
      // fresh voice rather than cloning the old one — `design_voice` caches
      // forever by (engine, name, description), so a stale clip left in place
      // makes the re-record return exactly what it replaced. Keyed on the
      // engine BEING recorded: `breeze_voice` and `qwen_voice` are separate
      // keys and a character may hold both.
      if (isLocalEngine(chosenProvider) && doc[`${chosenProvider}_voice`]) {
        await persistDoc(`${chosenProvider}_voice`, null);
      }
      await persistDoc("voice_provider", chosenProvider);
      if (chosenProvider === "elevenlabs" && activeVoice) await persistDoc("el_voice_id", activeVoice);
      else if (chosenProvider === "openai" && activeVoice) await persistDoc("openai_voice", activeVoice);

      await enqueueJob({
        kind: "tts", lane: (lanes.tts ?? "cpu") as JobLane,
        priority: 20, project_id: entry.project_id,
        payload: voiceRefPayload(
          { entry, line: "", descriptor: String(doc.voice ?? ""), have: false },
          { provider: chosenProvider, voice: activeVoice }),
      });
      onChanged();
    } catch (e) {
      setLocalQueued(false);
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  /** A recording of your own, pinned as this character's timbre anchor — no
   *  clone registered. The same write `handle_tts` makes when it records one. */
  const upload = async (f: File) => {
    setBusy("upload");
    setErr(null);
    setPct(0);
    try {
      const key = `audio/voice/${entry.project_id}/${Date.now()}_`
                + `${f.name.replace(/[^\w.-]+/g, "_")}`;
      await uploadMedia(f, key, setPct);
      const a = await registerAsset({
        b2_key: key, kind: "audio", project_id: entry.project_id,
        content_type: f.type || "audio/mpeg", bytes: f.size,
        origin: "uploaded", tags: ["voiceover"],
        // The same meta a recorded clip carries, so anything reading the
        // anchor cannot tell where it came from — `kind_hint` is what the
        // library groups voices by.
        meta: { kind_hint: "voice", bible_entry_id: entry.id,
                speaker_entry_id: entry.id, original_name: f.name },
        // Measured in the browser rather than left null: `duration_ms` is
        // written by the pod's ingest, and on a machine with no pod a null
        // stands indefinitely.
        ...(await probedUploadMeta(f)),
      });
      await saveEntry(entry.id, { voice_ref_asset_id: a.id });
      // Waveform peaks and an exact probe, exactly as the recorded path does.
      await enqueueJob({ kind: "asset_ingest", lane: "cpu", priority: 60,
                         project_id: entry.project_id, payload: { asset_id: a.id } })
        .catch(() => { /* peaks are cosmetic; the clip is already the anchor */ });
      setLocalQueued(false);
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
      setPct(null);
    }
  };

  const engineName = ENGINE_NAMES[provider] ?? provider;
  const voiceDetail = provider === "elevenlabs" ? (elVoiceName(elVoiceId) ?? elVoiceId)
    : provider === "openai" ? openaiVoice
    : null;

  return {
    doc, provider, elVoiceId, openaiVoice, busy, pct, err, isRunning, isError, isQueued, isInFlight,
    engineName, voiceDetail, selectProvider, selectElVoice, selectOpenaiVoice, record, upload, voiceJob,
  };
}
type VoiceCtl = ReturnType<typeof useVoiceControls>;

/** How this entry's voice was made, in words. */
const madeOn = (ctl: VoiceCtl, has: boolean) => {
  if (!has) return `No voice yet · ${ctl.engineName}`;
  if (ctl.provider === "elevenlabs") return `ElevenLabs v3 · ${ctl.voiceDetail ?? "cast voice"}`;
  if (ctl.provider === "openai") return `OpenAI preset · ${ctl.voiceDetail ?? ""}`;
  return `Designed on ${ctl.provider === "qwen" ? "Qwen3-TTS" : "Breeze"}`;
};

/** One engine in the card's quick menu. */
function ProviderRow({ id, provider, name, sub, onPick }: {
  id: TtsProvider; provider: TtsProvider; name: string; sub: string;
  onPick: (p: TtsProvider) => void;
}) {
  const on = provider === id;
  return (
    <button type="button" className={"ws-menu-row qs-prow" + (on ? " on" : "")}
            onClick={() => onPick(id)}>
      <span className="qs-tile"><BrandIcon brand={ENGINE_BRAND[id]} size={18} /></span>
      <span className="qs-ptext">
        <span className="qs-pname">{name}</span>
        <span className="qs-pnote" title={sub}>{sub}</span>
      </span>
      {on && <span className="qs-pcheck"><Check size={14} /></span>}
    </button>
  );
}

/** The card's engine line, which is also the quick engine switch. */
function EngineMenu({ ctl, has, onRecord }: { ctl: VoiceCtl; has: boolean; onRecord: () => void }) {
  return (
    <Dropdown width={340} align="left"
      trigger={({ toggle, open }) => (
        <button type="button" className="qs-veng" aria-expanded={open}
                disabled={!!ctl.busy || ctl.isInFlight} onClick={toggle}
                title={`Voice engine: ${ctl.engineName}${ctl.voiceDetail ? ` · ${ctl.voiceDetail}` : ""}. Click to switch engine or voice.`}>
          <BrandIcon brand={ENGINE_BRAND[ctl.provider]} size={14} />
          <span>{madeOn(ctl, has)}</span>
          <ChevronDown size={12} />
        </button>
      )}>
      {(closeMenu) => (
        <>
          <div className="qs-ptier"><b>Record the voice with</b></div>
          <ProviderRow id="breeze" provider={ctl.provider} name="Breeze TTS 2"
                       sub="Designs the voice from the written description, and directs each line"
                       onPick={(x) => void ctl.selectProvider(x)} />
          <ProviderRow id="qwen" provider={ctl.provider} name="Qwen3-TTS 1.7B"
                       sub="Designs the voice from the description. Apache 2.0; cannot direct delivery"
                       onPick={(x) => void ctl.selectProvider(x)} />
          <ProviderRow id="elevenlabs" provider={ctl.provider} name="ElevenLabs v3"
                       sub={elVoiceName(ctl.elVoiceId) ? `Cast voice: ${elVoiceName(ctl.elVoiceId)}` : "Expressive library voices"}
                       onPick={(x) => void ctl.selectProvider(x)} />
          {ctl.provider === "elevenlabs" && (
            <div style={{ padding: "4px 8px 8px", display: "flex", flexWrap: "wrap", gap: 4, maxHeight: 112, overflowY: "auto" }}>
              {EL_VOICES.map((v) => (
                <button key={v.id} type="button"
                        className={"qs-btn sm" + (v.id === ctl.elVoiceId ? " primary" : "")}
                        style={{ height: 26 }}
                        title={`${v.name} (${v.gender === "f" ? "female" : "male"}) — ${v.hint}`}
                        onClick={(e) => { e.stopPropagation(); void ctl.selectElVoice(v.id); }}>
                  {v.name}
                </button>
              ))}
            </div>
          )}
          <ProviderRow id="openai" provider={ctl.provider} name="OpenAI"
                       sub={`Preset voice: ${ctl.openaiVoice}`}
                       onPick={(x) => void ctl.selectProvider(x)} />
          {ctl.provider === "openai" && (
            <div style={{ padding: "4px 8px 8px", display: "flex", flexWrap: "wrap", gap: 4 }}>
              {TTS_VOICES.map(([v, tags]) => (
                <button key={v} type="button"
                        className={"qs-btn sm" + (v === ctl.openaiVoice ? " primary" : "")}
                        style={{ height: 26 }}
                        title={tags.length ? tags.join(", ") : "standard read"}
                        onClick={(e) => { e.stopPropagation(); void ctl.selectOpenaiVoice(v); }}>
                  {v}
                </button>
              ))}
            </div>
          )}
          <div className="qs-pfoot">
            <button type="button" className="qs-btn md primary" disabled={!!ctl.busy || ctl.isInFlight}
                    style={{ width: "100%" }}
                    onClick={() => { closeMenu(); onRecord(); }}>
              {ctl.busy === "record" || ctl.isInFlight ? <Loader2 size={13} className="ns-spin" /> : <Mic size={13} />}
              {has ? `Record again with ${ctl.engineName}` : `Record with ${ctl.engineName}`}
            </button>
          </div>
        </>
      )}
    </Dropdown>
  );
}

/** The in-flight / failed / helper line under the card and the cast pane. */
function VoiceState({ ctl, has, name, onRecord }: {
  ctl: VoiceCtl; has: boolean; name: string; onRecord: () => void;
}) {
  if (ctl.isInFlight) {
    const p = ctl.voiceJob?.progress;
    return (
      <div className="qs-vstate busy" role="status">
        <Loader2 size={13} className="ns-spin" />
        <span style={{ flex: 1, minWidth: 0 }}>
          {ctl.isRunning
            ? (ctl.voiceJob?.progress_note ?? `Recording ${name}'s voice on ${ctl.engineName}…`)
            : `Waiting in the queue for a speech worker — it lands here on its own.`}
        </span>
        {ctl.isRunning && p != null && (
          <>
            <span className="qs-vbar"><i style={{ transform: `scaleX(${Math.max(0.08, p)})` }} /></span>
            <span style={{ fontVariantNumeric: "tabular-nums" }}>{Math.round(p * 100)}%</span>
          </>
        )}
      </div>
    );
  }
  if (ctl.isError || ctl.err) {
    return (
      <div className="qs-vstate bad" role="alert">
        <AlertTriangle size={13} />
        <span style={{ flex: 1, minWidth: 0 }}>
          {ctl.voiceJob?.error_msg || ctl.err || "The voice could not be recorded"}
        </span>
        <button type="button" className="qs-btn sm" onClick={onRecord}>Try again</button>
      </div>
    );
  }
  return (
    <div className="qs-vstate">
      <span>
        {has
          ? `Every block ${name} is in hears this clip as their voice.`
          : `Without a voice each block invents one per shot. Record one from the description, or make one from a recording.`}
      </span>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════ the voice card ══ */

export default function BibleVoiceClip({
  entry, asset, voiceJob, onSaveDoc, onChanged,
}: {
  entry: BibleEntry;
  /** the clip `voice_ref_asset_id` names, when it has been loaded */
  asset: Asset | null;
  /** active in-flight or recent voice generation job for this character */
  voiceJob?: VoiceJobInfo | null;
  /** notify the parent sheet of document updates so form state stays in sync */
  onSaveDoc?: (key: string, val: unknown) => Promise<void>;
  onChanged: () => void;
}) {
  const ctl = useVoiceControls({ entry, asset, voiceJob, onSaveDoc, onChanged });
  const name = baseName(entry.name);
  const has = !!asset || Boolean(entry.voice_ref_asset_id);
  const player = usePlayer(asset ? assetUrl(asset) : null);
  const bars = React.useMemo(() => barsFrom(asset?.meta?.peaks as number[] | undefined, 56), [asset]);
  const [dialog, setDialog] = React.useState<null | "new" | "cast">(null);

  // The phone card names the voice by how it was described rather than by the
  // word "Voice" — the header above it already says that.
  const described = String(ctl.doc.voice ?? "").split(/[.;]/)[0].trim();
  const change = has ? "Change" : "Add a voice";
  return (
    <div className="ws-bs-row qs-vcard">
      <div className="qs-vhead">
        <h3>Voice</h3>
        <button type="button" className="qs-vlink" onClick={() => setDialog("new")}>{change}</button>
      </div>
      <div className="qs-vrow">
        <button type="button" className="qs-vplay" disabled={!asset}
                aria-label={player.playing ? `Pause ${name}'s voice` : `Play ${name}'s voice`}
                title={asset ? "The voice-timbre clip every block is handed" : "No clip yet"}
                onClick={player.toggle}>
          {player.playing ? <Pause size={14} fill="currentColor" strokeWidth={0} />
            : <Play size={14} fill="currentColor" strokeWidth={0} style={{ marginLeft: 2 }} />}
        </button>
        <span className="qs-vmeta">
          <span className="t desk">Voice</span>
          <span className="t phone">{described || (has ? "Voice" : "No voice yet")}</span>
          <EngineMenu ctl={ctl} has={has} onRecord={() => void ctl.record()} />
        </span>
        <Wave bars={bars} played={player.played} label={`${name}'s voice`} />
        <button type="button" className="qs-btn sm qs-vchange"
                title={has ? "Pick another voice, or make one from a recording" : "Make a voice from a recording, or record one from the description"}
                onClick={() => setDialog("new")}>
          {change}
        </button>
      </div>
      <VoiceState ctl={ctl} has={has} name={name} onRecord={() => void ctl.record()} />
      {dialog && (
        <VoiceDialog entry={entry} asset={asset} ctl={ctl} initial={dialog}
                     onChanged={onChanged} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

/* ═════════════════════════════════════════════════════ the voice dialog ══ */

/** A character in the "Cast voices" list. */
export interface CastVoice {
  id: string; name: string; face: string | null; clip: string | null; made: string;
}
/** Harness seams — a review screen must not write, and has no project. */
export interface VoiceDialogSeams {
  cast?: CastVoice[];
  clones?: VoiceClone[];
  sampleUrl?: (id: string) => string | null;
  /** "would create" instead of creating */
  create?: (spec: { name: string; provider: string; giveTo: string | null; seconds: number }) => void;
  /** engines to treat as available (the harness has no keys and no cloud) */
  available?: string[];
  /** a sample already taken, and how far through it is playing (the board's state) */
  sample?: { url: string; ms: number; bars: number[]; played?: number };
  mics?: string[];
}

/** The engines a recording can become a voice on, as the board draws them.
 *  Fish Drama 3 clones too, from the Audio and voice studio; it is left out
 *  here because it cannot be cast on a character (it designs nothing), and
 *  this dialog is about a character's voice. */
type CloneEngine = "elevenlabs" | "fish" | "breeze";
const CLONE_ENGINES: { id: CloneEngine; name: string; brand: Brand }[] = [
  { id: "elevenlabs", name: "ElevenLabs", brand: "elevenlabs" },
  { id: "fish", name: "Fish Audio", brand: "fish" },
  { id: "breeze", name: "Breeze", brand: "breeze" },
];
/** A clone's engine in words — every provider a `voice_clones` row can hold. */
const CLONE_NAME: Record<string, string> = {
  elevenlabs: "ElevenLabs", fish: "Fish Audio", "fish-local": "Fish Audio",
  breeze: "Breeze", drama: "Fish Drama 3",
};

/** A sample the dialog holds before it is a voice. */
interface Sample {
  file?: File; asset?: Asset; url: string; ms: number; bars: number[];
  origin: "recorded" | "uploaded" | "library"; name: string;
}

/** Duration and a peak outline, measured in the browser. Falls back to the
 *  media element's length and a flat outline when the codec will not decode
 *  in Web Audio — the clip is still usable, only the picture is missing. */
async function measure(buf: ArrayBuffer | null, fallbackMs: number | null): Promise<{ ms: number; bars: number[] }> {
  if (buf) {
    try {
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ac = new Ctx();
      const audio = await ac.decodeAudioData(buf.slice(0));
      void ac.close();
      const ch = audio.getChannelData(0);
      const n = 600, per = Math.max(1, Math.floor(ch.length / n));
      const peaks: number[] = [];
      for (let i = 0; i < n; i++) {
        let m = 0;
        for (let j = i * per; j < Math.min(ch.length, (i + 1) * per); j += 8) {
          const v = Math.abs(ch[j]);
          if (v > m) m = v;
        }
        peaks.push(m);
      }
      return { ms: Math.round(audio.duration * 1000), bars: barsFrom(peaks, 72) };
    } catch { /* fall through */ }
  }
  return { ms: fallbackMs ?? 0, bars: [] };
}

/** What the length says about the clip — 10 to 30 seconds clones best, under
 *  4 or over two minutes is refused before a credit is spent (the same window
 *  `voice_clone` enforces on the worker). */
function lengthVerdict(ms: number): { tone: "ok" | "warn" | "bad"; say: string } {
  const s = Math.round(ms / 1000);
  if (ms <= 0) return { tone: "warn", say: "Couldn't measure its length — it may still work." };
  if (ms < 4000) return { tone: "bad", say: `Too short to copy a voice from (${s} s). Record at least 10 seconds.` };
  if (ms > 120000) return { tone: "bad", say: `Too long (${fmtClock(ms)}). Keep it under two minutes — 10 to 30 seconds is best.` };
  if (ms < 10000) return { tone: "warn", say: `${s} seconds works; 10 to 30 seconds copies the voice best.` };
  if (ms > 30000) return { tone: "warn", say: `${s} seconds works; 10 to 30 seconds copies the voice best.` };
  return { tone: "ok", say: `Long enough. One speaker, ${s} seconds.` };
}

/** The rest of a recording still to come, drawn faint: 30 seconds of room. */
const GHOST = Array.from({ length: 72 }, (_, i) => 0.16 + 0.34 * Math.abs(Math.sin(i * 2.17) * Math.cos(i * 0.61)));

const READ_ALOUD = "The glasshouse was never empty. It was only waiting for someone to look in from the right side.";

export function VoiceDialog({ entry, asset, ctl, initial = "new", seams, onChanged, onClose }: {
  entry: BibleEntry; asset: Asset | null; ctl: VoiceCtl; initial?: "new" | "cast";
  seams?: VoiceDialogSeams; onChanged: () => void; onClose: () => void;
}) {
  const ws = useWorkspaceStore();
  const byok = useByok();
  const name = baseName(entry.name);
  const projectId = entry.project_id ?? null;
  const [pane, setPane] = React.useState<"new" | "cast" | { clone: string }>(initial);

  /* ---- the lists on the left ---- */
  const [cast, setCast] = React.useState<CastVoice[] | null>(seams?.cast ?? null);
  const [clones, setClones] = React.useState<VoiceClone[] | null>(seams?.clones ?? null);
  const [sampleUrls, setSampleUrls] = React.useState<Map<string, string>>(new Map());
  const loadLists = React.useCallback(async () => {
    if (seams) return;
    if (!projectId) { setCast([]); setClones([]); return; }
    try {
      const { data: rows } = await supabase.from("bible_entries")
        .select("id,name,kind,doc,voice_ref_asset_id").eq("project_id", projectId).eq("kind", "character");
      const chars = (rows ?? []) as Pick<BibleEntry, "id" | "name" | "doc" | "voice_ref_asset_id">[];
      const ids = chars.map((c) => c.id);
      const { data: links } = ids.length
        ? await supabase.from("bible_assets").select("entry_id,asset_id,role,slot").in("entry_id", ids)
        : { data: [] };
      const faceOf = new Map<string, string>();
      for (const l of ((links ?? []) as { entry_id: string; asset_id: string; role: string; slot: number | null }[])
        .filter((l) => (l.slot ?? 0) < 90).sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0))) {
        if (l.role === "face" && !faceOf.has(l.entry_id)) faceOf.set(l.entry_id, l.asset_id);
      }
      const cl = await loadVoiceClones(projectId).catch(() => [] as VoiceClone[]);
      const want = [...new Set([...faceOf.values(),
        ...chars.map((c) => c.voice_ref_asset_id).filter(Boolean) as string[],
        ...cl.map((c) => c.sample_asset_id).filter(Boolean) as string[]])];
      const { data: as } = want.length
        ? await supabase.from("assets").select("id,b2_key").in("id", want) : { data: [] };
      const url = new Map(((as ?? []) as { id: string; b2_key: string }[]).map((a) => [a.id, assetUrl(a) ?? ""]));
      setSampleUrls(url);
      setCast(chars.map((c) => {
        const d = (c.doc ?? {}) as Record<string, unknown>;
        const parent = typeof d.variant_of === "string" ? d.variant_of : null;
        const faceId = faceOf.get(c.id) ?? (parent ? faceOf.get(parent) : undefined);
        const prov = asTtsProvider(d.voice_provider) ?? (providerForEntry(d) as TtsProvider | null);
        return {
          id: c.id, name: baseName(c.name) === c.name ? c.name : c.name,
          face: faceId ? url.get(faceId) ?? null : null,
          clip: c.voice_ref_asset_id ? url.get(c.voice_ref_asset_id) ?? null : null,
          made: !c.voice_ref_asset_id ? "No voice yet"
            : prov === "elevenlabs" ? "ElevenLabs voice"
            : prov === "openai" ? "OpenAI preset"
            : `Designed on ${(ENGINE_NAMES[prov ?? "breeze"] ?? "Breeze").split(" ")[0]}`,
        };
      }));
      setClones(cl);
    } catch {
      setCast((c) => c ?? []); setClones((c) => c ?? []);
    }
  }, [projectId, seams]);
  React.useEffect(() => { void loadLists(); }, [loadLists]);

  const [navPlaying, setNavPlaying] = React.useState<string | null>(null);
  const navAudio = React.useRef<HTMLAudioElement | null>(null);
  React.useEffect(() => () => { navAudio.current?.pause(); }, []);
  const playNav = (key: string, src: string | null) => {
    if (!src) return;
    if (navPlaying === key) { navAudio.current?.pause(); setNavPlaying(null); return; }
    navAudio.current?.pause();
    const a = new Audio(src);
    navAudio.current = a;
    a.onended = () => setNavPlaying(null);
    void a.play().then(() => setNavPlaying(key)).catch(() => setNavPlaying(null));
  };
  const cloneUrl = (c: VoiceClone) => (c.sample_asset_id
    ? (seams?.sampleUrl?.(c.sample_asset_id) ?? sampleUrls.get(c.sample_asset_id) ?? null) : null);

  /* ---- the new voice ---- */
  const [src, setSrc] = React.useState<"record" | "upload" | "library">("record");
  const [sample, setSample] = React.useState<Sample | null>(() => (seams?.sample
    ? { url: seams.sample.url, ms: seams.sample.ms, bars: seams.sample.bars, origin: "recorded", name: "sample" }
    : null));
  const [vname, setVname] = React.useState(`${name}, recorded`);
  const [giveTo, setGiveTo] = React.useState<string | null>(entry.id);
  const [engine, setEngine] = React.useState<CloneEngine>("elevenlabs");
  const [consent, setConsent] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const [pct, setPct] = React.useState<number | null>(null);
  const [createErr, setCreateErr] = React.useState<string | null>(null);
  const [picking, setPicking] = React.useState(false);
  const [dropOver, setDropOver] = React.useState(false);
  const fileRef = React.useRef<HTMLInputElement>(null);
  const samplePlayer = usePlayer(sample?.url ?? null);

  // Object URLs we made are ours to revoke.
  React.useEffect(() => () => { if (sample?.file) URL.revokeObjectURL(sample.url); }, [sample]);

  const takeFile = async (f: File, origin: Sample["origin"]) => {
    const buf = await f.arrayBuffer().catch(() => null);
    const fallback = buf ? null : ((await probedUploadMeta(f)).duration_ms ?? null);
    const m = await measure(buf, fallback);
    const ms = m.ms || ((await probedUploadMeta(f)).duration_ms ?? 0);
    setSample({ file: f, url: URL.createObjectURL(f), ms, bars: m.bars, origin, name: f.name });
  };
  const takeAsset = async (a: Asset) => {
    const url = seams?.sampleUrl?.(a.id) ?? assetUrl(a) ?? "";
    const peaks = a.meta?.peaks as number[] | undefined;
    if (peaks?.length) {
      setSample({ asset: a, url, ms: a.duration_ms ?? 0, bars: barsFrom(peaks, 72), origin: "library", name: a.b2_key.split("/").pop() ?? "clip" });
      return;
    }
    const buf = url ? await fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null) : null;
    const m = await measure(buf, a.duration_ms ?? null);
    setSample({ asset: a, url, ms: m.ms || (a.duration_ms ?? 0), bars: m.bars, origin: "library", name: a.b2_key.split("/").pop() ?? "clip" });
  };

  /* ---- the microphone ---- */
  const [mics, setMics] = React.useState<MediaDeviceInfo[]>(() => (seams?.mics ?? [])
    .map((label, i) => ({ deviceId: `m${i}`, label, kind: "audioinput", groupId: "" }) as MediaDeviceInfo));
  const [micId, setMicId] = React.useState<string>("");
  const [recording, setRecording] = React.useState(false);
  const [elapsed, setElapsed] = React.useState(0);
  const [levels, setLevels] = React.useState<number[]>([]);
  const [recErr, setRecErr] = React.useState<string | null>(null);
  const recRef = React.useRef<{ stop: () => void; cancel: () => void } | null>(null);
  React.useEffect(() => () => { recRef.current?.cancel(); }, []);
  const listMics = async () => {
    if (seams?.mics) return;
    try {
      const all = await navigator.mediaDevices?.enumerateDevices?.();
      setMics((all ?? []).filter((d) => d.kind === "audioinput"));
    } catch { /* no device list — the default microphone still works */ }
  };
  React.useEffect(() => { void listMics(); }, []);

  const startRecording = async () => {
    setRecErr(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setRecErr("This browser cannot record audio. Upload a file instead.");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: micId ? { deviceId: { exact: micId } } : true,
      });
    } catch (e) {
      setRecErr(`Couldn't open the microphone — ${String((e as Error).message || e).slice(0, 90)}. Check the permission, or upload a file.`);
      return;
    }
    void listMics();   // labels only arrive after permission
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"]
      .find((t) => MediaRecorder.isTypeSupported?.(t)) ?? "";
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ac = new Ctx();
    const an = ac.createAnalyser();
    an.fftSize = 512;
    ac.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    const t0 = Date.now();
    let cancelled = false;
    const stopAll = () => {
      clearInterval(timer);
      stream.getTracks().forEach((t) => t.stop());
      void ac.close();
      setRecording(false);
      recRef.current = null;
    };
    // ~12 updates a second — a level meter, not a 60fps animation.
    const timer = window.setInterval(() => {
      an.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      const rms = Math.min(1, Math.sqrt(s / buf.length) * 4);
      const ms = Date.now() - t0;
      setElapsed(ms);
      setLevels((l) => [...l.slice(-71), Math.max(0.08, rms)]);
      if (ms >= 120000 && rec.state === "recording") rec.stop();
    }, 80);
    rec.onstop = () => {
      stopAll();
      if (cancelled) return;
      const type = rec.mimeType || mime || "audio/webm";
      const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
      const f = new File(chunks, `${name.replace(/[^\w.-]+/g, "_")}-voice.${ext}`, { type });
      void takeFile(f, "recorded");
    };
    recRef.current = {
      stop: () => { if (rec.state === "recording") rec.stop(); },
      cancel: () => { cancelled = true; if (rec.state === "recording") rec.stop(); else stopAll(); },
    };
    setSample(null);
    setLevels([]);
    setElapsed(0);
    setRecording(true);
    rec.start(250);
  };

  /* ---- engines: what can make the voice, and why not ---- */
  const [breezeHere, setBreezeHere] = React.useState(false);
  React.useEffect(() => {
    if (!isDesktop()) return;
    let alive = true;
    void import("../../lib/breezeLocal").then((m) => m.breezeStatus())
      .then((s) => { if (alive) setBreezeHere(!!s?.reachable); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const engineState = (id: CloneEngine): { ok: boolean; here: boolean; why?: string; fix?: "keys" | "speech" } => {
    if (seams?.available?.includes(id)) return { ok: true, here: false };
    if (id === "elevenlabs" || id === "fish") {
      const key = id === "elevenlabs" ? "elevenlabs" : "fish";
      if (byok.has(key)) return { ok: true, here: true };
      return { ok: false, here: false, why: `Add your ${id === "elevenlabs" ? "ElevenLabs" : "Fish Audio"} key`,
               fix: isDesktop() ? "keys" : undefined };
    }
    {
      if (breezeHere) return { ok: true, here: true };
      return { ok: false, here: false, why: "Set up Breeze on this computer", fix: isDesktop() ? "speech" : undefined };
    }
    return { ok: false, here: false };
  };
  /** The line under each engine — what picking it means for this character. */
  const engineLine = (id: CloneEngine, short = false): string =>
    id === "elevenlabs" ? (short ? `Can speak for ${giveName ?? "a character"} in every episode` : "Can speak for a character in every episode.")
    : id === "fish" ? "For one-off lines and narration."
    : breezeHere ? "On this computer. Free, not for commercial work."
    : "Speaks from the clip itself. Not for commercial work.";
  React.useEffect(() => {
    // Land on the first engine that can actually make it.
    if (engineState(engine).ok) return;
    const first = CLONE_ENGINES.find((e) => engineState(e.id).ok);
    if (first) setEngine(first.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [breezeHere, byok.loaded]);

  const verdict = sample ? lengthVerdict(sample.ms) : null;
  const eng = engineState(engine);
  /** Who a new voice can be given to: this character first, then the cast. */
  const giveChoices: CastVoice[] = React.useMemo(() => {
    const self = cast?.find((c) => c.id === entry.id)
      ?? { id: entry.id, name, face: null, clip: null, made: madeOn(ctl, !!asset) };
    return [self, ...(cast ?? []).filter((c) => c.id !== entry.id)];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cast, entry.id, name]);
  const giveEntry = giveTo ? giveChoices.find((c) => c.id === giveTo) ?? null : null;
  const giveName = giveEntry?.name ?? null;
  const blocker = recording ? "Stop the recording to continue"
    : !sample ? "Record, upload or choose a clip first"
    : verdict?.tone === "bad" ? verdict.say
    : !vname.trim() ? "Name the voice"
    : !eng.ok ? eng.why
    : !consent ? "Tick the permission box to continue"
    : null;

  const create = async () => {
    if (blocker || !sample || creating) return;
    setCreating(true); setCreateErr(null);
    try {
      if (seams?.create) {
        seams.create({ name: vname.trim(), provider: engine, giveTo, seconds: Math.round(sample.ms / 1000) });
        return;
      }
      if (!projectId) throw new Error("This entry has no project");
      let assetId = sample.asset?.id;
      if (!assetId) {
        const f = sample.file!;
        const key = `audio/voice/${projectId}/${Date.now()}_${f.name.replace(/[^\w.-]+/g, "_")}`;
        setPct(0);
        await uploadMedia(f, key, setPct);
        const a = await registerAsset({
          b2_key: key, kind: "audio", project_id: projectId,
          content_type: f.type || "audio/webm", bytes: f.size,
          origin: "uploaded", tags: ["voiceover"],
          meta: {
            kind_hint: "voice", original_name: f.name, source: sample.origin,
            ...(giveTo ? { bible_entry_id: giveTo, speaker_entry_id: giveTo } : {}),
          },
          ...(sample.ms ? { duration_ms: sample.ms } : await probedUploadMeta(f)),
        });
        assetId = a.id;
        await enqueueJob({ kind: "asset_ingest", lane: "cpu", priority: 60, project_id: projectId,
                           payload: { asset_id: a.id } }).catch(() => { /* peaks are cosmetic */ });
      }
      const clone = await createVoiceClone({
        name: vname.trim(), provider: engine, sampleAssetId: assetId,
        projectId, here: eng.here,
      });
      // Given to a character: the recording becomes their timbre anchor now —
      // the same write an uploaded clip makes — so every block they are in
      // hears it from the next render on.
      if (giveTo) await saveEntry(giveTo, { voice_ref_asset_id: assetId });
      invalidateTables(["jobs", "bible_entries"]);
      onChanged();
      setClones((c) => [...(c ?? []), clone]);
      setPane({ clone: clone.id });
      setSample(null); setConsent(false);
    } catch (e) {
      setCreateErr(String((e as Error).message || e).slice(0, 200));
    } finally {
      setCreating(false); setPct(null);
    }
  };

  const footNote = !giveName
    ? "The recording is saved to your library and listed under Your voices."
    : `The recording is saved to your library. ${giveName} is heard in it from the next render.`;

  /* ---- a clone, chosen in the list ---- */
  const chosenClone = typeof pane === "object" ? clones?.find((c) => c.id === pane.clone) ?? null : null;
  const [armDelete, setArmDelete] = React.useState(false);
  const [cloneBusy, setCloneBusy] = React.useState(false);
  const [cloneNote, setCloneNote] = React.useState<string | null>(null);
  React.useEffect(() => { setArmDelete(false); setCloneNote(null); }, [chosenClone?.id]);

  /* ---- render ---- */
  const navItem = (key: string, cur: boolean, onPick: (() => void) | null, thumb: React.ReactNode,
                   title: string, sub: string, sound: string | null, subBad = false) => (
    <div key={key} className={"qs-vitem" + (onPick ? " pick" : "")}
         aria-current={cur ? "true" : undefined}
         role={onPick ? "button" : undefined} tabIndex={onPick ? 0 : undefined}
         onClick={onPick ?? undefined}
         onKeyDown={onPick ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(); } } : undefined}>
      {thumb}
      <span className="txt"><span>{title}</span><span className={subBad ? "bad" : ""}>{sub}</span></span>
      <button type="button" className="qs-vnavplay" disabled={!sound}
              aria-label={`${navPlaying === key ? "Stop" : "Play"} ${title}`}
              onClick={(e) => { e.stopPropagation(); playNav(key, sound); }}>
        {navPlaying === key ? <Pause size={13} /> : <Play size={13} fill="currentColor" strokeWidth={0} />}
      </button>
    </div>
  );

  return (
    <QsDialog label={pane === "new" ? `New voice for ${name}` : `${name}'s voice`} width={920}
              className="qs-vdlg" onClose={() => { recRef.current?.cancel(); onClose(); }}>
      <nav className="qs-vnav" aria-label="Voices">
        <button type="button" className="qs-vnew" aria-current={pane === "new" ? "true" : undefined}
                onClick={() => setPane("new")}>
          <Plus size={15} />New voice
        </button>
        <div className="qs-vgroup">Cast voices</div>
        {cast === null && <div className="qs-vgroup empty"><Loader2 size={12} className="ns-spin" /></div>}
        {(cast ?? []).filter((c) => c.id === entry.id || c.clip).map((c) => navItem(
          `cast:${c.id}`, pane === "cast" && c.id === entry.id,
          c.id === entry.id ? () => setPane("cast") : null,
          c.face ? <img className="qs-vface" src={c.face} alt="" />
            : <span className="qs-vface">{c.name.slice(0, 1)}</span>,
          c.name, c.id === entry.id ? madeOn(ctl, !!asset) : c.made,
          c.id === entry.id ? (asset ? assetUrl(asset) : null) : c.clip,
        ))}
        {cast !== null && !cast.some((c) => c.id === entry.id) && navItem(
          "cast:self", pane === "cast", () => setPane("cast"),
          <span className="qs-vface">{name.slice(0, 1)}</span>, name, madeOn(ctl, !!asset),
          asset ? assetUrl(asset) : null,
        )}
        <div className="qs-vgroup">Your voices</div>
        {clones !== null && !clones.length && (
          <div className="qs-vgroup empty">None yet. A voice you make from a recording is listed here.</div>
        )}
        {(clones ?? []).map((c) => navItem(
          `clone:${c.id}`, typeof pane === "object" && pane.clone === c.id, () => setPane({ clone: c.id }),
          <span className="qs-tile"><BrandIcon brand={ENGINE_BRAND[c.provider] ?? "fish"} size={19} /></span>,
          c.name,
          c.status === "error" ? (c.error_msg ?? "Couldn't be made")
            : c.status === "pending" ? "Being made…"
            : `${CLONE_NAME[c.provider] ?? c.provider}, from a recording`,
          cloneUrl(c), c.status === "error",
        ))}
      </nav>

      <div className="qs-vmain">
        {pane === "new" && (
          <>
            <div className="qs-dhead">
              <h2 className="qs-dtitle"><span className="qs-vdesk">New voice</span><span className="qs-vphone">New voice for {name}</span></h2>
              <button type="button" className="qs-ico qs-vclose" aria-label="Close" onClick={() => { recRef.current?.cancel(); onClose(); }}><X size={14} /></button>
            </div>
            <div className="qs-seg lg" role="group" aria-label="Where the voice comes from">
              {([["record", <Mic key="i" size={15} />, "Record", "Record"],
                 ["upload", <Upload key="i" size={15} />, "Upload a file", "Upload"],
                 ["library", <ImageIcon key="i" size={15} />, "From the library", "Library"]] as const)
                .map(([id, icon, long, short]) => (
                  <button key={id} type="button" aria-pressed={src === id} disabled={recording}
                          onClick={() => { setSrc(id); setSample(null); setRecErr(null); }}>
                    {icon}<span className="qs-vdesk">{long}</span><span className="qs-vphone">{short}</span>
                  </button>
                ))}
            </div>

            {sample ? (
              <div className="qs-vsrc">
                <div className="qs-vplayrow">
                  <button type="button" className="qs-vplay lg"
                          aria-label={samplePlayer.playing ? "Pause the recording" : "Play the recording"}
                          onClick={samplePlayer.toggle}>
                    {samplePlayer.playing ? <Pause size={15} /> : <Play size={15} fill="currentColor" strokeWidth={0} style={{ marginLeft: 2 }} />}
                  </button>
                  <Wave bars={sample.bars} played={samplePlayer.played || (seams?.sample?.played ?? 0)} size="lg" />
                  <span className="qs-vtime">{fmtClock((samplePlayer.pos || (seams?.sample?.played ?? 0) * sample.ms / 1000) * 1000)} / {fmtClock(sample.ms || samplePlayer.dur * 1000)}</span>
                </div>
                <div className="qs-vcheck">
                  <span className={`say ${verdict!.tone}`}>
                    {verdict!.tone === "ok" ? <Check size={14} strokeWidth={2} /> : <AlertTriangle size={14} />}
                    {verdict!.say}
                  </span>
                  <span className="sp" />
                  <button type="button" className="qs-vagain"
                          onClick={() => {
                            setSample(null);
                            if (src === "record") void startRecording();
                            else if (src === "upload") fileRef.current?.click();
                            else setPicking(true);
                          }}>
                    {src === "record" ? <><Mic size={14} />Record again</>
                      : src === "upload" ? <><Upload size={14} />Choose another</>
                      : <><ImageIcon size={14} />Choose another</>}
                  </button>
                  {src === "record" && <MicPick mics={mics} value={micId} onChange={setMicId} />}
                </div>
              </div>
            ) : src === "record" ? (
              <>
                <div className="qs-vsrc qs-vread">
                  <span>Read this aloud, in the voice you want</span>
                  <p>{READ_ALOUD}</p>
                </div>
                {recording && (
                  <Wave size="xl" label="Recording level" played={Math.min(levels.length, 72) / 72}
                        bars={[...levels.slice(-72), ...GHOST.slice(0, Math.max(0, 72 - levels.length))]} />
                )}
                <div className="qs-vrecrow">
                  <span className="clock">
                    <b>{fmtClock(elapsed)}</b>
                    <span>{recording ? "Good from 10 seconds. Stop by 30." : "10 to 30 seconds of one speaker copies best."}</span>
                  </span>
                  <button type="button" className={"qs-vrec" + (recording ? " stop" : "")}
                          aria-label={recording ? "Stop recording" : "Start recording"}
                          onClick={() => (recording ? recRef.current?.stop() : void startRecording())}>
                    <i />
                  </button>
                  <span className="end">
                    {!recording && <MicPick mics={mics} value={micId} onChange={setMicId} />}
                  </span>
                </div>
                {recErr && <div className="qs-err"><AlertTriangle size={13} />{recErr}</div>}
              </>
            ) : src === "upload" ? (
              <div className={"qs-vdrop" + (dropOver ? " over" : "")}
                   onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDropOver(true); } }}
                   onDragLeave={() => setDropOver(false)}
                   onDrop={(e) => {
                     e.preventDefault(); setDropOver(false);
                     const f = e.dataTransfer.files?.[0];
                     if (f) void takeFile(f, "uploaded");
                   }}>
                <Upload size={18} />
                <span>Drop an audio file here</span>
                <button type="button" className="qs-vagain" onClick={() => fileRef.current?.click()}>Choose a file</button>
                <span className="qs-cap">10 to 30 seconds of one speaker, no music.</span>
              </div>
            ) : (
              <div className="qs-vdrop">
                <ImageIcon size={18} />
                <span>Use a recording that is already in your library</span>
                <button type="button" className="qs-vagain" onClick={() => setPicking(true)}>Choose from the library</button>
              </div>
            )}
            <input ref={fileRef} type="file" accept="audio/*" hidden
                   onChange={(e) => {
                     const f = e.target.files?.[0];
                     e.target.value = "";
                     if (f) void takeFile(f, "uploaded");
                   }} />

            <div className="qs-vfields">
              <label className="qs-field">Name
                <input className="qs-box" value={vname} maxLength={80} onChange={(e) => setVname(e.target.value)} />
              </label>
              <div className="qs-field">Give it to
                <Dropdown width={300}
                  trigger={({ toggle, open }) => (
                    <button type="button" className="qs-box qs-vgive" aria-expanded={open} onClick={toggle}>
                      <span className="v">
                        {giveEntry?.face
                          ? <img className="qs-vface" src={giveEntry.face} alt="" />
                          : giveName ? <span className="qs-vface">{giveName.slice(0, 1)}</span> : null}
                        <span className="nm">{giveName ?? "Nobody — keep it in Your voices"}</span>
                      </span>
                      <ChevronDown size={14} />
                    </button>
                  )}>
                  {(close) => (
                    <>
                      {giveChoices.map((c) => (
                        <button key={c.id} type="button" className={"ws-menu-row qs-prow" + (c.id === giveTo ? " on" : "")}
                                onClick={() => { setGiveTo(c.id); close(); }}>
                          {c.face ? <img className="qs-pface" src={c.face} alt="" />
                            : <span className="qs-tile qs-pface">{c.name.slice(0, 1)}</span>}
                          <span className="qs-ptext"><span className="qs-pname">{c.name}</span>
                            <span className="qs-pnote">{c.made}</span></span>
                          {c.id === giveTo && <span className="qs-pcheck"><Check size={14} /></span>}
                        </button>
                      ))}
                      <button type="button" className={"ws-menu-row qs-prow" + (giveTo === null ? " on" : "")}
                              onClick={() => { setGiveTo(null); close(); }}>
                        <span className="qs-tile"><X size={14} /></span>
                        <span className="qs-ptext"><span className="qs-pname">Nobody</span>
                          <span className="qs-pnote">Keep it in Your voices for one-off lines</span></span>
                        {giveTo === null && <span className="qs-pcheck"><Check size={14} /></span>}
                      </button>
                    </>
                  )}
                </Dropdown>
              </div>
            </div>

            <div className="qs-field qs-vengfield">Engine
              <div className="qs-vengs" role="radiogroup" aria-label="Engine">
                {CLONE_ENGINES.map((e) => {
                  const st = engineState(e.id);
                  const on = engine === e.id && st.ok;
                  return (
                    <button key={e.id} type="button" role="radio" className={"qs-veng" + (st.ok ? "" : " off")}
                            aria-pressed={on} aria-checked={on} disabled={!st.ok && !st.fix}
                            title={st.ok ? "Made with your own key, on this computer" : st.why}
                            onClick={() => {
                              if (st.ok) { setEngine(e.id); return; }
                              if (st.fix) { onClose(); ws.openModal({ kind: "engine", tab: st.fix }); }
                            }}>
                      <span className="qs-tile"><BrandIcon brand={e.brand} size={18} /></span>
                      <span style={{ minWidth: 0 }}>
                        <span className="t">{e.name}</span>
                        <span className="d">{engineLine(e.id)}</span>
                        {!st.ok && <span className="r">{st.why}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
            {/* The phone sheet's engine row: one line that opens the same choice. */}
            <Dropdown width={320} align="left" className="qs-vengdd" sheetTitle="Engine"
              trigger={({ toggle, open }) => (
                <button type="button" className="qs-vengrow" aria-expanded={open} onClick={toggle}>
                  <span className="lab">Engine</span>
                  <span className="qs-tile"><BrandIcon brand={CLONE_ENGINES.find((x) => x.id === engine)!.brand} size={19} /></span>
                  <span className="txt">
                    <b>{CLONE_ENGINES.find((x) => x.id === engine)!.name}</b>
                    <span>{eng.ok ? engineLine(engine, true) : eng.why}</span>
                  </span>
                  <ChevronRight size={16} />
                </button>
              )}>
              {(close) => (
                <>
                  {CLONE_ENGINES.map((e) => {
                    const st = engineState(e.id);
                    return (
                      <button key={e.id} type="button" disabled={!st.ok && !st.fix}
                              className={"ws-menu-row qs-prow" + (engine === e.id && st.ok ? " on" : "") + (st.ok ? "" : " off")}
                              onClick={() => {
                                close();
                                if (st.ok) { setEngine(e.id); return; }
                                if (st.fix) { onClose(); ws.openModal({ kind: "engine", tab: st.fix }); }
                              }}>
                        <span className="qs-tile"><BrandIcon brand={e.brand} size={18} /></span>
                        <span className="qs-ptext"><span className="qs-pname">{e.name}</span>
                          <span className="qs-pnote">{st.ok ? engineLine(e.id) : st.why}</span></span>
                        {engine === e.id && st.ok && <span className="qs-pcheck"><Check size={14} /></span>}
                      </button>
                    );
                  })}
                </>
              )}
            </Dropdown>

            <label className="qs-vconsent">
              <button type="button" role="checkbox" aria-checked={consent} className="qs-check"
                      onClick={() => setConsent((c) => !c)}>
                {consent && <Check size={13} strokeWidth={2.2} />}
              </button>
              <span onClick={() => setConsent((c) => !c)}>This is my voice, or I have permission to copy it.</span>
            </label>

            {createErr && <div className="qs-err"><AlertTriangle size={13} />{createErr}</div>}
            <div className="qs-dfoot">
              <span className="qs-cap qs-vdesk">{blocker && sample ? blocker : footNote}</span>
              <button type="button" className="qs-btn qs-vdesk" onClick={() => { recRef.current?.cancel(); onClose(); }}>Cancel</button>
              <button type="button" className="qs-btn primary" disabled={!!blocker || creating}
                      title={blocker ?? `Make "${vname.trim()}" on ${CLONE_ENGINES.find((x) => x.id === engine)?.name}`}
                      onClick={() => void create()}>
                {creating && <Loader2 size={14} className="ns-spin" />}
                {creating && pct != null ? `Uploading ${Math.round(pct)}%` : "Create voice"}
              </button>
              {blocker && <p className="qs-vhint qs-vphone">{blocker}</p>}
            </div>
          </>
        )}
        {pane === "cast" && (
          <CastPane entry={entry} asset={asset} ctl={ctl} name={name} onClose={onClose} />
        )}

        {typeof pane === "object" && (
          <>
            <div className="qs-dhead">
              <h2 className="qs-dtitle">{chosenClone?.name ?? "Voice"}</h2>
              <button type="button" className="qs-ico" aria-label="Close" onClick={onClose}><X size={16} /></button>
            </div>
            {!chosenClone ? (
              <span className="qs-cap">This voice is no longer here.</span>
            ) : (
              <>
                <div className="qs-vsrc">
                  <div className="qs-vplayrow">
                    <button type="button" className="qs-vplay lg" disabled={!cloneUrl(chosenClone)}
                            aria-label={navPlaying === `clone:${chosenClone.id}` ? "Stop the sample" : "Play the sample"}
                            onClick={() => playNav(`clone:${chosenClone.id}`, cloneUrl(chosenClone))}>
                      {navPlaying === `clone:${chosenClone.id}` ? <Pause size={16} /> : <Play size={16} style={{ marginLeft: 2 }} />}
                    </button>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14 }}>
                        <BrandIcon brand={ENGINE_BRAND[chosenClone.provider] ?? "fish"} size={16} />
                        {CLONE_NAME[chosenClone.provider] ?? chosenClone.provider}
                      </span>
                      <span className="qs-cap">
                        {chosenClone.status === "ready" ? "Ready to speak."
                          : chosenClone.status === "pending" ? "Being made — it is ready in a moment."
                          : `Couldn't be made — ${chosenClone.error_msg ?? "the engine refused it"}`}
                        {chosenClone.meta?.warning ? ` ${String(chosenClone.meta.warning)}` : ""}
                      </span>
                    </span>
                  </div>
                </div>
                <div className="qs-note">
                  <Mic size={15} />
                  <span>
                    {chosenClone.provider === "elevenlabs"
                      ? `An ElevenLabs voice can be cast on a character, so every line of theirs in every episode speaks in it. The director recasts it and re-records the lines it changes.`
                      : chosenClone.provider === "breeze" || chosenClone.provider === "drama"
                        ? `This engine speaks from the clip itself. Giving it to ${name} makes the clip their voice reference.`
                        : `Fish voices speak one-off lines and narration in the Audio and voice studio; they are not cast on a character.`}
                  </span>
                </div>
                {cloneNote && <span className="qs-cap" style={{ color: "var(--ok)" }}>{cloneNote}</span>}
                <div className="qs-dfoot">
                  {armDelete ? (
                    <span className="qs-cap" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      Remove it? The recording stays in your library.
                      <button type="button" className="qs-btn sm danger" disabled={cloneBusy}
                              onClick={async () => {
                                setCloneBusy(true);
                                try {
                                  if (!seams) await deleteVoiceClone(chosenClone.id);
                                  setClones((cl) => (cl ?? []).filter((x) => x.id !== chosenClone.id));
                                  setPane("new");
                                } catch (e) { setCloneNote(`Couldn't remove it — ${String((e as Error).message).slice(0, 100)}`); }
                                finally { setCloneBusy(false); }
                              }}>Remove</button>
                      <button type="button" className="qs-btn sm" onClick={() => setArmDelete(false)}>Keep</button>
                    </span>
                  ) : (
                    <>
                      <button type="button" className="qs-btn ghost" onClick={() => setArmDelete(true)}>
                        <Trash2 size={14} />Remove
                      </button>
                      <span style={{ flex: 1 }} />
                    </>
                  )}
                  {chosenClone.status === "ready" && chosenClone.provider === "elevenlabs" && chosenClone.reference_id && (
                    <button type="button" className="qs-btn primary"
                            onClick={() => {
                              ws.askDirector(`Recast ${name}'s voice to the ElevenLabs voice "${chosenClone.name}" `
                                + `(voice id ${chosenClone.reference_id}) and re-record the lines it changes.`);
                              onClose();
                            }}>
                      Cast it on {name}
                    </button>
                  )}
                  {chosenClone.status === "ready" && chosenClone.provider !== "elevenlabs"
                    && !chosenClone.provider.startsWith("fish") && chosenClone.sample_asset_id && (
                    <button type="button" className="qs-btn primary" disabled={cloneBusy}
                            onClick={async () => {
                              setCloneBusy(true);
                              try {
                                if (!seams) await saveEntry(entry.id, { voice_ref_asset_id: chosenClone.sample_asset_id });
                                onChanged();
                                setCloneNote(`${name} uses "${chosenClone.name}" as their voice from the next render.`);
                              } catch (e) { setCloneNote(`Couldn't give it — ${String((e as Error).message).slice(0, 100)}`); }
                              finally { setCloneBusy(false); }
                            }}>
                      Give it to {name}
                    </button>
                  )}
                </div>
              </>
            )}
          </>
        )}
      </div>

      {picking && (
        <AssetPickerModal
          projectId={projectId}
          title="Choose a recording"
          context={`A clip of one speaker, 10 to 30 seconds — it becomes ${giveName ?? "a"} voice`}
          kindFilter="audio"
          onClose={() => setPicking(false)}
          onPick={(picks) => {
            setPicking(false);
            const a = picks[0]?.asset;
            if (a) void takeAsset(a);
          }} />
      )}
    </QsDialog>
  );
}

function MicPick({ mics, value, onChange }: {
  mics: MediaDeviceInfo[]; value: string; onChange: (id: string) => void;
}) {
  return (
    <span className="qs-vmic" title="Which microphone records">
      <select value={value} aria-label="Microphone" onChange={(e) => onChange(e.target.value)}>
        <option value="">{mics[0]?.label || "Default microphone"}</option>
        {mics.slice(1).map((m, i) => (
          <option key={m.deviceId || i} value={m.deviceId}>{m.label || `Microphone ${i + 2}`}</option>
        ))}
      </select>
      <ChevronDown size={13} />
    </span>
  );
}

/** This character's designed voice: the engine, its voice, the description it
 *  is designed from, re-recording it, and uploading a clip as the anchor. */
function CastPane({ entry, asset, ctl, name, onClose }: {
  entry: BibleEntry; asset: Asset | null; ctl: VoiceCtl; name: string; onClose: () => void;
}) {
  const player = usePlayer(asset ? assetUrl(asset) : null);
  const bars = React.useMemo(() => barsFrom(asset?.meta?.peaks as number[] | undefined, 72), [asset]);
  const file = React.useRef<HTMLInputElement>(null);
  const has = !!asset || Boolean(entry.voice_ref_asset_id);
  const desc = typeof ctl.doc.voice === "string" ? ctl.doc.voice.trim() : "";
  const engines: { id: TtsProvider; name: string; line: string }[] = [
    { id: "breeze", name: "Breeze TTS 2", line: "Designs the voice from the description, and directs each line." },
    { id: "qwen", name: "Qwen3-TTS", line: "Designs it from the description. Apache 2.0; cannot direct delivery." },
    { id: "elevenlabs", name: "ElevenLabs v3", line: "A curated library voice." },
    { id: "openai", name: "OpenAI", line: "A preset voice." },
  ];
  return (
    <>
      <div className="qs-dhead">
        <h2 className="qs-dtitle">{name}'s voice</h2>
        <button type="button" className="qs-ico" aria-label="Close" onClick={onClose}><X size={16} /></button>
      </div>
      <div className="qs-vsrc">
        <div className="qs-vplayrow">
          <button type="button" className="qs-vplay lg" disabled={!asset}
                  aria-label={player.playing ? `Pause ${name}'s voice` : `Play ${name}'s voice`}
                  onClick={player.toggle}>
            {player.playing ? <Pause size={16} /> : <Play size={16} style={{ marginLeft: 2 }} />}
          </button>
          <Wave bars={bars} played={player.played} size="lg" />
          <span className="qs-vtime">{asset ? fmtClock((asset.duration_ms ?? player.dur * 1000) || 0) : "—"}</span>
        </div>
        <VoiceState ctl={ctl} has={has} name={name} onRecord={() => void ctl.record()} />
      </div>
      <div className="qs-field">Described as
        <p className="qs-vquote">{desc || <span className="qs-cap">No description yet — write how they sound in the Voice section of the sheet.</span>}</p>
      </div>
      <div className="qs-field">Engine
        <div className="qs-vengs" role="radiogroup" aria-label="Engine">
          {engines.map((e) => (
            <button key={e.id} type="button" className="qs-veng" aria-pressed={ctl.provider === e.id}
                    disabled={!!ctl.busy || ctl.isInFlight}
                    onClick={() => void ctl.selectProvider(e.id)}>
              <span className="qs-tile"><BrandIcon brand={ENGINE_BRAND[e.id]} size={18} /></span>
              <span style={{ minWidth: 0 }}><span className="t">{e.name}</span><span className="d">{e.line}</span></span>
            </button>
          ))}
        </div>
      </div>
      {ctl.provider === "elevenlabs" && (
        <div className="qs-field">Cast voice
          <div className="qs-vchips">
            {EL_VOICES.map((v) => (
              <button key={v.id} type="button" className={v.id === ctl.elVoiceId ? "on" : ""}
                      title={`${v.name} (${v.gender === "f" ? "female" : "male"}) — ${v.hint}`}
                      onClick={() => void ctl.selectElVoice(v.id)}>{v.name}</button>
            ))}
          </div>
        </div>
      )}
      {ctl.provider === "openai" && (
        <div className="qs-field">Preset
          <div className="qs-vchips">
            {TTS_VOICES.map(([v, tags]) => (
              <button key={v} type="button" className={v === ctl.openaiVoice ? "on" : ""}
                      title={tags.length ? tags.join(", ") : "standard read"}
                      onClick={() => void ctl.selectOpenaiVoice(v)}>{v}</button>
            ))}
          </div>
        </div>
      )}
      <div className="qs-dfoot">
        <span className="qs-cap">The clip every block hears {name} as. A new one applies from the next render.</span>
        <button type="button" className="qs-btn" disabled={!!ctl.busy || ctl.isInFlight}
                title="Use a recording of your own as the voice reference — any audio file"
                onClick={() => file.current?.click()}>
          {ctl.busy === "upload" ? <Loader2 size={14} className="ns-spin" /> : <Upload size={14} />}
          {ctl.pct != null ? `${Math.round(ctl.pct)}%` : "Upload a clip"}
        </button>
        <button type="button" className="qs-btn primary" disabled={!!ctl.busy || ctl.isInFlight}
                onClick={() => void ctl.record()}>
          {ctl.busy === "record" || ctl.isInFlight ? <Loader2 size={14} className="ns-spin" /> : <Mic size={14} />}
          {ctl.isQueued ? "In the queue…" : ctl.isRunning ? "Recording…" : has ? "Record again" : "Record from the description"}
        </button>
        <input ref={file} type="file" accept="audio/*" hidden
               onChange={(e) => {
                 const f = e.target.files?.[0];
                 e.target.value = "";
                 if (f) void ctl.upload(f);
               }} />
      </div>
    </>
  );
}

/** For the harness: the dialog over a stub control set. */
export function VoiceDialogPreview({ entry, asset, seams, initial }: {
  entry: BibleEntry; asset: Asset | null; seams: VoiceDialogSeams; initial?: "new" | "cast";
}) {
  const [doc, setDoc] = React.useState<Record<string, unknown>>((entry.doc ?? {}) as Record<string, unknown>);
  const e = { ...entry, doc } as BibleEntry;
  const ctl = useVoiceControls({ entry: e, asset, onSaveDoc: async (k, v) => setDoc((d) => ({ ...d, [k]: v })), onChanged: () => {} });
  const [open, setOpen] = React.useState(true);
  return (
    <>
      <button type="button" className="qs-btn" onClick={() => setOpen(true)}>Open the voice dialog</button>
      {open && <VoiceDialog entry={e} asset={asset} ctl={ctl} initial={initial} seams={seams}
                            onChanged={() => {}} onClose={() => setOpen(false)} />}
    </>
  );
}
