// One Civitai model, in full — the view the hub's grid opens onto.
//
// WHY A WHOLE VIEW AND NOT A RAIL. What a 320px sidebar could hold was the
// name, four tags and a version list, which is roughly what the card already
// showed; the things that actually decide whether a workflow is worth
// importing were all missing. Those are the media (and on these model types
// the media are VIDEO, so a still grid of grey placeholders was the common
// case), the author's description — which is where the required node packs,
// the weights and the sampler settings are written down — and the per-version
// changelog. None of that fits beside a search grid, so it gets the dialog.
//
// IT LIVES INSIDE THE HUB'S DIALOG, under the hub's own tabs, with a back link
// — the redesign draws it that way, and it means there is one scrim and one
// frame rather than a second modal stacked on the first. Escape still steps
// back to the grid rather than closing the hub (the capture listener below).
//
// COMMENTS ARE NOT HERE, and that is measured rather than skipped: the v1
// comments route is gone (404, serving 80KB of the site's own HTML) and the
// tRPC route the site itself uses answers 401 with "Please use the public API
// instead". `stats.commentCount` is 0 on every model, including a LoRA with
// 26k thumbs-up, so rendering it would state a falsehood about a busy thread.
// The screen says so in a sentence and links out.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, Check, ChevronDown, ChevronLeft, ChevronRight, Download, ExternalLink, Eye, Film,
  Heart, Image as ImageIcon, Info, Loader2, Maximize2, MessageSquare, Minimize2, Stethoscope,
} from "lucide-react";
import CompatPanel from "./CompatPanel";
import RichHtml from "../../lib/richHtml";
import {
  canDownload, explicit, getModelDetails, getModelImages, getToken, isVideo, mediaUrl,
  showcaseMedia,
  downloadUrlFor, modelDir, sha256Of, weightFile, workflowFile,
  type CivitaiMedia, type CivitaiModel, type CivitaiVersion,
} from "../../lib/civitai";
import { familyForBaseModel, registerLocalLora } from "../../lib/localLoras";
import { importGuidance } from "../../lib/loraGuide";
import { FAMILIES } from "../../lib/engineCatalog";
import { isDesktop, openExternal } from "../../lib/desktop";
import type { CompatReport } from "../../lib/compat";
import "../../styles/qs-hub.css";

/** A small tag in the redesign's chip style. `tone` colours the text only. */
export function Chip({ tone, children, title }: {
  tone?: "ok" | "acc" | "bad" | ""; children: React.ReactNode; title?: string;
}) {
  return <span className={`qh-chip ${tone ?? ""}`} title={title}>{children}</span>;
}

export const num = (n?: number) =>
  n == null ? "—" : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);

const date = (s?: string) => (s ? new Date(s).toISOString().slice(0, 10) : null);
const mb = (kb: number) => (kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);

/** What the kind of thing is called, in the hub's own words. */
const typeWords = (t: string) =>
  t === "Workflows" ? "Workflow" : t === "LORA" ? "Style add-on" : t === "Checkpoint" ? "Model"
    : t === "Upscaler" ? "Upscaler" : t;

/* ── one piece of media ─────────────────────────────────────────────────── */

/**
 * ONLY THE HERO IS EVER A <video>. A thumbnail asks the CDN for the poster
 * frame instead, which is both the bandwidth fix — the videos on one workflow
 * page measured 4MB, 8MB, 25MB and 161MB, and a strip of 36 `preload=
 * "metadata"` elements pulled all of them — and the decoder fix, the same
 * element budget the take filmstrip runs into.
 */
