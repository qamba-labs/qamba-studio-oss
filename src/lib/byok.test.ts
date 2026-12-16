import { test } from "node:test";
import assert from "node:assert/strict";
import { byokFetchArgs } from "./byok.ts";

test("a json body is a string and carries no byte body", () => {
  const a = byokFetchArgs("openai", "/v1/images/generations", {
    method: "POST",
    body: { model: "gpt-image-2.6-sunburst", prompt: "a cat" },
  });
  assert.equal(a.body, JSON.stringify({ model: "gpt-image-2.6-sunburst", prompt: "a cat" }));
  assert.equal(a.bodyB64, null);
  assert.equal(a.contentType, null);
});

test("an image edit forwards the multipart bytes, which are where model lives", () => {
  // The full-body sheet is an edit of the face plate. The adapter builds a
  // multipart body whose first field is `model`, and OpenAI answers
  // "Missing required parameter: 'model'" when that body never leaves the
  // webview. A generation has no plate, so it takes the JSON path and works.
  const a = byokFetchArgs("openai", "/v1/images/edits", {
    method: "POST",
    bodyB64: "QUJD",
    contentType: "multipart/form-data; boundary=BB",
  });
  assert.equal(a.url, "https://api.openai.com/v1/images/edits");
  assert.equal(a.method, "POST");
  assert.equal(a.body, null);
  assert.equal(a.bodyB64, "QUJD");
  assert.match(a.contentType ?? "", /^multipart\/form-data/);
});
