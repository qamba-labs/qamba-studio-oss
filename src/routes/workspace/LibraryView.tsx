// The library: every picture, clip and sound the project has, as one grid you
// filter by what it is (everything, images, video, sound) or by a collection
// you filed it into. Upload and Generate sit in the pane's tab row; the
// generate composer opens under the grid. Cards drag onto the timeline, onto a
// collection chip (to file them) or onto the bin chip.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check, ClipboardPaste, Columns2, CopyPlus, Eye, EyeOff, FolderOpen, Loader2, MoreHorizontal, Pencil,
  Play, Plus, RotateCcw, Search, Sparkles, Trash2, Upload, Volume2, X,
} from "lucide-react";
import GenComposer from "../../components/shell/GenComposer";
import { PreviewFrame } from "../../components/shell/JobPreview";
import BatchCompare from "../../components/shell/BatchCompare";
import { groupByBatch, outputContext } from "../../lib/batchGen";
import { BATCH_SCAN_MAX, loadBatchMembers } from "../../lib/db/batchAssets";
import { useProjectRole } from "../../hooks/useProjectRole";
import VideoPreviewThumb from "../../components/ui/VideoPreviewThumb";
import AudioPreviewThumb from "../../components/ui/AudioPreviewThumb";
import Dropdown from "../../components/ui/Dropdown";
import ModalShell from "../../components/modals/ModalShell";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { pasteClaimed } from "../../lib/timelineSignals";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import {
  assetUrl, deleteAssets, loadAssetCounts, loadAssets, registerAsset, restoreAssets, trashAssets,
} from "../../lib/db/assets";
import { probedUploadMeta } from "../../lib/mediaProbe";
import {
  addToCollection, createCollection, deleteCollection, loadCollectionAssets,
  loadCollectionCounts, loadCollections, removeFromCollection, renameCollection,
  setCollectionHidden,
} from "../../lib/db/collections";
import { clipboardMediaFiles, isEditableTarget, pasteChord, readClipboardMedia } from "../../lib/clipboardMedia";
import { recipeFor } from "../../lib/genRecipe";
import { enqueueJob, loadPendingGenerations } from "../../lib/db/jobs";
import { loadCatalog } from "../../lib/catalog";
import { modelKeyOf } from "../../lib/projectSettings";
import { supabase, mediaUrl } from "../../lib/supabase";
import { deleteMedia, uploadMedia } from "../../lib/upload";
import type { Asset } from "../../lib/db/types";
import { PaneActions } from "./ChatChrome";
import "../../styles/qs-board.css";

/* ═══════════════════════════════════════════════════════ library view ══ */
/** What the grid is showing: every file (optionally one kind), one
 *  collection, or the bin. Where "every file" comes from — this project, or
 *  everything you own — is the separate `scope`. */
type LibSel =
  | { mode: "all"; kind: string | null }
  | { mode: "collection"; id: string }
  | { mode: "trash" };
type Scope = "project" | "library";

/** Rows fetched per page — grown as the sentinel at the foot of the grid
 *  comes into view. See the IntersectionObserver effect in LibraryView. */
const LIB_PAGE = 160;

/** The type filter. Frames and renders are kinds of their own in the
 *  registry; they get a pill only when there are any. */
