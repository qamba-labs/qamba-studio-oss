import { test } from "node:test";
import assert from "node:assert/strict";
import { s3Uri, stampAssetMeta, syncFraction } from "./assetStorage.ts";

test("a stamped asset names the bucket and keeps the rest of its meta", () => {
  const meta = stampAssetMeta(
    { peaks: [0, 1], prompt: "a face" },
    "qamba-studio-123",
    "11111111-1111-4111-8111-111111111111",
    "images/a.png",
  );
  assert.equal(meta.storage, "s3");
  assert.equal(meta.s3_bucket, "qamba-studio-123");
  assert.equal(
    meta.s3_uri,
    s3Uri("qamba-studio-123", "11111111-1111-4111-8111-111111111111", "images/a.png"),
  );
  assert.equal(meta.prompt, "a face");
  assert.deepEqual(meta.peaks, [0, 1]);
});

test("clearing the bucket removes the stamp and nothing else", () => {
  const meta = stampAssetMeta(
    { storage: "s3", s3_bucket: "b", s3_uri: "s3://b/p/k", prompt: "keep" },
    null, "p", "k",
  );
  assert.equal(meta.prompt, "keep");
  assert.equal("storage" in meta, false);
  assert.equal("s3_uri" in meta, false);
  assert.equal("s3_bucket" in meta, false);
});

test("the bar follows bytes, and files when the size is unknown", () => {
  assert.equal(syncFraction({ done: 1, total: 4, bytesDone: 25, bytesTotal: 100 }), 0.25);
  assert.equal(syncFraction({ done: 1, total: 4, bytesDone: 0, bytesTotal: 0 }), 0.25);
  assert.equal(syncFraction({ done: 0, total: 0, bytesDone: 0, bytesTotal: 0 }), 0);
  assert.equal(syncFraction({ done: 5, total: 4, bytesDone: 200, bytesTotal: 100 }), 1);
});
