// "How this episode renders" — the popover behind the composer's model pill
// (design: chat_popover / ChatSettings on a desktop, PhonePicker on a phone).
//
// It owns no settings of its own. Every row is a control that already existed
// somewhere in the dock — the video and image chips, the director's backend
// chip — plus two the project settings already stored (dialogue mode, the
// video LoRA stack). The pickers inside are the SAME components every other
// surface uses (`TieredModelMenu`, `BackendMenu`, `DialogueModePicker`,
// `LoraStack`), so this is a new arrangement of them and not a second copy —
// and the model and backend menus are RENDERED BY THE DOCK and handed in, so
// the knobs each surface must wire (quality, the desktop plane) stay wired
// where the tests that pin them look.
//
// Deliberately absent, though the design draws them: "Draft first" and "Check
// every take". Neither is a project setting — production QA is chosen per
// episode in the wizard, and there is no draft pass to switch on — so a switch
// here would be a control that changes nothing.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AudioLines, Check, ChevronDown, ChevronLeft, ChevronRight, KeyRound, Laptop, Plus, Sparkles, X,
} from "lucide-react";
import { backendShort } from "../ui/BackendMenu";
import BrandIcon from "../ui/BrandIcon";
import DialogueModePicker from "../ui/DialogueModePicker";
import { LoraStack, styleLoras, validLoras } from "../ui/ImageModelPicker";
import { brandForBackend, brandForModel } from "../../lib/brands";
import { TIER_META, isEngineRow, tierOf } from "../../lib/localModels";
import { dialogueModeDef, type DialogueMode } from "../../lib/dialogueMode";
import { useByok } from "../../hooks/useByok";
import type { LoraPick } from "../../lib/projectSettings";
import type { ModelCatalogRow } from "../../lib/db/types";

/** The two places a render can happen. Weights not downloaded yet belong to
 *  this computer, and a hosted model with no key yet belongs to your keys. */
type Place = "local" | "byok";
const placeOf = (m: ModelCatalogRow): Place =>
  tierOf(m) === "local" || isEngineRow(m) ? "local" : "byok";

type View = "main" | "video" | "images" | "voices" | "director" | "loras";

const VIEW_TITLE: Record<Exclude<View, "main">, string> = {
  video: "Video model", images: "Images", voices: "Voices", director: "Director", loras: "Style add-ons",
};

/** "MiniMax H3 · Turbo" -> "H3 · Turbo": the pill and the boxes have room for
 *  the model, not the maker. */
export const shortModelName = (name?: string | null, fallback = "Auto") => {
  if (!name) return fallback;
  return name
    .replace(/^MiniMax\s+/i, "")
    .replace(/\s+14B$/i, "")
    .replace(/\s+dev$/i, "")
    .replace(/\s+bf16$/i, "")
    .replace(/\s+fp8.*$/i, "");
};

const ASPECT_WORD: Record<string, string> = {
  "16:9": "widescreen", "9:16": "vertical", "1:1": "square", "4:3": "classic", "21:9": "cinema",
};

export interface RenderPopoverProps {
  open: boolean;
  onClose: () => void;
  /** the pill that opened it — focus goes back here, and a click on it is not
   *  an outside click */
  triggerRef: React.RefObject<HTMLElement | null>;
  /** a phone shows a bottom sheet instead of a popover */
  phone: boolean;
  /** whether "This computer" is a place this build can render (desktop) */
  desktop: boolean;
  projectId: string | null;
  videoModels: ModelCatalogRow[];
  videoModel: ModelCatalogRow | undefined;
  imageModel: ModelCatalogRow | undefined;
  videoValue: string;
  imageValue: string;
  /** the dock's grouped video menu over `models`; `done` is called after a pick */
  videoMenu: (models: ModelCatalogRow[], done: () => void) => React.ReactNode;
  imageMenu: (done: () => void) => React.ReactNode;
  backend: string;
  backendMenu: (done: () => void) => React.ReactNode;
  dialogueMode: DialogueMode | string | null | undefined;
  onDialogueMode: ((m: DialogueMode) => void) | null;
  videoLoras: LoraPick[];
  onVideoLoras: ((v: LoraPick[]) => void) | null;
  aspect: string | null | undefined;
  onOpenSettings?: () => void;
  onOpenWorkflows?: () => void;
}

