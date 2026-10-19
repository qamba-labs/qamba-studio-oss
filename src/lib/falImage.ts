// A fal IMAGE model whose modes are separate endpoints — the browser twin of
// `worker/providers/seedream.py`'s `build_request`.
//
// Seedream 5 is published as `…/text-to-image` and `…/edit`, and they are not
// interchangeable: `edit` REQUIRES `image_urls` and `text-to-image` does not
// declare it at all, so a reference set sent there is dropped by fal and the
// picture ignores every reference. The ids this studio shipped with
// (`fal-ai/bytedance/seedream/v5/pro`) were never published —
// `scripts/validate_catalog_live.py` found them answering with an id-only
// registry stub — which is why this dialect exists rather than one endpoint.
//
// Pinned against the Python by `scripts/gen_hosted_video_golden.py`, whose
// fixture carries the spec, the request and the body the REAL builder made.

/** `local_files.fal_image` on the catalog row, as the browser spells it. */
export interface FalImageSpec {
  /** "t2i" and "edit" — an absent mode is one this model cannot serve */
  endpoints: Record<string, string>;
  /** the field that takes `{width, height}` */
  size?: string | null;
  /** the reference list (edit only) */
  images?: string | null;
  /** the list's own ceiling, when the endpoint declares one */
  maxRefs?: number | null;
  /** values sent on every request, after everything else */
  pin?: Record<string, unknown> | null;
}

export interface FalImageRequest {
  prompt: string;
  mode?: string | null;
  width?: number | null;
  height?: number | null;
  refs?: (string | null | undefined)[];
}

export class FalImageError extends Error {}

/** The endpoint, the mode it serves, and the body. Pure.
 *
 *  ANY reference set goes to `edit` — a t2i request carrying references is a
 *  composition, and sending them to the t2i endpoint drops them. An edit with
 *  nothing to edit is refused HERE rather than at fal, where it is a 422 after
 *  the queue wait. */
export function falImageRequest(
  spec: FalImageSpec, req: FalImageRequest,
): { endpoint: string; mode: "t2i" | "edit"; body: Record<string, unknown> } {
  const refs = (req.refs ?? []).filter((u): u is string => !!u);
  const mode = refs.length || req.mode === "edit" || req.mode === "r2i" ? "edit" : "t2i";
  const endpoint = spec.endpoints?.[mode];
  if (!endpoint) throw new FalImageError(`this Seedream row declares no '${mode}' endpoint`);
  if (mode === "edit" && !refs.length) {
    throw new FalImageError("an edit needs at least one reference image — fal's "
      + "Seedream edit endpoint requires `image_urls`");
  }
  const body: Record<string, unknown> = { prompt: req.prompt ?? "" };
  if (spec.size && req.width && req.height) {
    body[spec.size] = { width: Math.trunc(req.width), height: Math.trunc(req.height) };
  }
  if (mode === "edit" && spec.images) {
    body[spec.images] = spec.maxRefs ? refs.slice(0, spec.maxRefs) : refs;
  }
  return { endpoint, mode, body: { ...body, ...(spec.pin ?? {}) } };
}