function Media({ m, hero, revealed, onReveal }: {
  m: CivitaiMedia; hero: boolean; revealed: boolean; onReveal: () => void;
}) {
  const blur = !revealed && explicit(m.nsfwLevel);
  const cls = blur ? "ns-cvblur" : undefined;
  // Media is user-uploaded content from a public site: shown, never trusted.
  // `no-referrer` keeps this app's URL out of Civitai's logs, and a video is
  // muted by default so flipping through a strip cannot shout.
  const body = hero && isVideo(m)
    ? <video src={mediaUrl(m, "hero")} poster={mediaUrl(m, "poster")} className={cls}
             muted loop playsInline autoPlay controls={!blur} preload="metadata" />
    : <img src={mediaUrl(m, hero ? "hero" : "thumb")} alt="" className={cls}
           loading={hero ? "eager" : "lazy"} referrerPolicy="no-referrer" />;

  return (
    <>
      {body}
      {blur && (
        <button className="ns-cvreveal" onClick={(e) => { e.stopPropagation(); onReveal(); }}>
          <Eye size={hero ? 18 : 13} />
          {hero && <span>Explicit. Click to show</span>}
        </button>
      )}
    </>
  );
}

/* ── the view ───────────────────────────────────────────────────────────── */

export default function CivitaiDetailModal({
  model, kind, importing, error, compat, checking, engineOk, onCheck, onImport, onClose, backLabel,
}: {
  model: CivitaiModel;
  /** whether a local engine answered — weights need somewhere to land */
  engineOk?: boolean;
  /** what the hub is searching for — decides whether a version can be imported */
  kind: "workflows" | "loras" | "models";
  importing: boolean;
  /** the hub's import error, shown HERE because this is where the button is —
   *  a gated download fails often (every tokenless one does) */
  error: string | null;
  /** the result of "will this run here", once it has been asked */
  compat: CompatReport | null;
  checking: boolean;
  onCheck: (m: CivitaiModel, v: CivitaiVersion) => void;
  onImport: (m: CivitaiModel, v: CivitaiVersion) => void;
  /** back to the grid */
  onClose: () => void;
  /** the back link's words: the tab this view was opened from */
  backLabel?: string;
}) {
  // The search result is already a complete-enough model (it carries the
  // description and every version), so the screen paints from it immediately
  // and the two fetches only ever ADD. A slow or failed gallery must not hold
  // up a decision the user can already make.
  const [full, setFull] = useState<CivitaiModel>(model);
  const [gallery, setGallery] = useState<CivitaiMedia[]>([]);
  const [loadingMedia, setLoadingMedia] = useState(true);
  const [idx, setIdx] = useState(0);
  const [verIdx, setVerIdx] = useState(0);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [fullscreen, setFullscreen] = useState(false);
  const [dlBusy, setDlBusy] = useState(false);
  const [dlMsg, setDlMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    const ctl = new AbortController();
    const token = getToken();
    void getModelDetails(model.id, token).then((d) => { if (live) setFull(d); }).catch(() => {});
    void getModelImages(model.id, { limit: 40, token, signal: ctl.signal })
      .then((g) => { if (live) setGallery(g); })
      .catch(() => {})                       // the showcase alone is a fine gallery
      .finally(() => { if (live) setLoadingMedia(false); });
    return () => { live = false; ctl.abort(); };
  }, [model.id]);

  // Start at the top: the view replaces the grid in the same scroller.
  useEffect(() => { rootRef.current?.scrollTo({ top: 0 }); }, [model.id]);

  // The author's showcase first — it is the pitch — then community posts.
  // They are disjoint sets, measured: 20 and 16 items with no URL in common.
  const media = useMemo<CivitaiMedia[]>(
    () => [...showcaseMedia(full), ...gallery], [full, gallery]);
  const cur = media[Math.min(idx, media.length - 1)];
  const versions = full.modelVersions ?? [];
  const ver = versions[verIdx];

  const step = useCallback((d: number) => {
    setIdx((i) => (media.length ? (i + d + media.length) % media.length : 0));
  }, [media.length]);

  /**
   * Fullscreens the STAGE, not just the `<img>`/`<video>` — the same
   * `element.requestFullscreen?.()` pattern the main player dock already uses,
   * called on the container rather than the media element so the prev/next
   * arrows and the explicit-reveal button keep working without leaving
   * fullscreen. `?.()` matters here specifically: WKWebView (the desktop
   * build) has supported element-level Fullscreen only since relatively recent
   * macOS releases, so an older one silently no-ops instead of throwing.
   */
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else void stageRef.current?.requestFullscreen?.();
  }, []);

  // The UA exits fullscreen on Escape natively — this listener does not need
  // to, and MUST NOT also step back on that same keypress, or one Escape does
  // two things a user only asked one of.
  useEffect(() => {
    const onFsChange = () => setFullscreen(document.fullscreenElement === stageRef.current);
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  // Escape steps back to the grid, not out of the hub. A capture listener on
  // the document runs before ModalShell's window listener, and stopping it
  // here is what keeps one Escape to one step. Arrows and F are skipped while
  // focus is in a field — a version picker or a typed search is not the
  // gallery.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT"
        || t.isContentEditable);
      if (e.key === "Escape") {
        if (document.fullscreenElement) return;
        e.stopPropagation(); onClose(); return;
      }
      if (typing) return;
      if (e.key === "ArrowLeft") { e.stopPropagation(); step(-1); }
      if (e.key === "ArrowRight") { e.stopPropagation(); step(1); }
      if (e.key.toLowerCase() === "f" && !e.metaKey && !e.ctrlKey) { e.stopPropagation(); toggleFullscreen(); }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose, step, toggleFullscreen]);

  // Keep the selected thumbnail in view when the arrows move it.
  useEffect(() => {
    stripRef.current?.children[idx]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [idx]);

  const reveal = (url: string) => setRevealed((s) => new Set(s).add(url));
  const blurredCount = media.filter((m) => explicit(m.nsfwLevel) && !revealed.has(m.url)).length;
  const revealAll = () => setRevealed(new Set(media.map((m) => m.url)));
  const wf = ver ? workflowFile(ver) : null;
  // Where this KIND of model belongs in ComfyUI. Null means we do not know,
  // and a weight file in the wrong directory is invisible to the loader that
  // wants it — so the download declines rather than guessing.
  const dir = modelDir(full.type);
  // A zipped pack is offered for LoRAs only: models/loras is the one place
  // something unpacks it once it lands (`loraReconcile`).
  const weights = ver ? weightFile(ver, { packs: dir === "loras" }) : null;
  const isPackFile = !!weights && /\.zip$/i.test(weights.name);

  // WHICH MODEL A LORA IS FOR is the one thing the engine cannot work out for
  // itself: `models/loras/` gives filenames, and nothing in a filename says
  // whether an adapter is SD 1.5 or Wan. Civitai does say, in `baseModel`, so
  // it is captured HERE — at the only moment it is known — and kept in
  // `localLoras`. Without it the file downloads and no picker ever mentions it.
  const isLora = dir === "loras";
  const guessed = familyForBaseModel(ver?.baseModel);
  // The guess is a DEFAULT, not a verdict. `familyForBaseModel` returns null
  // rather than guessing on an ambiguous tag ("Wan Video" names no generation),
  // and a user who knows better must be able to say so — an adapter filed
  // under the wrong family is one that renders nothing and logs shape errors.
  const [famPick, setFamPick] = useState<string | null>(null);
  useEffect(() => { setFamPick(null); }, [verIdx, full.id]);
  const loraFamily = famPick ?? guessed;
  const famName = (id: string | null) => FAMILIES.find((f) => f.id === id)?.name ?? id;
  // What the AUTHOR says about using it, read off the version's notes and the
  // model page (in that order) — the one moment both are in hand. Kept as a
  // hint: every trained word is shown, the stated range becomes the slider's
  // band, and nothing is written into a prompt (`loraGuide.ts`).
  const guidance = useMemo(
    () => (isLora ? importGuidance([ver?.description, full.description], ver?.trainedWords ?? []) : {}),
    [isLora, ver, full.description]);

  /**
   * Stream the weights into the engine's models directory.
   *
   * Deliberately fire-and-forget past the first await: the Rust task outlives
   * this view (a 12GB LoRA is not a dialog's lifetime) and reports itself
   * through `download://progress`, which the queue popover already renders.
   * Awaiting it here would tie a multi-minute download to a screen the user
   * has every reason to close.
   */
  const getWeights = async () => {
    if (!ver || !weights || !dir) return;
    setDlBusy(true); setDlMsg(null);
    try {
      const { invoke } = await import("../../lib/desktop");
      const dest = await invoke<string>("engine_model_path",
        { kind: dir, filename: weights.name });
      if (!dest) throw new Error(`could not resolve where to put ${weights.name}`);
      // The id is the FILE: two models sharing one file must not report each
      // other's progress. `owner` attributes a resumed download to this model
      // rather than to whatever else names the same filename.
      void invoke<string>("download_model_file", {
        id: weights.name,
        url: downloadUrlFor(ver, weights),
        dest,
        sha256: sha256Of(weights),
        token: getToken(),
        owner: `civitai/${full.id}`,
      }).catch((e) => setDlMsg({ bad: true, text: String((e as Error)?.message ?? e) }));
      // Registered BEFORE the bytes land, deliberately: the download outlives
      // this view (that is the whole point of the fire-and-forget above), so
      // a record written on completion would be a record nobody is around to
      // write. Existence is always re-checked against `engine_status.files`,
      // so an entry whose download failed simply never appears in a picker.
      if (isLora && loraFamily) {
        registerLocalLora({
          filename: weights.name,
          family: loraFamily,
          name: full.name,
          ...(ver?.trainedWords?.[0] ? { trigger: ver.trainedWords[0] } : {}),
          ...(ver?.baseModel ? { baseModel: ver.baseModel } : {}),
          source: `civitai/${full.id}`,
          ...(guidance.words ? { words: guidance.words } : {}),
          ...(guidance.range ? { range: guidance.range } : {}),
          ...(guidance.strength !== undefined ? { strength: guidance.strength } : {}),
          ...(guidance.guide ? { guide: guidance.guide } : {}),
        });
      }
      setDlMsg({
        bad: false,
        text: isLora && loraFamily
          ? isPackFile
            ? `Downloading ${weights.name}, a pack. It is unpacked once it lands, and the `
              + `add-ons inside appear in the style add-on picker for ${famName(loraFamily)}.`
            : `Downloading ${weights.name}. It will appear in the style add-on picker for `
              + `${famName(loraFamily)}.`
          : `Downloading ${weights.name} into models/${dir}/.`,
      });
    } catch (e) {
      setDlMsg({ bad: true, text: String((e as Error)?.message ?? e) });
    } finally {
      setDlBusy(false);
    }
  };
  const file = kind === "workflows" ? wf : weights;
  const license = [
    full.allowCommercialUse?.length ? `Commercial use: ${full.allowCommercialUse.join(", ")}` : "No commercial use",
    full.allowDerivatives === false ? "no derivatives" : null,
    full.allowNoCredit === false ? "credit required" : null,
  ].filter(Boolean) as string[];
  const famFit = loraFamily ? FAMILIES.find((f) => f.id === loraFamily) : null;

  // Why the download / import button is dead, said beside it. Each reason is a
  // DIFFERENT fix, so they are not collapsed into one line.
  const weightsWhy = !isDesktop()
    ? "The browser cannot download weights. Use the desktop app."
    : !weights ? "This version publishes no weight file."
    : !dir ? `Nothing here knows where a "${full.type}" belongs in ComfyUI, so it `
      + "would land somewhere no loader looks."
    : !engineOk ? "No local engine answered, so there is nowhere to put it. Set one "
      + "up under This computer first."
    : !canDownload() ? "Add a Civitai API token in the hub first. Every download is "
      + "gated, including ones marked public."
    : isLora && !loraFamily
      ? `Pick which model this is for below. "${ver?.baseModel ?? "no base model"}" `
        + "does not name one of the families this app installs, and an add-on "
        + "filed under the wrong model loads nothing."
    : null;

  return (
    <div className="qh-detail" ref={rootRef}>
      {/* ── media + description ── */}
      <div className="qh-dmain">
        <button className="qh-back" onClick={onClose}>
          <ChevronLeft size={15} strokeWidth={1.75} /> {backLabel ?? "Back"}
        </button>
        {/* The STAGE always spans the section's FULL WIDTH — only its height
            adapts, and never via `aspect-ratio` on this box. That was tried
            and is wrong: this div is a flex child stretched to fill the
            column, and per the CSS aspect-ratio spec, once a `max-height`
            clamps the ratio-derived height, the browser recomputes the WIDTH
            to preserve the ratio too — so a portrait item narrowed the whole
            card down to a thin column instead of letterboxing inside it.
            Fixed height by orientation avoids that coupling entirely;
            `object-fit: contain` on the media does the letterboxing.

            `ref` is the fullscreen TARGET. The inline height below is
            overridden by `.ns-cvgal:fullscreen` in CSS (an `!important`
            stylesheet rule beats a plain inline declaration). */}
        <div className="qh-galwrap">
          <div className="ns-cvgal qh-stage" ref={stageRef} style={{
            height: cur?.width && cur.height && cur.height > cur.width ? 460 : 380,
          }}>
            {cur ? (
              <Media key={cur.url} m={cur} hero revealed={revealed.has(cur.url)}
                     onReveal={() => reveal(cur.url)} />
            ) : (
              <span style={{ fontSize: 13, color: "var(--ink3)", display: "flex", gap: 7, alignItems: "center" }}>
                {loadingMedia
                  ? <><Loader2 size={14} className="ns-spin" /> Loading previews…</>
                  : <><ImageIcon size={14} strokeWidth={1.75} /> This one has no preview pictures.</>}
              </span>
            )}
            {media.length > 1 && (
              <>
                <button className="ns-cvnav l" onClick={() => step(-1)} aria-label="Previous">
                  <ChevronLeft size={16} />
                </button>
                <button className="ns-cvnav r" onClick={() => step(1)} aria-label="Next">
                  <ChevronRight size={16} />
                </button>
              </>
            )}
            {cur && (
              <button className="ns-cvfull" onClick={toggleFullscreen}
                      aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
                      title={fullscreen ? "Exit fullscreen (Esc)" : "Fullscreen (F)"}>
                {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
            )}
          </div>
        </div>

        {media.length > 0 && (
          <>
            <div className="ns-cvstrip qh-strip" ref={stripRef}>
              {media.map((m, i) => (
                <button key={m.url} className={"ns-cvthumb qh-thumb" + (i === idx ? " on" : "")}
                        aria-pressed={i === idx}
                        onClick={() => setIdx(i)}
                        title={m.from === "author"
                          ? `${m.versionName ?? "showcase"}, by the author`
                          : `Community post${m.username ? ` by ${m.username}` : ""}`}>
                  <Media m={m} hero={false} revealed={revealed.has(m.url)}
                         onReveal={() => reveal(m.url)} />
                  {isVideo(m) && <span className="tag"><Film size={9} /></span>}
                </button>
              ))}
            </div>
            <div className="qh-medialine">
              <span className="num">{idx + 1} of {media.length}</span>
              <span>{cur?.from === "author"
                ? `From the author${cur.versionName ? `, ${cur.versionName}` : ""}`
                : `Community post${cur?.username ? ` by ${cur.username}` : ""}`}</span>
              {cur?.width ? <span className="num">{cur.width} by {cur.height}</span> : null}
              {cur?.stats?.likeCount ? (
                <span><Heart size={12} strokeWidth={1.75} /> <span className="num">{num(cur.stats.likeCount)}</span></span>
              ) : null}
              {/* Per-item reveal is the default — one misclick should not
                  unblur a screen. But a model that is explicit throughout would
                  then be 29 clicks, so the whole-gallery version is offered
                  once, deliberately, and only when there is something to show. */}
              {blurredCount > 0 && (
                <button className="qh-link" onClick={revealAll}>
                  Show {blurredCount} explicit
                </button>
              )}
            </div>
          </>
        )}

        {compat && kind === "workflows" && <CompatPanel r={compat} boxed />}

        <div className="qh-about">
          <h3>From the author</h3>
          {full.description?.trim()
            ? <RichHtml html={full.description} />
            : <p style={{ color: "var(--ink3)", margin: 0 }}>The author wrote no description.</p>}
        </div>

        {ver?.description?.trim() && (
          <div className="qh-about">
            <h3>About {ver.name}</h3>
            <RichHtml html={ver.description} />
          </div>
        )}

        <div className="qh-check" style={{ color: "var(--ink3)", fontSize: 12 }}>
          <span className="g"><MessageSquare size={14} strokeWidth={1.75} /></span>
          <span className="b">
            Civitai's public API does not serve comments, so they are not shown here. They are
            worth reading on these: it is where the "which node pack" answers end up.{" "}
            {/* The plain model URL, not a deep link to the comments: the page is
                client-rendered (its served HTML contains no comment anchor at
                all), so any #comments would be a guess that lands somewhere else. */}
            <button className="qh-link" onClick={() => void openExternal(`https://civitai.com/models/${full.id}`)}>
              Read them on Civitai
            </button>
          </span>
        </div>
      </div>

      {/* ── the side column: what to do with it ── */}
      <aside className="qh-dside">
        <div>
          <h2 className="qh-dname">{full.name}</h2>
          <div className="qh-dchips">
            <Chip>{typeWords(full.type)}</Chip>
            {(full.baseModels ?? []).slice(0, 2).map((b) => <Chip key={b}>For {b}</Chip>)}
            {file && <Chip><span className="num">{mb(file.sizeKB)}</span></Chip>}
            {full.nsfw && <Chip tone="bad">Explicit</Chip>}
          </div>
          <div className="qh-dstats">
            <span title="Downloads"><Download size={12} strokeWidth={1.75} /> <span className="num">{num(full.stats?.downloadCount)}</span></span>
            <span title="Thumbs up"><Heart size={12} strokeWidth={1.75} /> <span className="num">{num(full.stats?.thumbsUpCount)}</span></span>
            {full.stats?.tippedAmountCount ? (
              <span title="Buzz tipped">⚡ <span className="num">{num(full.stats.tippedAmountCount)}</span></span>
            ) : null}
            <span>by {full.creator?.username ?? "unknown"}</span>
          </div>
        </div>

        {/* One version at a time. A dropdown rather than a list: the picked one
            is what every line below is about. */}
        {versions.length > 0 ? (
          <>
            <label className="qh-verbtn">
              <span className="k">Version</span>
              <select value={verIdx} aria-label="Version"
                      onChange={(e) => setVerIdx(Number(e.target.value))}>
                {versions.map((v, i) => (
                  <option key={v.id} value={i}>
                    {v.name}{i === 0 ? ", the newest" : ""}{v.baseModel ? ` (${v.baseModel})` : ""}
                  </option>
                ))}
              </select>
              <ChevronDown size={15} strokeWidth={1.75} />
            </label>
            <div className="qh-vermeta">
              {file ? `${file.name}, ${mb(file.sizeKB)}` : kind === "workflows"
                ? "No workflow file or archive on this version" : "No weights on this version"}
              {date(ver?.publishedAt ?? ver?.createdAt) ? `. Published ${date(ver?.publishedAt ?? ver?.createdAt)}` : ""}
            </div>
          </>
        ) : (
          <p className="qh-note">No published versions.</p>
        )}

        {/* WILL IT WORK HERE — only what is known, never a guess dressed as a
            check. For a workflow the honest answer needs the graph, so it is a
            button that fetches and reads it (storing nothing). */}
        <div className="qh-work">
          <h3 className="qh-h3">Will it work here?</h3>
          {kind === "workflows" ? (
            compat ? (
              <div className="qh-check">
                <span className={`g ${compat.verdict === "ready" ? "ok" : compat.verdict === "unknown" ? "" : "acc"}`}>
                  {compat.verdict === "ready" ? <Check size={14} strokeWidth={2} /> : <AlertTriangle size={14} strokeWidth={1.75} />}
                </span>
                <span className="b">
                  <span className="t1">{compat.headline}</span>
                  <span className="t2">Details are under the pictures.</span>
                </span>
              </div>
            ) : (
              <div className="qh-check">
                <span className="g"><Info size={14} strokeWidth={1.75} /></span>
                <span className="b">
                  <span className="t1">Not checked yet</span>
                  <span className="t2">Reads the workflow itself and compares it with this computer. Nothing is saved.</span>
                </span>
              </div>
            )
          ) : isLora ? (
            <>
              {famFit ? (
                <div className="qh-check">
                  <span className="g ok"><Check size={14} strokeWidth={2} /></span>
                  <span className="b">
                    <span className="t1">Fits {famFit.name}</span>
                    {!famPick && ver?.baseModel && <span className="t2">The author tagged it {ver.baseModel}</span>}
                  </span>
                </div>
              ) : (
                <div className="qh-check">
                  <span className="g acc"><AlertTriangle size={14} strokeWidth={1.75} /></span>
                  <span className="b">
                    <span className="t1">Pick which model it is for</span>
                    <span className="t2">"{ver?.baseModel ?? "no base model"}" does not name one of the models this app installs</span>
                  </span>
                </div>
              )}
              {(guidance.range || guidance.strength !== undefined) && (
                <div className="qh-check">
                  <span className="g"><Info size={14} strokeWidth={1.75} /></span>
                  <span className="b">
                    {/* The author's stated weight, QUOTED so it can be checked
                        against the description — the parse is guarded, not
                        infallible. */}
                    <span className="t1">
                      Strength {guidance.range ? <span className="num">{guidance.range.min}–{guidance.range.max}</span> : null}
                      {guidance.range && guidance.strength !== undefined ? ", " : ""}
                      {guidance.strength !== undefined ? <>a new pick starts at <span className="num">{guidance.strength}</span></> : ""}
                    </span>
                    {guidance.quote && <span className="t2">“{guidance.quote}”</span>}
                  </span>
                </div>
              )}
              {!!guidance.guide?.stray?.length && (
                <div className="qh-check">
                  <span className="g acc"><AlertTriangle size={14} strokeWidth={1.75} /></span>
                  <span className="b">
                    <span className="t1">The description also names{" "}
                      {guidance.guide.stray.slice(0, 3).map((w) => `"${w}"`).join(", ")}</span>
                    <span className="t2">This version's training does not list it. A word it never learned does nothing in a prompt.</span>
                  </span>
                </div>
              )}
            </>
          ) : null}
          {kind !== "workflows" && (
            <div className="qh-check">
              <span className={`g ${engineOk ? "ok" : "acc"}`}>
                {engineOk ? <Check size={14} strokeWidth={2} /> : <AlertTriangle size={14} strokeWidth={1.75} />}
              </span>
              <span className="b">
                <span className="t1">{engineOk ? "A local engine is ready for it" : "No local engine answered"}</span>
                {dir && <span className="t2">Lands in models/{dir}/</span>}
              </span>
            </div>
          )}
        </div>

        {/* THE FAMILY PICKER. Always shown for a style add-on, not only when
            the guess fails: the guess is right most of the time and wrong
            silently, and "which model is this for" is the one fact that
            decides whether the download is ever usable. */}
        {isLora && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span className="qh-lbl">For which model</span>
            <span className="qh-select wide">
              <select aria-label="For which model" value={loraFamily ?? ""}
                      onChange={(e) => setFamPick(e.target.value || null)}>
                {!loraFamily && <option value="">Pick a model</option>}
                {FAMILIES.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}{f.id === guessed ? ", the author's tag" : ""}
                  </option>
                ))}
              </select>
              <ChevronDown size={15} strokeWidth={1.75} />
            </span>
          </div>
        )}

        {ver && (ver.trainedWords ?? []).length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span className="qh-lbl">Trigger words, optional</span>
            <div className="qh-dchips">
              {(ver.trainedWords ?? []).slice(0, 8).map((w) => <span key={w} className="qh-word">{w}</span>)}
            </div>
          </div>
        )}

        {license.length > 0 && (
          <p className="qh-note" style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
            <Info size={13} strokeWidth={1.75} style={{ flex: "none", marginTop: 2 }} />
            <span>{license.join(", ")}</span>
          </p>
        )}

        <span style={{ flex: 1 }} />

        {kind === "workflows" ? (
          <>
            <p className="qh-note">
              {!canDownload()
                ? isDesktop()
                  ? "Add a Civitai API token in the hub first. Every download is gated, "
                    + "including ones marked public."
                  : "The browser can search Civitai but not download from it. Use the desktop "
                    + "app, or paste the workflow's JSON in the hub."
                : "Imported as a draft. It appears in the composer after its first render succeeds."}
            </p>
            <div className="qh-dacts">
              {/* Asked BEFORE importing, because the answer is what decides
                  whether to import: this fetches the graph and reads it,
                  stores nothing. */}
              <button className="qh-btn lg fill"
                      disabled={!file || checking || !ver || !canDownload()}
                      onClick={() => ver && onCheck(full, ver)}>
                {checking ? <Loader2 size={14} className="ns-spin" /> : <Stethoscope size={14} strokeWidth={1.75} />}
                Will this run here?
              </button>
              <button className="qh-btn pri lg"
                      disabled={!file || importing || !ver || !canDownload()}
                      onClick={() => ver && onImport(full, ver)}>
                {importing ? <Loader2 size={14} className="ns-spin" /> : <Download size={14} strokeWidth={1.75} />}
                {file ? `Import ${ver?.name ?? "this version"}` : "Nothing to import"}
              </button>
            </div>
          </>
        ) : (
          // WEIGHTS DOWNLOAD, and for a long time this said they did not. The
          // Rust command was always general — `download_model_file` takes a
          // url, a destination, a sha256 and a TOKEN, and refuses Civitai's
          // HTML gate — and the capability allow-list already permits
          // civitai.com. Nothing was missing except the call.
          <>
            <p className="qh-note">
              {weightsWhy ?? (isLora
                ? "Saved with this computer's add-ons. It then shows under Style add-ons for "
                  + `${famName(loraFamily)} shots you render here.`
                : <>Lands in <span className="mono">models/{dir}/</span>. Progress shows in the queue; it
                    keeps going if you close this.</>)}
            </p>
            <div className="qh-dacts">
              <button className="qh-btn pri lg"
                      disabled={!weights || !dir || !engineOk || !canDownload() || dlBusy
                                || (isLora && !loraFamily)}
                      onClick={() => void getWeights()}>
                {dlBusy ? <Loader2 size={14} className="ns-spin" /> : <Download size={14} strokeWidth={1.75} />}
                {weights ? <>Download <span className="dim num">{mb(weights.sizeKB)}</span></> : "No weights on this version"}
              </button>
              <button className="qh-btn lg" onClick={() => void openExternal(`https://civitai.com/models/${full.id}`)}>
                <ExternalLink size={14} strokeWidth={1.75} /> Civitai
              </button>
            </div>
            {dlMsg && <p className={`qh-note ${dlMsg.bad ? "bad" : "ok"}`}>{dlMsg.text}</p>}
          </>
        )}
        {kind === "workflows" && (
          <button className="qh-btn" onClick={() => void openExternal(`https://civitai.com/models/${full.id}`)}>
            <ExternalLink size={14} strokeWidth={1.75} /> Open on Civitai
          </button>
        )}

        {error && <div className="qh-err"><AlertTriangle size={14} />{error}</div>}
      </aside>
    </div>
  );
}
