// What a small asset thumbnail should DRAW, and what its row should be called.
//
// The Project assets list in the side panel drew every non-audio, non-video
// row as an <img>, so a timeline RENDER — an mp4 filed under kind `render` —
// came out as the browser's broken-image glyph, and every generated video as
// an empty box: a bare `<video preload="metadata">` in a list of fourteen is
// the case `ProjectCoverArt` measured Chrome declining to decode a frame for.
// Pure, so the decision is testable without a DOM (assetKind.ts's reason).
import type { Asset } from "./db/types";
import { isPictureAsset } from "../../director/asset_kind.js";

/**
 * - `audio`   — no picture; the row's play button is the preview.
 * - `picture` — the asset is itself an image: draw it.
 * - `still`   — a moving image whose own extracted frame is on hand: draw THAT,
 *               which costs no video decode at all (the worker registers one
 *               for every block take as `meta.last_frame_asset_id`).
 * - `video`   — a moving image with no frame on hand: ask the file for an
 *               early frame (a media fragment, i.e. a seek — the thing a
 *               never-seeked element is missing).
 * - `file`    — anything else (a document, an archive): an icon, never a
 *               broken image.
 */
export type ThumbKind = "audio" | "picture" | "still" | "video" | "file";

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv)$/i;

export function isMovingImage(a: Pick<Asset, "kind" | "content_type" | "b2_key"> | null | undefined): boolean {
  if (!a) return false;
  if (a.kind === "video" || a.kind === "render") return true;
  if (a.kind === "audio" || a.kind === "image" || a.kind === "frame") return false;
  if (String(a.content_type ?? "").startsWith("video/")) return true;
  return VIDEO_EXT.test(String(a.b2_key ?? ""));
}

export function thumbKind(
  a: Asset,
  still?: Pick<Asset, "kind" | "content_type" | "b2_key"> | null,
): ThumbKind {
  if (a.kind === "audio" || String(a.content_type ?? "").startsWith("audio/")) return "audio";
  if (isPictureAsset(a)) return "picture";
  if (isMovingImage(a)) return still && isPictureAsset(still) ? "still" : "video";
  return "file";
}

/** The id of a moving image's own extracted frame, when it records one. */
export function stillIdOf(a: Pick<Asset, "meta">): string | null {
  const id = (a.meta as { last_frame_asset_id?: unknown } | null | undefined)?.last_frame_asset_id;
  return typeof id === "string" && id ? id : null;
}

/** "video · 3.8s", "image · 1280×704", or just "image" when nothing more is
 *  known — the row used to print "image ·" with a separator and no detail. */
export function mediaLabel(a: Pick<Asset, "kind" | "duration_ms" | "width" | "height" | "meta">): string {
  const original = (a.meta as { original_name?: unknown } | null | undefined)?.original_name;
  if (typeof original === "string" && original.trim()) return original;
  const detail = a.duration_ms
    ? `${(a.duration_ms / 1000).toFixed(1)}s`
    : a.width && a.height ? `${a.width}×${a.height}` : "";
  return detail ? `${a.kind} · ${detail}` : a.kind;
}

/** A media-fragment URL asking for an early frame. Idempotent, and leaves a
 *  URL that already carries a fragment alone. */
export function earlyFrameUrl(url: string | null | undefined, t = 0.1): string | undefined {
  if (!url) return undefined;
  return url.includes("#") ? url : `${url}#t=${t}`;
}
