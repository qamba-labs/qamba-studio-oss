// The bible sheet's voice row, in every casting state at once. /ui/biblevoice.
//
// WHY IT IS HERE. The real one is behind a sign-in, a project, a bible entry
// and a plan that has already cast somebody — and what it has to get right is
// a PICTURE: every engine in one menu, each row marked from the entry's own
// casting, and the ones that keep a DESIGNED CLIP (`doc.<engine>_voice`)
// distinguished from the one that keeps a stock id. That claim was wrong twice
// before this screen existed: `providerForEntry` walked Breeze alone, so a
// character cast on the second local engine read as UNCAST and the sheet
// opened on Breeze offering to re-record a voice that already existed; and the
// three menu rows were forty lines of hand-written JSX apiece, which is three
// places for one layout to drift.
//
// IT CANNOT QUEUE. `onSaveDoc` is stubbed, so choosing an engine writes into
// this screen's own state rather than the database — and there is no session
// here, so the Record button's `enqueueJob` is refused by RLS before it
// reaches a lane. Nothing on this page spends anything.
import React, { useState } from "react";
import BibleVoiceClip, { VoiceDialogPreview, type CastVoice } from "./BibleVoiceClip";
import type { Asset, BibleEntry, VoiceClone } from "../../lib/db/types";
import "../../styles/qs-tools.css";
import "../../styles/qs-tools-cast.css";

const entry = (name: string, doc: Record<string, unknown>): BibleEntry => ({
  id: `00000000-0000-4000-8000-${name.length.toString().padStart(12, "0")}`,
  project_id: "00000000-0000-4000-8000-000000000000",
  kind: "character",
  name,
  identity_line: "Fifties, weathered, grey braid, oil-stained coat.",
  summary: null,
  doc: { voice: "Low, gravelled contralto. Unhurried, with a dry edge.", ...doc },
  voice_ref_asset_id: doc.voice_provider ? "asset-0000" : null,
} as unknown as BibleEntry);

/** The states worth looking at side by side — each is a different reading of
 *  the SAME row, and three of them were indistinguishable before this. */
const CASES: { title: string; why: string; entry: BibleEntry }[] = [
  {
    title: "never cast",
    why: "no provider and no clip — the sheet opens on the default and offers "
      + "to record",
    entry: entry("Marla Vance", {}),
  },
  {
    title: "cast on Breeze",
    why: "`voice_provider` names it and `breeze_voice` holds the designed clip",
    entry: entry("Dennis Okonkwo", {
      voice_provider: "breeze",
      breeze_voice: { asset_id: "a1", ref_text: "a plain sentence" },
    }),
  },
  {
    title: "cast on Qwen",
    why: "THE ONE THAT USED TO READ AS UNCAST: a second local engine keeps its "
      + "clip at its own key, and an inference that walked Breeze alone found "
      + "nothing here",
    entry: entry("Priya Raman", {
      voice_provider: "qwen",
      qwen_voice: { asset_id: "a2", ref_text: "a plain sentence" },
    }),
  },
  {
    title: "a clip but no stored provider",
    why: "the inference half — `providerForEntry` reads the casting off the "
      + "clip the plan left behind, and must walk EVERY local engine",
    entry: entry("Fenella Okoro", {
      qwen_voice: { asset_id: "a3", ref_text: "a plain sentence" },
    }),
  },
  {
    title: "cast on ElevenLabs",
    why: "a stock id rather than a clip — the other shape entirely, and the "
      + "row that must not be confused with a designed one",
    entry: entry("Tam Reed", { voice_provider: "elevenlabs", el_voice_id: "OZ0L6eISlOejga3XjDFt" }),
  },
  {
    title: "recorded on OpenAI",
    why: "its speech models were shut down on 2027-01-06. The clip is a file "
      + "and still plays; the menu must not offer OpenAI for a new one",
    entry: entry("Osei Kofi", { voice_provider: "openai", tts_voice: "onyx" }),
  },
];

/** A peak outline that reads as speech — bursts and gaps, never a sine. */
const PEAKS = Array.from({ length: 600 }, (_, i) => {
  const word = Math.sin(i / 9) * 0.5 + 0.5;
  const phrase = Math.sin(i / 47 + 1.3) > -0.55 ? 1 : 0.15;
  return Math.max(0.05, word * phrase * (0.55 + 0.45 * Math.abs(Math.sin(i * 12.9898) * 43758.5453 % 1)));
});
const clipAsset = (n: number, provider?: unknown): Asset => ({
  id: `asset-000${n}`, b2_key: `harness/voice-${n}.mp3`, kind: "audio", duration_ms: 18000,
  meta: { peaks: PEAKS, ...(provider ? { provider } : {}) },
} as unknown as Asset);

