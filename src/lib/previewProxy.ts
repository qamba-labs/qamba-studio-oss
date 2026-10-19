// THE EDITOR PLAYS A PROXY; THE RENDER READS THE ORIGINAL.
//
// A 4K, ProRes or 100 Mbps upload is a perfectly good source and a terrible
// thing to scrub: a browser either cannot decode it at all (ProRes, 10-bit or
// 4:2:2 H.264, HEVC off Apple hardware) or decodes it slowly enough that every
// seek on the timeline stalls. Ingest writes a light H.264 copy beside it
// (worker/media.py `make_proxy`) and records `meta.proxy_key`; the editor's
// PLAYING surfaces prefer it, and nothing that renders ever reads it — the
// delivered cut is made from the original (worker/tests/test_proxy_ffmpeg.py
// pins that).
//
// What makes the swap safe is that the proxy is the SAME media: the same
// frames at the same timestamps (no fps filter), the same length and the same
// aspect ratio. A trim point, a frame index or a seek made against it names
// the same instant in the original, and layer geometry — computed from the
// asset's own width and height, never the element's — is unchanged.

type ProxyHolder = { b2_key: string; meta?: unknown };

/** The proxy's object key, when ingest wrote one. */
export function proxyKeyOf(a: ProxyHolder | null | undefined): string | null {
  const k = (a?.meta as { proxy_key?: unknown } | null | undefined)?.proxy_key;
  return typeof k === "string" && k.trim() ? k : null;
}

/** What a PREVIEW surface loads: the proxy when there is one, else the
 *  original. Never for anything whose output is kept — an extracted anchor, an
 *  export, a render. */
export function previewKey(a: ProxyHolder): string {
  return proxyKeyOf(a) ?? a.b2_key;
}

/**
 * Which URL a mounted element keeps. A proxy usually lands a minute after the
 * upload, i.e. often while its clip is already on screen — and changing a
 * media element's `src` reloads it: a stall and a lost frame in the middle of
 * playback. So while the transport PLAYS, an element keeps the URL it mounted
 * with; the swap happens on the next pause (or the next mount). Two things
 * override the pin: the clip pointing at different media (a take swap has to
 * land now), and an element that FAILED on its URL — keeping a URL that does
 * not load is keeping a black stage.
 */
export function keepSrc(
  pin: { assetId: string; url: string | undefined } | undefined,
  assetId: string,
  want: string | undefined,
  playing: boolean,
  failed: boolean,
): string | undefined {
  if (pin && pin.assetId === assetId && playing && !failed) return pin.url;
  return want;
}