const KINDS: { kind: string | null; label: string; always: boolean }[] = [
  { kind: null, label: "Everything", always: true },
  { kind: "image", label: "Images", always: true },
  { kind: "video", label: "Video", always: true },
  { kind: "audio", label: "Sound", always: true },
  { kind: "frame", label: "Frames", always: false },
  { kind: "render", label: "Renders", always: false },
];
const KIND_WORD: Record<string, string> = {
  image: "Image", video: "Video", audio: "Sound", frame: "Frame", render: "Render", file: "File",
};
const GEN_KEY = "qamba.library.generate";
const fmtClock = (ms: number) =>
  `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

/** A card's title: what the asset says it is, else what it was asked for,
 *  else its file name without the upload prefix. */
function assetTitle(a: Asset): string {
  const m = (a.meta ?? {}) as Record<string, unknown>;
  for (const k of ["label", "title", "name"]) {
    if (typeof m[k] === "string" && (m[k] as string).trim()) return (m[k] as string).trim();
  }
  if (typeof m.prompt === "string" && m.prompt.trim()) {
    const p = m.prompt.trim().replace(/\s+/g, " ");
    return p.length > 70 ? `${p.slice(0, 68)}…` : p;
  }
  const file = a.b2_key.split("/").pop() ?? a.b2_key;
  return file.replace(/^\d{10,}_/, "").replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_-]+/g, " ");
}

export function LibraryView({ projectId }: { projectId: string | null }) {
  const ws = useWorkspaceStore();
  const role = useProjectRole(projectId);
  const [sel, setSel] = useState<LibSel>({ mode: "all", kind: null });
  const [scope, setScope] = useState<Scope>(projectId ? "project" : "library");
  useEffect(() => {
    setSel({ mode: "all", kind: null });
    setScope(projectId ? "project" : "library");
  }, [projectId]);
  const [search, setSearch] = useState("");
  const [uploading, setUploading] = useState<number | null>(null);
  /** which card's recipe is being read back off its job row, and why one failed */
  const [reusing, setReusing] = useState<string | null>(null);
  const [reuseErr, setReuseErr] = useState<string | null>(null);
  /** what the last paste did — an empty clipboard and a blocked one both look
   *  like the button doing nothing, so both say so */
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const chord = useMemo(pasteChord, []);
  /** drop target under the pointer, so the chip shows where a card will land */
  const [over, setOver] = useState<string | null>(null);
  /** files dragged in from the desktop, over the grid */
  const [fileOver, setFileOver] = useState(false);
  const [newColl, setNewColl] = useState<string | null>(null);          // draft name; null = closed
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  /** Binning is reversible and unasked; leaving the bin is the only thing here
   *  that destroys bytes, so both purge paths ask. Dropping a collection
   *  destroys no media, but it does destroy the sorting work that filled it —
   *  which is the whole point of the feature — so it asks too. */
  const [askEmpty, setAskEmpty] = useState(false);
  const [armedPurge, setArmedPurge] = useState<string | null>(null);
  const [askDropColl, setAskDropColl] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // The composer is opened by Generate, and opens itself when a card's recipe
  // or a reference is handed to it — those land in the store and would wait
  // there unseen with the dock shut.
  const [genOpen, setGenOpenState] = useState<boolean>(() => {
    try { return localStorage.getItem(GEN_KEY) === "1"; } catch { return false; }
  });
  const setGenOpen = (v: boolean) => {
    setGenOpenState(v);
    try { localStorage.setItem(GEN_KEY, v ? "1" : "0"); } catch { /* private mode */ }
  };
  useEffect(() => {
    if ((ws.genPreset || ws.refShelf.length) && !genOpen) setGenOpen(true);
  }, [ws.genPreset, ws.refShelf.length]);   // eslint-disable-line react-hooks/exhaustive-deps
  // What is being generated right now. Two jobs at once: this drives the
  // placeholder cards, and its emptiness is what decides whether the grid
  // polls — an idle library costs nothing, a busy one refreshes on its own.
  const { data: pending } = useLiveQuery(
    () => loadPendingGenerations(projectId), ["jobs"], [projectId], 400, 2500);
  const busy = (pending?.length ?? 0) > 0;
  const { data: collections, reload: reloadColls } = useLiveQuery(
    () => loadCollections(), ["collections"]);
  // Model names for the cards' "Video, H3 PDD" line. Cached module-side and
  // never allowed to fail the grid — a card falls back to its key.
  const { data: catalog } = useLiveQuery(() => loadCatalog().catch(() => []), [], []);
  const modelNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const row of catalog ?? []) {
      if (!row.display_name) continue;
      m.set(row.id, row.display_name);
      const key = modelKeyOf(row.id);
      if (key && !m.has(key)) m.set(key, row.display_name);
    }
    return m;
  }, [catalog]);
  const openColl = sel.mode === "collection"
    ? (collections ?? []).find((c) => c.id === sel.id) ?? null : null;
  const inHidden = !!openColl?.hidden;
  const inProject = scope === "project" && !!projectId;
  const selKey = sel.mode === "collection" ? `c:${sel.id}:${inHidden}`
    : sel.mode === "trash" ? "trash"
    : `${inProject ? `p:${projectId}` : "lib"}:${sel.kind ?? ""}:${search.trim()}`;
  // A project SHARED with you scopes the library to that project; your own
  // library stays your own. Without this the two merge, and "my library"
  // quietly becomes everyone's — the files are legitimately readable (they are
  // what was shared), they simply do not belong in a personal library.
  // An owner's view of their own project is untouched: they keep the
  // cross-project library they have always had.
  const libScope = role.isShared && projectId
    ? { projectId }
    : { ownedOnly: true };
  const scopeKey = role.isShared && projectId ? `p:${projectId}` : "mine";
  // Paging grows the LIMIT on the same query rather than offsetting: every
  // branch below is already deterministically ordered (created_at / added_at
  // / deleted_at, desc), so a bigger limit just replaces `assets` with a
  // longer prefix of the same order — no row-shift risk from concurrent
  // inserts, and it stays inside useLiveQuery's existing
  // replace-whole-dataset contract instead of needing append semantics.
  const [visibleCount, setVisibleCount] = useState(LIB_PAGE);
  useEffect(() => setVisibleCount(LIB_PAGE), [selKey, scopeKey]);
  const loadingMoreRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const libcolRef = useRef<HTMLDivElement | null>(null);
  // Scrolling the grid folds the composer's prompt box, so a long prompt stops
  // eating the list you are scrolling THROUGH; clicking the box opens it back
  // up. The state is here rather than in the dock because this is the half
  // that knows the list moved — see GenComposer's `collapsed`. React 17+ does
  // not bubble `onScroll`, so this fires for the column and nothing inside it.
  const [dockFolded, setDockFolded] = useState(false);
  useEffect(() => setDockFolded(false), [selKey, scopeKey]);
  const q = search.trim() || undefined;
  const { data: assets, reload } = useLiveQuery(
    () => sel.mode === "trash" ? loadAssets({ ...libScope, deleted: true, limit: visibleCount })
        : sel.mode === "collection" ? loadCollectionAssets(sel.id, { hidden: inHidden, limit: visibleCount })
        : inProject ? loadAssets({ projectId, kind: (sel.kind as Asset["kind"]) ?? undefined, search: q, limit: visibleCount })
        : loadAssets({ ...libScope, kind: (sel.kind as Asset["kind"]) ?? undefined, search: q, limit: visibleCount }),
    ["assets", "collection_assets"], [selKey, scopeKey, visibleCount], 400, busy ? 2500 : 0);
  // Fewer rows back than were asked for means the list is exhausted — cheaper
  // than a second count query per facet, and self-correcting: landing exactly
  // on a page boundary just costs one extra, empty-handed page.
  const hasMore = (assets?.length ?? 0) >= visibleCount;
  // BATCHES (COSTU-23): outputs of one local batch carry `meta.batch`, which
  // is durable — so a comparison is reachable from the grid after the batch
  // panel was dismissed or the app reloaded. `batchOnly` narrows the grid to
  // batch outputs; single outputs keep browsing exactly as before.
  const [batchOnly, setBatchOnly] = useState(false);
  const [compare, setCompare] = useState<{ id: string; projectId: string | null } | null>(null);
  useEffect(() => { setBatchOnly(false); }, [selKey, scopeKey]);
  const batchGroups = useMemo(() => groupByBatch((assets ?? []) as Asset[]), [assets]);
  const gridAssets = useMemo(
    () => (batchOnly ? (assets ?? []).filter((a) => outputContext(a as Asset).batchId) : assets ?? []),
    [assets, batchOnly]);
  // The grid holds one page of one filter, so the comparison reads the
  // batch's WHOLE membership, bounded to the batch's own project
  // (lib/db/batchAssets — plain eq/is/range, supported on both planes).
  const { data: compareRows, loading: compareLoading, error: compareError } = useLiveQuery(
    async () => (compare
      ? loadBatchMembers<Asset>(compare.id, compare.projectId, (t) => supabase.from(t))
      : { members: [] as Asset[], truncated: false }),
    ["assets"], [compare?.id, compare?.projectId]);
  const compareAssets = (compareRows?.members ?? []) as Asset[];
  useEffect(() => { loadingMoreRef.current = false; }, [assets]);
  // The sentinel below only exists in the DOM while there's more to fetch, so
  // this re-subscribes whenever `hasMore` flips or a page lands — deliberately
  // via a fresh `observe()` each time rather than one long-lived observer,
  // because a target that STAYS continuously visible across a re-render never
  // fires again on its own (no intersection-ratio change to report), which
  // would silently stop paging on a short list that never fills the scrollport.
  useEffect(() => {
    const root = libcolRef.current, sentinel = sentinelRef.current;
    if (!root || !sentinel || !hasMore) return;
    const io = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && !loadingMoreRef.current) {
        loadingMoreRef.current = true;
        setVisibleCount((n) => n + LIB_PAGE);
      }
    }, { root, rootMargin: "600px 0px" });
    io.observe(sentinel);
    return () => io.disconnect();
  }, [hasMore, assets]);   // eslint-disable-line react-hooks/exhaustive-deps
  // The tallies come from their own queries, never from the grid: derived
  // from the filtered list, picking "Video" zeroed every other filter.
  const { data: counts, reload: reloadCounts } = useLiveQuery(
    () => loadAssetCounts(libScope), ["assets"], [scopeKey]);
  const { data: projectCounts, reload: reloadProjectCounts } = useLiveQuery(
    () => (projectId ? loadAssetCounts({ projectId }) : Promise.resolve(null)),
    ["assets"], [projectId]);
  const { data: memberships, reload: reloadCollCounts } = useLiveQuery(
    () => loadCollectionCounts(), ["collection_assets", "assets"], []);
  // A hidden collection counts what it shows — hidden members, binned ones
  // included. A visible one counts neither. The rows are now (hidden, trashed)
  // buckets with a count rather than one row per membership, so the same rule
  // adds `r.n` where it used to add 1.
  const collCounts = useMemo(() => {
    const m = new Map<string, number>();
    const hiddenColl = new Set((collections ?? []).filter((c) => c.hidden).map((c) => c.id));
    for (const r of memberships ?? []) {
      const isHiddenColl = hiddenColl.has(r.collection_id);
      if (r.hidden !== isHiddenColl) continue;
      if (r.trashed && !isHiddenColl) continue;
      m.set(r.collection_id, (m.get(r.collection_id) ?? 0) + r.n);
    }
    return m;
  }, [memberships, collections]);
  const refresh = () => { reload(); reloadCounts(); reloadProjectCounts(); reloadCollCounts(); };
  // A job leaving the queue means its output has just landed — refetch once
  // more on the edge, so the last placeholder is replaced by the real card
  // without waiting for another poll tick.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) reload();
    wasBusy.current = busy;
  }, [busy]);   // eslint-disable-line react-hooks/exhaustive-deps
  const bytes = (assets ?? []).reduce((s, a) => s + (a.bytes ?? 0), 0);
  const collName = sel.mode === "collection" ? openColl?.name ?? "Collection" : null;
  const facetKind = sel.mode === "all" ? sel.kind : null;
  const kindCounts = inProject ? projectCounts : counts;

  /* ── filing, binning, purging ─────────────────────────────────────────── */
  // Cards already carry their id in `application/x-qamba-asset` (the payload the
  // timeline accepts), so filing one is a drop rather than a menu. dragover
  // can't read the payload — only its types — which is what the highlight and
  // the preventDefault key off.
  const carriesAsset = (e: React.DragEvent) =>
    Array.from(e.dataTransfer.types).includes("application/x-qamba-asset");
  const dropTarget = (key: string, onAsset: (assetId: string) => Promise<void>) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!carriesAsset(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setOver(key);
    },
    // dragleave bubbles, so crossing into the chip's own children would
    // otherwise unhighlight the target you are aiming at.
    onDragLeave: (e: React.DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setOver((o) => (o === key ? null : o));
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setOver(null);
      const id = e.dataTransfer.getData("application/x-qamba-asset");
      if (id) void onAsset(id).then(refresh);
    },
  });

  const fileInto = async (collectionId: string, assetId: string) => {
    await addToCollection(collectionId, [assetId]);
  };
  const sendToBin = async (assetId: string) => { await trashAssets([assetId]); };
  const unfile = async (assetId: string) => {
    if (sel.mode === "collection") await removeFromCollection(sel.id, [assetId]);
  };
  const restore = async (assetId: string) => { await restoreAssets([assetId]); };
  /** The only irreversible path: row first, then the B2 object (invariant #2). */
  const purge = async (ids: string[]) => {
    const keys = await deleteAssets(ids);
    if (keys.length) await deleteMedia(keys).catch((e) => console.warn("B2 purge:", e));
  };

  const addCollection = async () => {
    const name = (newColl ?? "").trim();
    setNewColl(null);
    if (!name) return;
    const c = await createCollection(name);
    reloadColls();
    setSel({ mode: "collection", id: c.id });
  };
  const commitRename = async () => {
    const r = renaming;
    setRenaming(null);
    if (r && r.name.trim()) { await renameCollection(r.id, r.name); reloadColls(); }
  };
  const toggleHidden = async (id: string, hidden: boolean) => {
    await setCollectionHidden(id, !hidden);
    reloadColls();
    refresh();
  };
  /** Drops the grouping, not the media — the membership rows cascade away. */
  const dropCollection = async (id: string) => {
    await deleteCollection(id);
    if (sel.mode === "collection" && sel.id === id) setSel({ mode: "all", kind: null });
    reloadColls();
    reloadCollCounts();
  };

  /** Load a card's whole recipe back into the composer. The read can fail
   *  honestly (the job row was deleted, an upload has no recipe), so it says
   *  which card and why rather than doing nothing. */
  const reuse = async (a: Asset) => {
    setReusing(a.id); setReuseErr(null);
    try {
      ws.reuseGeneration(await recipeFor(a));
      setGenOpen(true);
    } catch (e) {
      setReuseErr(`${assetTitle(a)}: ${String((e as Error).message).slice(0, 120)}`);
    } finally { setReusing(null); }
  };

  const onFiles = async (files: FileList | File[] | null) => {
    if (!files?.length) return;
    for (const file of Array.from(files)) {
      setUploading(0);
      try {
        const key = `library/${Date.now()}_${file.name.replace(/[^\w.-]+/g, "_")}`;
        await uploadMedia(file, key, (p: number) => setUploading(p));
        const k = file.type.startsWith("video") ? "video" : file.type.startsWith("audio") ? "audio" : "image";
        const asset = await registerAsset({
          b2_key: key, kind: k as Asset["kind"], project_id: projectId,
          content_type: file.type, bytes: file.size, tags: ["library"],
          ...(await probedUploadMeta(file)),   // don't wait on the pod for a length
        });
        // Uploading while a collection is open files into it — otherwise the
        // upload lands somewhere you aren't looking and has to be dragged back.
        if (sel.mode === "collection") await addToCollection(sel.id, [asset.id]);
        await enqueueJob({ kind: "asset_ingest", lane: "cpu", priority: 60, payload: { asset_id: asset.id } });
      } finally { setUploading(null); }
    }
    refresh();
  };

  /* ── pasting ──────────────────────────────────────────────────────────── */
  // A paste is a drop with no drag: the files take the same path, filed into
  // the open collection and queued for ingest. Two entry points because the
  // browser only offers two, and neither covers the other (lib/clipboardMedia).
  const takePaste = async (files: File[]) => {
    // Only the menu item can land here empty — a ⌘V with nothing usable on the
    // clipboard is left for whoever else wants it, and says nothing.
    if (!files.length) {
      setPasteNote("Nothing to paste. The clipboard holds no image, video or sound.");
      return;
    }
    setPasteNote(`Pasting ${files.length} file${files.length === 1 ? "" : "s"} from the clipboard…`);
    // An upload that dies leaves nothing on screen but a card that never
    // appears — the drop path has always failed that way (the promise is
    // floating), and there is no reason to reproduce it on a new one.
    try {
      await onFiles(files);
      setPasteNote(null);
    } catch (e) {
      setPasteNote(`Paste failed. ${(e as Error).message}`);
    }
  };
  const pasteFromButton = async () => {
    setPasting(true);
    try {
      await takePaste(await readClipboardMedia());
    } catch (e) {
      setPasteNote((e as Error).message);
    } finally { setPasting(false); }
  };
  // The window is the only thing that reliably sees a paste. So the listeners
  // are global and filter: a paste aimed at a text field belongs to that field
  // (the composer sits right below this grid), a modal over the library owns
  // its own, and the bin takes no uploads. A clipboard with no media is left
  // alone entirely — a stray paste must not start announcing itself.
  const latestPaste = useRef(takePaste);
  useEffect(() => { latestPaste.current = takePaste; });
  useEffect(() => {
    if (sel.mode === "trash") return;
    // `pasteClaimed` is the arbitration with the TIMELINE's own ⌘V, which
    // pastes a copied clip. Both listen on `window`, so without it one press
    // could upload a screenshot AND drop a clip on a lane. A stamp rather than
    // `defaultPrevented`, because that would depend on which listener was
    // registered first — true today, and silently false the day these two
    // effects are reordered. See lib/timelineSignals.ts.
    const blocked = (t: EventTarget | null) =>
      isEditableTarget(t) || !!useWorkspaceStore.getState().modal || pasteClaimed();
    /** when the browser last handed us a real paste event */
    let delivered = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onPaste = (e: ClipboardEvent) => {
      delivered = Date.now();
      if (blocked(e.target)) return;
      const files = clipboardMediaFiles(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      void latestPaste.current(files);
    };
    // ctrl+V on a Mac fires NO paste event — the OS chord there is ⌘V, so the
    // clipboard never reaches the handler above and the key press appears to
    // do nothing at all. When that happens the key press has to go and fetch
    // the clipboard itself. Everywhere else ctrl+V *is* paste and the event
    // already did the work, which is what `delivered` guards: the fallback
    // runs only when nothing arrived, so no platform pastes twice.
    const onKey = (e: KeyboardEvent) => {
      if (e.key?.toLowerCase() !== "v" || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (blocked(e.target)) return;
      const at = Date.now();
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (delivered >= at) return;                       // the browser delivered it
        if (pasteClaimed()) return;                        // the timeline took it
        // The key press is the user activation this read needs. A denial is
        // worth saying — silence here is the bug being fixed.
        void readClipboardMedia()
          .then((files) => { if (files.length) void latestPaste.current(files); })
          .catch((err) => setPasteNote((err as Error).message));
      }, 180);
    };

    window.addEventListener("paste", onPaste);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("keydown", onKey);
    };
  }, [sel.mode]);
  // Notes answer "did that do anything?" and then get out of the way.
  useEffect(() => {
    if (!pasteNote) return;
    const t = setTimeout(() => setPasteNote(null), 6000);
    return () => clearTimeout(t);
  }, [pasteNote]);

  const carriesFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");
  const metaLine = (a: Asset) => {
    const m = (a.meta ?? {}) as Record<string, unknown>;
    const model = [m.model_id, m.model, m.model_key].find((x) => typeof x === "string" && x) as string | undefined;
    const by = a.origin === "uploaded" ? "uploaded"
      : model ? modelNames.get(model) ?? model
      : a.origin === "derived" ? "made from another" : null;
    return [KIND_WORD[a.kind] ?? a.kind, by].filter(Boolean).join(", ");
  };
  const visibleKinds = KINDS.filter((k) => k.always || (kindCounts?.kinds.get(k.kind ?? "") ?? 0) > 0);
  const summary = sel.mode === "trash"
    ? `${counts?.trashed ?? 0} in the bin`
    : `${(assets?.length ?? 0)}${hasMore ? "+" : ""} shown, ${(bytes / 1e9).toFixed(2)} GB`;

  return (
    <div className="qb-lib">
      <PaneActions>
        <button className="ws-ghost qb-btn" onClick={() => fileRef.current?.click()}
                disabled={sel.mode === "trash" || uploading != null}
                title={sel.mode === "collection"
                  ? `Upload files and file them into ${collName}. You can also drop files on the grid or paste with ${chord}.`
                  : `Upload images, video or sound. You can also drop files on the grid or paste with ${chord}.`}>
          {uploading != null ? <Loader2 size={14} className="ns-spin" /> : <Upload size={14} aria-hidden="true" />}
          {uploading != null ? `${Math.round(uploading * 100)}%` : "Upload"}
        </button>
        {sel.mode !== "trash" && (
          <button className={"ws-primary qb-btn" + (genOpen ? " on" : "")} aria-pressed={genOpen}
                  onClick={() => setGenOpen(!genOpen)}
                  title={genOpen ? "Close the generate composer" : "Make an image, a clip or a track"}>
            <Sparkles size={14} aria-hidden="true" /> Generate
          </button>
        )}
        <Dropdown width={280} align="right"
          trigger={({ open, toggle }) => (
            <button className={"qb-icobtn" + (open ? " on" : "")} onClick={toggle}
                    aria-label="Library actions" title="Library actions">
              <MoreHorizontal size={16} />
            </button>
          )}>
          {(close) => (
            <>
              {projectId && (
                <>
                  <div className="ws-menu-label">Show</div>
                  <button className="ws-menu-row" onClick={() => { close(); setScope("project"); if (sel.mode !== "all") setSel({ mode: "all", kind: null }); }}>
                    <span style={{ flex: 1 }}>This project</span>
                    <span className="num" style={{ color: "var(--ink3)" }}>{projectCounts?.total ?? 0}</span>
                    {scope === "project" && sel.mode === "all" && <Check size={13} aria-hidden="true" />}
                  </button>
                  <button className="ws-menu-row" onClick={() => { close(); setScope("library"); if (sel.mode !== "all") setSel({ mode: "all", kind: null }); }}>
                    <span style={{ flex: 1 }}>{role.isShared ? "Everything shared in this project" : "All your media"}</span>
                    <span className="num" style={{ color: "var(--ink3)" }}>{counts?.total ?? 0}</span>
                    {scope === "library" && sel.mode === "all" && <Check size={13} aria-hidden="true" />}
                  </button>
                  <div className="ws-menu-sep" />
                </>
              )}
              <button className="ws-menu-row" disabled={pasting || sel.mode === "trash"}
                      onClick={() => { close(); void pasteFromButton(); }}
                      title={`Paste an image, video or sound from the clipboard, or just press ${chord} over the library`}>
                {pasting ? <Loader2 size={14} className="ns-spin" /> : <ClipboardPaste size={14} aria-hidden="true" />}
                <span style={{ flex: 1 }}>Paste from the clipboard</span>
                <span className="num" style={{ color: "var(--ink3)" }}>{chord}</span>
              </button>
              <button className="ws-menu-row" onClick={() => { close(); setNewColl(""); }}>
                <Plus size={14} aria-hidden="true" /> New collection
              </button>
              {(batchGroups.length > 0 || batchOnly) && sel.mode !== "trash" && (
                <button className="ws-menu-row" onClick={() => { close(); setBatchOnly((v) => !v); }}
                        title="Show only outputs made in a batch; each has a Compare button">
                  <Columns2 size={14} aria-hidden="true" />
                  <span style={{ flex: 1 }}>{batchOnly ? "Show all media" : `Only batches (${batchGroups.length})`}</span>
                  {batchOnly && <Check size={13} aria-hidden="true" />}
                </button>
              )}
              <div className="ws-menu-sep" />
              <button className="ws-menu-row" onClick={() => { close(); setSel({ mode: "trash" }); }}>
                <Trash2 size={14} aria-hidden="true" />
                <span style={{ flex: 1 }}>Recycle bin</span>
                <span className="num" style={{ color: "var(--ink3)" }}>{counts?.trashed ?? 0}</span>
              </button>
            </>
          )}
        </Dropdown>
      </PaneActions>
      <input ref={fileRef} type="file" hidden multiple accept="image/*,video/*,audio/*"
             onChange={(e) => { void onFiles(e.target.files); e.target.value = ""; }} />

      <div className={"qb-libcol" + (fileOver ? " fileover" : "")} ref={libcolRef}
           /* `scrollTop > 0` so that the browser CLAMPING a scrolled column
              back to the top — which it does whenever a filter change makes
              the list shorter — is not read as the user scrolling. */
           onScroll={(e) => { if (e.currentTarget.scrollTop > 0) setDockFolded(true); }}
           onDragOver={(e) => {
             if (sel.mode === "trash" || !carriesFiles(e)) return;
             e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setFileOver(true);
           }}
           onDragLeave={(e) => {
             if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
             setFileOver(false);
           }}
           onDrop={(e) => {
             if (!carriesFiles(e)) return;
             e.preventDefault(); setFileOver(false);
             if (sel.mode !== "trash") void onFiles(e.dataTransfer.files);
           }}>
        {/* Phone: the search the phone board leads with. */}
        <label className="qb-libsearch">
          <Search size={16} aria-hidden="true" />
          <input type="search" value={search} placeholder="Search the library"
                 onChange={(e) => { setSearch(e.target.value); if (sel.mode !== "all") setSel({ mode: "all", kind: null }); }} />
        </label>

        <div className="qb-filters" role="group" aria-label="Filter the library">
          {sel.mode === "trash" ? (
            <>
              <button className="qb-pill" onClick={() => setSel({ mode: "all", kind: null })}>
                <X size={14} aria-hidden="true" /> Leave the bin
              </button>
              <span className="qb-bintitle">Recycle bin</span>
            </>
          ) : visibleKinds.map((k) => {
            const on = sel.mode === "all" && sel.kind === k.kind;
            const n = k.kind ? kindCounts?.kinds.get(k.kind) ?? 0 : kindCounts?.total ?? 0;
            return (
              <button key={k.label} className={"qb-pill" + (on ? " on" : "")} aria-pressed={on}
                      title={`${n} ${inProject ? "in this project" : "in your library"}`}
                      onClick={() => setSel({ mode: "all", kind: k.kind })}>
                {k.label}
              </button>
            );
          })}
          {sel.mode !== "trash" && <span className="qb-pillsep" aria-hidden="true" />}
          {sel.mode !== "trash" && (collections ?? []).map((c) => {
            const on = sel.mode === "collection" && sel.id === c.id;
            if (renaming?.id === c.id) {
              return (
                <input key={c.id} className="qb-pillinput" autoFocus value={renaming.name}
                       aria-label="Collection name"
                       onChange={(e) => setRenaming({ id: c.id, name: e.target.value })}
                       onBlur={() => void commitRename()}
                       onKeyDown={(e) => {
                         if (e.key === "Enter") void commitRename();
                         if (e.key === "Escape") setRenaming(null);
                       }} />
              );
            }
            return (
              <span key={c.id} className={"qb-pillwrap" + (over === `c:${c.id}` ? " over" : "") + (on ? " on" : "")}
                    {...dropTarget(`c:${c.id}`, (id) => fileInto(c.id, id))}>
                <button className={"qb-pill" + (on ? " on" : "") + (c.hidden ? " hidden" : "")}
                        aria-pressed={on}
                        onClick={() => setSel({ mode: "collection", id: c.id })}
                        onDoubleClick={() => setRenaming({ id: c.id, name: c.name })}
                        title={c.hidden
                          ? `${c.name} is hidden: its media is out of the library, the pickers and the director's search. ${collCounts.get(c.id) ?? 0} files.`
                          : `${collCounts.get(c.id) ?? 0} files. Drag cards onto it to file them; double-click to rename.`}>
                  {c.hidden ? <EyeOff size={13} aria-hidden="true" /> : null}
                  {c.name}
                </button>
                {on && (
                  <Dropdown width={250}
                    trigger={({ open, toggle }) => (
                      <button className={"qb-pillmore" + (open ? " on" : "")} onClick={toggle}
                              aria-label={`${c.name}: more`} title="Collection actions">
                        <MoreHorizontal size={14} />
                      </button>
                    )}>
                    {(close) => (
                      <>
                        <button className="ws-menu-row" onClick={() => { close(); setRenaming({ id: c.id, name: c.name }); }}>
                          <Pencil size={14} aria-hidden="true" /> Rename
                        </button>
                        <button className="ws-menu-row" onClick={() => { close(); void toggleHidden(c.id, c.hidden); }}
                                title={c.hidden
                                  ? "Un-hide: these come back into the library, the pickers and the director's search"
                                  : "Hide this collection: everything in it leaves the library, the pickers and the director's search, and is visible only here"}>
                          {c.hidden ? <Eye size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}
                          {c.hidden ? "Un-hide" : "Hide its media everywhere else"}
                        </button>
                        <div className="ws-menu-sep" />
                        <button className="ws-menu-row danger" onClick={() => { close(); setAskDropColl(c.id); }}>
                          <Trash2 size={14} aria-hidden="true" /> Delete the collection…
                        </button>
                      </>
                    )}
                  </Dropdown>
                )}
              </span>
            );
          })}
          {sel.mode !== "trash" && (newColl !== null ? (
            <input className="qb-pillinput" autoFocus value={newColl} placeholder="Collection name"
                   aria-label="New collection name"
                   onChange={(e) => setNewColl(e.target.value)}
                   onBlur={() => void addCollection()}
                   onKeyDown={(e) => {
                     if (e.key === "Enter") void addCollection();
                     if (e.key === "Escape") setNewColl(null);
                   }} />
          ) : (
            <button className="qb-pill add" onClick={() => setNewColl("")}
                    title="A collection groups media. Make one, then drag cards onto it.">
              <Plus size={14} aria-hidden="true" />
              {(collections ?? []).length ? "" : "New collection"}
            </button>
          ))}
          {sel.mode !== "trash" && (
            <span className={"qb-pillwrap" + (over === "trash" ? " over" : "")} {...dropTarget("trash", sendToBin)}>
              <button className="qb-pill bin" onClick={() => setSel({ mode: "trash" })}
                      title="Drag media here to bin it. Nothing is deleted until you empty the bin">
                <Trash2 size={14} aria-hidden="true" />
                <span className="num">{counts?.trashed ?? 0}</span>
              </button>
            </span>
          )}
          <span className="qb-flex" />
          <span className="num qb-libsum">{summary}</span>
          {sel.mode === "trash" && (assets?.length ?? 0) > 0 && (
            <button className="ws-ghost danger qb-btn" onClick={() => setAskEmpty(true)}>
              <Trash2 size={14} aria-hidden="true" /> Empty the bin
            </button>
          )}
        </div>

        {inHidden && (
          <p className="qb-libnote">
            <EyeOff size={14} aria-hidden="true" />
            This collection is hidden. What you file here leaves the library, the pickers and the director's search until you un-hide it.
          </p>
        )}
        {pasteNote && <p className="qb-libnote">{pasteNote}</p>}
        {reuseErr && <p className="qb-libnote warn">Couldn't reuse {reuseErr}</p>}
        {fileOver && (
          <div className="qb-fileover" aria-hidden="true">
            <Upload size={18} />
            {sel.mode === "collection" ? `Drop to upload into ${collName}` : "Drop to upload"}
          </div>
        )}
        <div className="qb-libgrid">
          {/* In-flight generations, ahead of everything that has landed — the
              grid is ordered newest-first and these are the newest. A
              collection or the bin holds only what already exists, so the
              placeholders belong to the "all" filters alone. */}
          {(sel.mode !== "all" ? [] : (pending ?? [])).filter((p) => facetKind == null
              || (facetKind === "image" && p.kind === "image_gen")
              || ((facetKind === "video" || facetKind === "render") && p.kind !== "image_gen"))
            .map((p) => (
            <figure key={p.id} className="qb-card pending" title={p.payload?.prompt ?? p.kind}>
              <span className="qb-thumb">
                {/* The live sampler frame, behind the progress readout: this
                    card is a picture-shaped hole where a picture is going to
                    be. `?p=` busts the browser cache — the worker overwrites
                    one key for the life of the job, so the URL never changes
                    on its own. */}
                {p.preview_key && p.status === "running" && (
                  <PreviewFrame className="qb-pendprev"
                       url={`${mediaUrl(p.preview_key)}?p=${Math.round((p.progress ?? 0) * 100)}`} />
                )}
                <span className={"qb-pendbox" + (p.preview_key && p.status === "running" ? " over" : "")}>
                  <Loader2 size={16} className="ns-spin" aria-hidden="true" />
                  <span className="num">
                    {p.status === "queued" ? "Queued"
                      : p.progress ? `${Math.round(p.progress * 100)}%` : "Rendering"}
                  </span>
                </span>
                {p.progress != null && p.status === "running" && (
                  <span className="qb-cardprog" role="progressbar" aria-valuemin={0} aria-valuemax={100}
                        aria-valuenow={Math.round(p.progress * 100)}>
                    <i style={{ transform: `scaleX(${Math.max(0.02, p.progress)})` }} />
                  </span>
                )}
              </span>
              <figcaption className="qb-cardcap">
                <span className="qb-cardtitle">{p.payload?.prompt?.slice(0, 70) || "Generating…"}</span>
                <span className="qb-cardmeta">
                  {p.kind === "image_gen" ? "Image" : "Video"}
                  {p.progress_note ? `, ${p.progress_note}` : p.model_id ? `, ${modelNames.get(p.model_id) ?? p.model_id}` : ""}
                </span>
              </figcaption>
            </figure>
          ))}
          {gridAssets.map((a) => {
            const bc = outputContext(a as Asset);
            const g = bc.batchId ? batchGroups.find((x) => x.batchId === bc.batchId) : null;
            const isVid = a.kind === "video" || a.kind === "render";
            return (
              <figure key={a.id} className={"qb-card" + (a.deleted_at ? " binned" : "")}>
                <span className="qb-thumb" role="button" tabIndex={0} draggable
                      aria-label={`Open ${assetTitle(a)}`}
                      onClick={() => ws.openModal({ kind: "asset", assetId: a.id })}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); ws.openModal({ kind: "asset", assetId: a.id }); }
                      }}
                      onDragStart={(e) => {
                        e.dataTransfer.setData("application/x-qamba-asset", a.id);
                        e.dataTransfer.effectAllowed = "copy";
                      }}>
                  {isVid
                    ? <VideoPreviewThumb src={assetUrl(a) ?? undefined} overlay={false} />
                    : a.kind === "audio"
                      ? <AudioPreviewThumb className="qb-sound" src={assetUrl(a) ?? undefined}
                                           style={{ background: "var(--raise)", borderRadius: 0 }}
                                           peaks={Array.isArray((a.meta as Record<string, unknown> | null)?.peaks)
                                             ? ((a.meta as Record<string, unknown>).peaks as number[]) : null} />
                      : <img src={assetUrl(a) ?? undefined} alt="" loading="lazy" draggable={false} />}
                  {(isVid || a.kind === "audio") && a.duration_ms ? (
                    <span className="qb-dur num">
                      {isVid ? <Play size={10} fill="currentColor" aria-hidden="true" /> : <Volume2 size={11} aria-hidden="true" />}
                      {fmtClock(a.duration_ms)}
                    </span>
                  ) : null}
                  {/* A hidden collection shows its binned members (they can't
                      appear in the bin itself), so they say so. */}
                  {a.deleted_at && sel.mode !== "trash" && <span className="qb-cardtag">In the bin</span>}
                  {bc.batchId && !a.deleted_at && (
                    <span className="qb-cardtag batch num">{(bc.index ?? 0) + 1} of {bc.count ?? g?.count ?? "?"}</span>
                  )}
                  <span className="qb-cardtools" onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}>
                    {bc.batchId && !a.deleted_at && (
                      <button onClick={() => setCompare({ id: bc.batchId!, projectId: (a as Asset).project_id ?? projectId ?? null })}
                              aria-label={`Compare batch outputs (output ${(bc.index ?? 0) + 1} of ${bc.count ?? g?.count ?? "?"})`}
                              title="Compare this batch's outputs side by side">
                        <Columns2 size={15} />
                      </button>
                    )}
                    {/* Only a generation has a recipe: an upload has no job
                        behind it, and a derived asset (a grabbed frame, a
                        transcode) has one that isn't a generation. */}
                    {a.origin === "generated" && a.source_job_id && !a.deleted_at && (
                      <button disabled={reusing === a.id}
                              title="Reuse this recipe: prompt, model, input type, references, LoRAs, size and seed, loaded into the composer"
                              aria-label="Reuse this recipe"
                              onClick={() => void reuse(a)}>
                        {reusing === a.id ? <Loader2 size={15} className="ns-spin" /> : <CopyPlus size={15} />}
                      </button>
                    )}
                    {/* Keyed off the card's own state, not the view: a hidden
                        collection shows binned members, and those need the
                        bin's verbs wherever they show. */}
                    {a.deleted_at ? (
                      <>
                        <button title="Restore to the library" aria-label="Restore"
                                onClick={() => void restore(a.id).then(refresh)}>
                          <RotateCcw size={15} />
                        </button>
                        <button className={"danger" + (armedPurge === a.id ? " armed" : "")}
                                title={armedPurge === a.id ? "Click again to delete forever" : "Delete forever: the row, then the stored file"}
                                aria-label="Delete forever"
                                onBlur={() => setArmedPurge((x) => (x === a.id ? null : x))}
                                onClick={() => {
                                  if (armedPurge !== a.id) { setArmedPurge(a.id); return; }
                                  setArmedPurge(null);
                                  void purge([a.id]).then(refresh);
                                }}>
                          {armedPurge === a.id ? <Check size={15} /> : <Trash2 size={15} />}
                        </button>
                      </>
                    ) : (
                      <>
                        {sel.mode === "collection" && (
                          <button title="Remove from this collection. The media stays in the library"
                                  aria-label="Remove from this collection"
                                  onClick={() => void unfile(a.id).then(refresh)}>
                            <X size={15} />
                          </button>
                        )}
                        <button className="danger" title="Move to the recycle bin" aria-label="Move to the recycle bin"
                                onClick={() => void sendToBin(a.id).then(refresh)}>
                          <Trash2 size={15} />
                        </button>
                      </>
                    )}
                  </span>
                </span>
                <figcaption className="qb-cardcap">
                  <span className="qb-cardtitle" title={a.b2_key.split("/").pop()}>{assetTitle(a)}</span>
                  <span className="qb-cardmeta">{metaLine(a)}</span>
                </figcaption>
              </figure>
            );
          })}
        </div>
        {hasMore && (
          <div ref={sentinelRef} className="qb-more">
            <Loader2 size={14} className="ns-spin" aria-hidden="true" />Loading more…
          </div>
        )}
        {assets === null && (
          // First page still in flight — "No media here yet." over a loading
          // library reads as everything being gone.
          <div className="qb-libempty"><Loader2 size={15} className="ns-spin" /> Loading the library…</div>
        )}
        {assets !== null && !assets.length && !(busy && sel.mode === "all") && (
          <div className="qb-libempty">
            {sel.mode === "trash" ? "The bin is empty."
              : sel.mode === "collection"
                ? `Nothing filed in ${collName} yet. Pick Everything, then drag cards onto this collection.`
                  + (inHidden ? " Anything you file here leaves the library until you un-hide it." : "")
                : q ? `Nothing matches “${q}”.`
                : inProject
                  ? "No media in this project yet. Drop files here, upload, or generate something."
                  : "No media here yet."}
          </div>
        )}
      </div>

      {sel.mode !== "trash" && genOpen && (
        <GenComposer projectId={projectId} collapsed={dockFolded}
                     onExpand={() => setDockFolded(false)} />
      )}

      {compare && (
        <>
        {compareRows?.truncated && createPortal(
          // Above the comparison, which portals to <body>: said here rather
          // than inside the comparison. Only a project with 5000+ live files
          // can reach it.
          <div className="ws-batchtrunc" role="status">
            This comparison may be missing outputs: the project has at least {BATCH_SCAN_MAX} media
            files and only the newest {BATCH_SCAN_MAX} were checked for this batch.
          </div>, document.body)}
        <BatchCompare batchId={compare.id} assets={compareAssets}
                      loading={compareLoading} loadError={compareError}
                      urlFor={(x) => assetUrl(x as Asset) ?? null}
                      onClose={() => setCompare(null)} />
        </>
      )}

      {askEmpty && createPortal(
        <ModalShell z={150} width={460} tone="danger" icon={<Trash2 size={15} />}
                    title="Empty the bin" onClose={() => setAskEmpty(false)}
                    footer={(
                      <>
                        <span style={{ flex: 1 }} />
                        <button className="ws-ghost" autoFocus onClick={() => setAskEmpty(false)}>Keep them</button>
                        <button className="ws-primary danger" onClick={() => {
                          setAskEmpty(false);
                          void purge((assets ?? []).map((a) => a.id)).then(refresh);
                        }}>Delete forever</button>
                      </>
                    )}>
          <div className="qb-askbody">
            <p>Delete the {assets?.length ?? 0} file{(assets?.length ?? 0) === 1 ? "" : "s"} shown in the bin for good.</p>
            <ul>
              <li>The rows and the stored files both go. This can't be undone.</li>
              <li>Anything still in the library is not touched.</li>
            </ul>
          </div>
        </ModalShell>,
        document.body)}
      {askDropColl && createPortal(
        <ModalShell z={150} width={460} tone="danger" icon={<FolderOpen size={15} />}
                    title={`Delete ${(collections ?? []).find((c) => c.id === askDropColl)?.name ?? "the collection"}`}
                    onClose={() => setAskDropColl(null)}
                    footer={(
                      <>
                        <span style={{ flex: 1 }} />
                        <button className="ws-ghost" autoFocus onClick={() => setAskDropColl(null)}>Cancel</button>
                        <button className="ws-primary danger" onClick={() => {
                          const id = askDropColl; setAskDropColl(null);
                          if (id) void dropCollection(id);
                        }}>Delete the collection</button>
                      </>
                    )}>
          <div className="qb-askbody">
            <p>The collection and its sorting go. The media in it stays in the library.</p>
          </div>
        </ModalShell>,
        document.body)}
    </div>
  );
}

export default LibraryView;
