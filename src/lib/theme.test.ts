import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeTheme, readTheme, saveTheme, THEME_KEY } from "./theme.ts";

function mem() {
  const box = new Map<string, string>();
  return {
    box,
    getItem: (k: string) => box.get(k) ?? null,
    setItem: (k: string, v: string) => { box.set(k, v); },
  };
}

test("anything other than light is dark", () => {
  assert.equal(normalizeTheme("light"), "light");
  assert.equal(normalizeTheme("dark"), "dark");
  assert.equal(normalizeTheme(null), "dark");
  assert.equal(normalizeTheme(""), "dark");
  assert.equal(normalizeTheme("Light"), "dark");
});

test("a missing or broken store reads as dark", () => {
  assert.equal(readTheme(null), "dark");
  assert.equal(readTheme(mem()), "dark");
  const broken = {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("blocked"); },
  };
  assert.equal(readTheme(broken), "dark");
});

test("save writes the key and ignores a store that refuses", () => {
  const store = mem();
  assert.equal(saveTheme("light", store), "light");
  assert.equal(store.box.get(THEME_KEY), "light");
  assert.equal(readTheme(store), "light");

  const blocked = {
    getItem: () => null,
    setItem: () => { throw new Error("quota"); },
  };
  assert.equal(saveTheme("light", blocked), "light");
});