export default function DirectorRenderPopover(p: RenderPopoverProps) {
  const [view, setView] = useState<View>("main");
  const { keyed } = useByok();
  const ref = useRef<HTMLDivElement>(null);

  // Which place the inline video list shows. It follows the current pick
  // until the person chooses another place — then it is theirs.
  const pickedTier: Place = p.videoModel ? placeOf(p.videoModel) : "local";
  const [seg, setSeg] = useState<Place>(pickedTier);
  useEffect(() => { if (p.open) { setSeg(pickedTier); setView("main"); } },
    [p.open]); // eslint-disable-line react-hooks/exhaustive-deps

  const tiers: Place[] = ["local", "byok"];
  const tierSub = (t: Place) =>
    t === "local" ? "Free"
      : keyed.size ? `${keyed.size} key${keyed.size === 1 ? "" : "s"} added` : "Add a key";
  const tierName = (t: Place) => (t === "local" ? "This computer" : TIER_META.byok.label);
  const tierGlyph = (t: Place) => {
    const C = t === "local" ? Laptop : KeyRound;
    return <C size={16} strokeWidth={1.5} aria-hidden />;
  };

  const inTier = useMemo(() => p.videoModels.filter((m) => placeOf(m) === seg), [p.videoModels, seg]);

  // Close on a click outside, Escape, and hand focus back to the pill. The
  // callbacks ride in refs so a re-render does not re-arm the listeners.
  const closeRef = useRef(p.onClose);
  closeRef.current = p.onClose;
  const triggerRef = p.triggerRef;
  useEffect(() => {
    if (!p.open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (!t) return;
      if (ref.current?.contains(t) || triggerRef.current?.contains(t)) return;
      // A menu or a dialog opened FROM a row in here portals to <body>; a
      // click in it is not a click outside this popover.
      if (t.closest?.(".ws-menu, .ws-scrim, .ws-modal, [role='dialog']")) return;
      closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (view !== "main") setView("main");
      else closeRef.current();
    };
    const t = setTimeout(() => document.addEventListener("mousedown", onDown), 0);
    document.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [p.open, view, triggerRef]);

  useLayoutEffect(() => {
    if (!p.open) return;
    ref.current?.focus({ preventScroll: true });
    const trigger = p.triggerRef.current;
    return () => { trigger?.focus?.({ preventScroll: true }); };
  }, [p.open]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!p.open) return null;

  const imageBrand = p.imageModel ? brandForModel(p.imageModel) : null;
  const dirBrand = brandForBackend(p.backend);
  const dlg = dialogueModeDef(p.dialogueMode);
  const loraDefs = styleLoras(p.videoModel);
  const picks = validLoras(p.videoModel, p.videoLoras);
  const loraByKey = new Map(loraDefs.map((l) => [l.key, l]));

  const head = (
    <div className="qs-rp-head">
      {view === "main" ? (
        <>
          <h2 className="qs-rp-title">How this episode renders</h2>
        </>
      ) : (
        <>
          <button type="button" className="qs-rp-back" aria-label="Back" onClick={() => setView("main")}>
            <ChevronLeft size={18} strokeWidth={1.5} />
          </button>
          <h2 className="qs-rp-title">{VIEW_TITLE[view]}</h2>
        </>
      )}
    </div>
  );

  const segment = (
    <div className="qs-rp-seg two" role="group" aria-label="Where it renders">
      {tiers.map((t) => (
        <button key={t} type="button" aria-pressed={seg === t} className={seg === t ? "on" : ""}
                title={TIER_META[t].blurb} onClick={() => setSeg(t)}>
          {tierGlyph(t)}
          <span className="tx">
            <span className="a">{tierName(t)}</span>
            <span className="b">{tierSub(t)}</span>
          </span>
        </button>
      ))}
    </div>
  );

  const videoList = (all: boolean) => (
    <div className="qs-rp-list">
      {p.videoMenu(all ? p.videoModels : inTier, () => { if (all) setView("main"); })}
      {!all && !inTier.length && (
        <div className="qs-rp-empty">
          {seg === "byok"
            ? "No video model takes one of your keys yet."
            : "No video model is set up on this computer yet."}
        </div>
      )}
    </div>
  );

  /** A box on the desktop (Images / Voices / Director), a row on a phone —
   *  either way it opens the same picker as a sub-view. */
  const choice = ({ to, label, value, icon, sub, wide }: {
    to: Exclude<View, "main" | "loras">; label: string; value: string; icon: React.ReactNode; sub?: string; wide?: boolean;
  }) => p.phone ? (
    <button type="button" className="qs-rp-row" onClick={() => setView(to)}>
      <span className="lbl">{label}</span>
      <span className="tile" aria-hidden>{icon}</span>
      <span className="tx"><span className="a">{value}</span>{sub && <span className="b">{sub}</span>}</span>
      <ChevronRight size={16} strokeWidth={1.5} className="cv" aria-hidden />
    </button>
  ) : (
    <button type="button" className={"qs-rp-box" + (wide ? " wide" : "")} onClick={() => setView(to)} title={sub}>
      <span className="lbl">{label}</span>
      <span className="v">
        <span className="ic" aria-hidden>{icon}</span>
        <span className="qs-rp-nm">{value}</span>
        <ChevronDown size={14} strokeWidth={1.5} aria-hidden />
      </span>
    </button>
  );

  const loraRow = loraDefs.length > 0 && p.onVideoLoras && (
    <div className="qs-rp-loras">
      <span className="lbl">{p.phone ? "Style add-ons" : "Style add-ons (LoRAs)"}</span>
      {picks.map((l) => (
        <span key={l.key} className="qs-rp-lora" title={loraByKey.get(l.key)?.hint}>
          {loraByKey.get(l.key)?.label ?? l.key}
          <span className="num s">{l.strength.toFixed(1)}</span>
          <button type="button" aria-label={`Remove ${loraByKey.get(l.key)?.label ?? l.key}`}
                  onClick={() => p.onVideoLoras!(picks.filter((x) => x.key !== l.key))}>
            <X size={14} strokeWidth={1.5} />
          </button>
        </span>
      ))}
      <button type="button" className="qs-rp-add" onClick={() => setView("loras")}
              title={picks.length ? "Add or change the strength of a style add-on" : "Add a style add-on"}>
        <Plus size={14} strokeWidth={1.5} />{picks.length ? "Edit" : "Add"}
      </button>
    </div>
  );

  const images = choice({
    to: "images", label: "Images",
    value: shortModelName(p.imageModel?.display_name ?? p.imageValue, "Krea 2"),
    sub: p.phone ? "Sheets and storyboard panels" : undefined,
    icon: imageBrand ? <BrandIcon brand={imageBrand} size={p.phone ? 18 : 20} /> : <Sparkles size={16} />,
  });
  const voices = p.onDialogueMode ? choice({
    to: "voices", label: "Voices", value: dlg.label, wide: true,
    sub: p.phone ? "How dialogue reaches the picture" : dlg.hint,
    icon: <AudioLines size={16} strokeWidth={1.5} />,
  }) : null;
  const director = choice({
    to: "director", label: "Director", value: backendShort(p.backend),
    sub: p.phone ? "Plans and edits the episode" : undefined,
    icon: dirBrand ? <BrandIcon brand={dirBrand} size={p.phone ? 18 : 20} /> : <Sparkles size={16} />,
  });

  const videoBrand = p.videoModel ? brandForModel(p.videoModel) : null;

  const main = p.phone ? (
    <>
      {segment}
      {!p.desktop && <p className="qs-rp-note">Rendering on your own computer is set up in the desktop app.</p>}
      <div className="qs-rp-rows">
        {choice({
          to: "video", label: "Video",
          value: shortModelName(p.videoModel?.display_name ?? p.videoValue, "H3"),
          sub: p.videoModel ? TIER_META[tierOf(p.videoModel)].label : undefined,
          icon: videoBrand ? <BrandIcon brand={videoBrand} size={18} /> : <Sparkles size={16} />,
        })}
        {images}
        {voices}
        {director}
      </div>
      {loraRow}
    </>
  ) : (
    <>
      <div className="qs-rp-boxes two">
        {images}
        {director}
        {voices}
      </div>
      {segment}
      {!p.desktop && <p className="qs-rp-note">Rendering on your own computer is set up in the desktop app.</p>}
      <div className="qs-rp-sec">
        <span className="qs-rp-cap">Video model</span>
        {videoList(false)}
      </div>
      {loraRow}
    </>
  );

  const sub = view === "main" ? null : (
    <div className="qs-rp-subbody">
      {view === "video" && videoList(true)}
      {view === "images" && <div className="qs-rp-list">{p.imageMenu(() => setView("main"))}</div>}
      {view === "voices" && p.onDialogueMode && (
        <DialogueModePicker value={p.dialogueMode} onPick={(m) => { p.onDialogueMode!(m); setView("main"); }} />
      )}
      {view === "director" && <div className="qs-rp-list">{p.backendMenu(() => setView("main"))}</div>}
      {view === "loras" && p.onVideoLoras && (
        <LoraStack model={p.videoModel} value={picks} onChange={p.onVideoLoras} />
      )}
    </div>
  );

  const foot = view === "main" && (
    <div className="qs-rp-foot">
      <span className="sz">
        {p.aspect ? `Frame ${p.aspect}${ASPECT_WORD[p.aspect] ? `, ${ASPECT_WORD[p.aspect]}` : ""}` : "Frame from the project"}
      </span>
      {p.onOpenSettings && (
        <button type="button" className="qs-rp-link" onClick={() => { p.onClose(); p.onOpenSettings!(); }}>
          Project settings
        </button>
      )}
      {p.onOpenWorkflows && (
        <button type="button" className="qs-rp-link" onClick={() => { p.onClose(); p.onOpenWorkflows!(); }}>
          Workflows and ComfyUI
        </button>
      )}
    </div>
  );

  const body = (
    <div ref={ref} tabIndex={-1} role="dialog" aria-label="How this episode renders"
         className={"qs-rp qs-sheet " + (p.phone ? "sheet" : "pop")}>
      {p.phone && <span className="qs-rp-grab" aria-hidden />}
      {head}
      <div className="qs-rp-scroll ns-scroll">
        {view === "main" ? main : sub}
        {foot}
      </div>
      {p.phone && view === "main" && (
        <button type="button" className="qs-rp-done" onClick={p.onClose}>
          <Check size={16} strokeWidth={1.75} aria-hidden /> Done
        </button>
      )}
    </div>
  );

  // A phone sheet is `position: fixed`, and the dock it is opened from sits
  // inside surfaces that may carry a backdrop-filter — which would make the
  // sheet resolve against them. Portalled to <body>, it resolves against the
  // viewport whatever the shell does.
  if (p.phone) {
    return createPortal(
      <div className="qs-rp-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) p.onClose(); }}>
        {body}
      </div>,
      document.body,
    );
  }
  return body;
}
