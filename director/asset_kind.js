// Is an `assets` row a PICTURE? — the plain-JS half of `src/lib/assetKind.ts`,
// which re-exports this so the player and the director's tools cannot disagree.
//
// It lives here, beside `block_kind.js`, for that file's reason: the
// director's toolset (`director/tools.js`) and the MCP server are loaded by the
// serverless functions and by `node --test`, neither of which can import a
// `.ts` module. The toolset needs the rule because every reference it pins
// onto a block is staged by the worker as an IMAGE — `blocks.py` reads no asset
// kind for a `look` or a `start_frame` — so an audio or video id handed over as
// a "picture" queues a render that dies inside ComfyUI's image loader, after
// the job has been claimed.
//
// The Python twin is `_is_picture` in worker/director_tools.py; the same cases
// are pinned in both languages (asset_kind.test.mjs, test_director_editing.py).

/**
 * Kind decides — it is what the library and every picker go on. The two
 * fallbacks are frameExtractor's own, for a row registered under another kind
 * (`kind` is a text column with six legal values and registrations come from
 * several places) whose content is nonetheless a picture.
 */
export function isPictureAsset(a) {
  if (!a) return false;
  if (a.kind === "image" || a.kind === "frame") return true;
  // Only ever a fallback: a row whose kind SAYS video or audio is trusted, or
  // a poster-framed mp4 would be staged as a still.
  if (a.kind === "video" || a.kind === "audio") return false;
  if (String(a.content_type ?? "").startsWith("image/")) return true;
  return /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(String(a.b2_key ?? ""));
}