/** A face, drawn here — the harness has no bucket. */
const face = (hue: number, letter: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><defs><radialGradient id="g" cx=".4" cy=".35" r=".8">`
    + `<stop offset="0" stop-color="hsl(${hue},28%,62%)"/><stop offset="1" stop-color="hsl(${hue},24%,22%)"/></radialGradient></defs>`
    + `<rect width="64" height="64" fill="url(#g)"/><text x="32" y="41" font-family="Georgia" font-size="26" fill="rgba(255,255,255,.85)" text-anchor="middle">${letter}</text></svg>`)}`;

/** The board's own waveform, bar for bar. */
const BOARD_BARS = [50,36,50,50,36,26,44,30,36,50,26,30,22,50,58,30,22,36,14,26,90,50,26,30,26,14,36,22,14,14,44,44,26,14,50,74,50,26,44,36,44,58,50,14,22,50,58,90,36,22,58,74,44,36,58,14,22,26,22,90,22,58,90,22,14,14,44,44,14,50,90,90].map((h) => h / 100);

const CAST: CastVoice[] = [
  { id: "00000000-0000-4000-8000-000000000003", name: "Rei", face: face(200, "R"), clip: null, made: "Designed on Breeze" },
  { id: "c2", name: "Guide Rei", face: face(30, "G"), clip: "data:,", made: "Designed on Breeze" },
  { id: "c3", name: "Miko", face: face(330, "M"), clip: "data:,", made: "Designed on Breeze" },
];
const CLONES: VoiceClone[] = [
  { id: "v1", owner_id: null, project_id: null, name: "Narrator, warm", provider: "elevenlabs", reference_id: "xyz",
    sample_asset_id: "s1", sample_text: null, status: "ready", error_msg: null, meta: {} } as VoiceClone,
  { id: "v2", owner_id: null, project_id: null, name: "Old radio host", provider: "fish", reference_id: "abc",
    sample_asset_id: "s2", sample_text: null, status: "ready", error_msg: null, meta: {} } as VoiceClone,
];

/** `?dialog=new|cast` — the voice dialog over its board state. */
function DialogView({ mode }: { mode: "new" | "cast" | "record" }) {
  const [made, setMade] = useState<string | null>(null);
  const e = entry("Rei", { voice_provider: "breeze", breeze_voice: { asset_id: "a1", ref_text: "x" } });
  const rei = { ...e, id: CAST[0].id } as BibleEntry;
  return (
    <>
      <div className="ws-card">
        <p style={{ fontSize: 12, color: "var(--ink2)", margin: 0, lineHeight: 1.6 }}>
          The voice dialog, over the board's state. Nothing here creates a voice.
        </p>
        {made && <pre data-testid="would-create" style={{ fontSize: 12, color: "var(--ink2)" }}>{made}</pre>}
      </div>
      <VoiceDialogPreview entry={rei} asset={clipAsset(1)} initial={mode === "cast" ? "cast" : "new"}
        seams={{
          cast: CAST, clones: CLONES, available: ["elevenlabs", "fish", "breeze"],
          mics: ["MacBook Air microphone", "External USB microphone"],
          sample: mode === "record" ? undefined : { url: "", ms: 18000, played: 0.3, bars: BOARD_BARS },
          sampleUrl: () => "data:,",
          create: (spec) => setMade(`would create ${JSON.stringify(spec)}`),
        }} />
    </>
  );
}

function Case({ title, why, entry: e }: { title: string; why: string; entry: BibleEntry }) {
  // The sheet's own doc, held here so choosing an engine is visible without a
  // database — `onSaveDoc` is what the component writes through.
  const [doc, setDoc] = useState<Record<string, unknown>>(
    (e.doc ?? {}) as Record<string, unknown>);
  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
        <span className="mono" style={{ fontSize: 11, letterSpacing: ".08em",
                                        textTransform: "none", color: "var(--acc)" }}>
          {title}
        </span>
        <span style={{ fontSize: 11.5, color: "var(--ink2)", flex: 1, minWidth: 220 }}>
          {why}
        </span>
        <span className="mono" style={{ fontSize: 11, color: "var(--ink3)" }}>
          voice_provider={String(doc.voice_provider ?? "—")}
        </span>
      </div>
      <div className="ws-bs" style={{ padding: 12 }}>
        <BibleVoiceClip
          entry={{ ...e, doc } as BibleEntry}
          // What recorded it is the CLIP's fact, so picking an engine leaves it.
          asset={doc.voice_provider ? clipAsset(1, e.doc?.voice_provider) : null}
          onSaveDoc={async (k, v) => { setDoc((d) => ({ ...d, [k]: v })); }}
          onChanged={() => {}}
        />
      </div>
    </section>
  );
}

export default function BibleVoiceDemo() {
  const dialog = new URLSearchParams(window.location.search).get("dialog");
  if (dialog === "new" || dialog === "cast" || dialog === "record") {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 26, padding: 20, maxWidth: 760 }}>
        <DialogView mode={dialog} />
      </div>
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 26, padding: 20,
                  maxWidth: 760 }}>
      {/* `.ws-card` is the harness's MOUNT SIGNAL as well as a header —
          `open()` in scripts/ui-test.mjs waits for one of four shells before
          it asserts anything, and a screen that renders none of them times out
          looking like a broken route. */}
      <div className="ws-card">
        <p style={{ fontSize: 12, color: "var(--ink2)", margin: 0, lineHeight: 1.6 }}>
          The bible sheet's voice row. Open a picker: every local engine has a
          row of its own, and each case below opens on the engine its own entry
          was cast on. Nothing here queues — the doc is this page's state and
          there is no session.
        </p>
      </div>
      {CASES.map((c) => <Case key={c.title} {...c} />)}
    </div>
  );
}
