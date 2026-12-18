// Where this machine keeps asset bytes.
//
// A preference of the machine, like the theme: not a property of one project.
// `local` is the project folder. `s3` is a bucket reached with a profile from
// ~/.aws/credentials. The key on an asset row does not change either way —
// `b2_key` stays `images/<id>.png` — because that string is what the pipeline
// opens. The bucket object is `<project id>/<b2_key>`, and `s3_uri` on the
// row is the record of that, for anyone reading the project rather than a
// URL the player loads. Playback goes through the app, which reads the bucket.

export type AssetStorageMode = "local" | "s3";

export interface StorageView {
  mode: AssetStorageMode;
  profile: string;
  bucket: string;
  region: string;
  localFiles: number;
  localBytes: number;
}

export interface AwsProfileOption {
  name: string;
  region: string;
}

export interface StoragePreview {
  region: string;
  account: string | null;
  bucket: string;
  exists: boolean;
}

export interface SyncProgress {
  direction: "up" | "down" | string;
  phase: "running" | "done" | "error" | string;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  current: string;
  error: string | null;
}

/** `s3://bucket/<project>/<key>`. The key is the row's own `b2_key`. */
export function s3Uri(bucket: string, projectId: string, key: string): string {
  return `s3://${bucket}/${projectId}/${key}`;
}

/**
 * The row's `meta`, with the bucket recorded or cleared.
 *
 * A copy. The caller's object is not mutated, because the store compares the
 * patch with the row and a shared object would already be the row.
 */
export function stampAssetMeta(
  meta: Record<string, unknown> | null | undefined,
  bucket: string | null,
  projectId: string,
  key: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(meta ?? {}) };
  if (bucket) {
    next.storage = "s3";
    next.s3_bucket = bucket;
    next.s3_uri = s3Uri(bucket, projectId, key);
  } else {
    delete next.storage;
    delete next.s3_bucket;
    delete next.s3_uri;
  }
  return next;
}

// The last view this page heard about. Generation stamps new rows from it,
// so a save in Preferences is visible without reloading the project.
let mode: AssetStorageMode = "local";
let bucket = "";

export function rememberStorage(view: { mode: AssetStorageMode; bucket: string }): void {
  mode = view.mode;
  bucket = view.bucket;
}

/** The bucket new assets should be stamped with, or null while storage is local. */
export function currentBucket(): string | null {
  return mode === "s3" && bucket ? bucket : null;
}

export async function refreshStoredStorage(): Promise<StorageView | null> {
  const { invoke } = await import("./desktop.ts");
  const view = await invoke<StorageView>("asset_storage_get");
  if (view) rememberStorage(view);
  return view;
}

/** How full the bar is. Bytes when we know them, otherwise files. */
export function syncFraction(p: {
  done: number; total: number; bytesDone: number; bytesTotal: number;
}): number {
  if (p.bytesTotal > 0) return Math.min(1, p.bytesDone / p.bytesTotal);
  if (p.total > 0) return Math.min(1, p.done / p.total);
  return 0;
}
