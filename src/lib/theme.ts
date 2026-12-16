// Light or dark, for this machine.
//
// A theme is not a project setting. It outlives every project on the
// machine the way the local engine and its API keys do, so it lives in
// localStorage rather than on a project row, and the control for it sits
// in the local-engine window.
//
// The palette itself is the custom properties in tokens.css. This module
// only chooses which set is active: `data-theme` on <html>, read back by
// `html[data-theme="light"]`. Dark is the default, including when storage
// is missing or blocked — a throw here would take the app down over a
// preference.

export type Theme = "dark" | "light";

export const THEME_KEY = "qamba.theme";

/** Painted behind the page before tokens.css arrives. Keep in step with
 *  the `--bg` of each theme and the tiny style in index.html. */
export const THEME_BG: Record<Theme, string> = {
  dark: "#07090e",
  light: "#f4f6fa",
};

export function normalizeTheme(value: string | null | undefined): Theme {
  return value === "light" ? "light" : "dark";
}

type ThemeStorage = Pick<Storage, "getItem" | "setItem">;

function safeStorage(): ThemeStorage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function readTheme(storage: ThemeStorage | null = safeStorage()): Theme {
  try {
    return normalizeTheme(storage?.getItem(THEME_KEY));
  } catch {
    return "dark";
  }
}

type ThemeRoot = {
  dataset: { theme?: string };
  style: { colorScheme: string };
};

/** Point the document at a theme. Does not write storage — a caller that
 *  only wants to paint (the boot script already chose) uses this alone. */
export function applyTheme(theme: Theme, root?: ThemeRoot): void {
  const el = root ?? document.documentElement;
  el.dataset.theme = theme;
  el.style.colorScheme = theme;
  if (typeof document !== "undefined") {
    document.querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", THEME_BG[theme]);
  }
}

/** Remember a theme and paint it. A blocked localStorage still paints:
 *  losing the write costs the next launch, not this one. */
export function saveTheme(theme: Theme, storage: ThemeStorage | null = safeStorage()): Theme {
  const next = normalizeTheme(theme);
  try { storage?.setItem(THEME_KEY, next); } catch { /* painted below anyway */ }
  if (typeof document !== "undefined") applyTheme(next);
  return next;
}

/** Re-read storage and paint. index.html does the same before first paint
 *  so a light theme does not flash dark; this covers any entry that did
 *  not run that script. */
export function bootTheme(): Theme {
  const theme = readTheme();
  if (typeof document !== "undefined") applyTheme(theme);
  return theme;
}
