// User appearance preferences, stored synchronously in localStorage so the
// first paint is already in the chosen theme.

export type ThemeChoice = "dark" | "light" | "system";
export const ACCENT_CHOICES = ["#F2C14E", "#7CC4FF", "#FF9B7A", "#9BDB8A"] as const;
export type AccentChoice = (typeof ACCENT_CHOICES)[number];

export interface UserPreferences {
  theme: ThemeChoice;
  accent: AccentChoice | string;
}

const LS_KEY = "qamba.user_prefs";

export const DEFAULT_USER_PREFS: UserPreferences = {
  theme: "dark",
  accent: "#F2C14E",
};

let current: UserPreferences = loadLocalPrefs();
let mediaListenerAttached = false;
const listeners = new Set<() => void>();

function normalizePrefs(raw: Partial<UserPreferences> | null | undefined): UserPreferences {
  const theme: ThemeChoice = raw?.theme === "light" || raw?.theme === "system" ? raw.theme : "dark";
  const accent = typeof raw?.accent === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.accent)
    ? raw.accent.toUpperCase()
    : DEFAULT_USER_PREFS.accent;
  return {
    theme,
    accent,
  };
}

function loadLocalPrefs(): UserPreferences {
  if (typeof localStorage === "undefined") return DEFAULT_USER_PREFS;
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) ?? "null") as Partial<UserPreferences> | null;
    return normalizePrefs(raw);
  } catch {
    return DEFAULT_USER_PREFS;
  }
}

function darkenHex(hex: string, factor = 0.5): string {
  const h = hex.replace("#", "");
  if (h.length !== 6) return hex;
  return "#" + [0, 2, 4]
    .map((i) => Math.round(parseInt(h.slice(i, i + 2), 16) * factor).toString(16).padStart(2, "0"))
    .join("");
}

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  if (h.length !== 6) return `rgba(242, 193, 78, ${alpha})`;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function resolveEffectiveTheme(theme: ThemeChoice): "dark" | "light" {
  if (theme === "light") return "light";
  if (theme === "dark") return "dark";
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches) {
    return "light";
  }
  return "dark";
}

export function applyUserPrefs(prefs: UserPreferences = current) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const resolved = resolveEffectiveTheme(prefs.theme);
  root.setAttribute("data-theme", resolved);
  const acc = prefs.accent || DEFAULT_USER_PREFS.accent;
  const accT = resolved === "light" ? darkenHex(acc, 0.52) : acc;
  root.style.setProperty("--acc", acc);
  root.style.setProperty("--acc-t", accT);
  root.style.setProperty("--acc-dim", hexToRgba(acc, resolved === "light" ? 0.16 : 0.14));
  root.style.setProperty("--blue", acc);
  root.style.setProperty("--amber", acc);
  root.style.setProperty("--amber-dim", hexToRgba(acc, 0.13));
}

export function initUserPrefs() {
  current = loadLocalPrefs();
  applyUserPrefs(current);
  if (!mediaListenerAttached && typeof window !== "undefined" && window.matchMedia) {
    mediaListenerAttached = true;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = () => {
      if (current.theme === "system") applyUserPrefs(current);
    };
    mq.addEventListener?.("change", onChange);
  }
}

export function getUserPrefs(): UserPreferences {
  return current;
}

export function setLocalUserPrefs(patch: Partial<UserPreferences>): UserPreferences {
  current = normalizePrefs({ ...current, ...patch });
  if (typeof localStorage !== "undefined") {
    try { localStorage.setItem(LS_KEY, JSON.stringify(current)); } catch { /* quota */ }
  }
  applyUserPrefs(current);
  for (const fn of [...listeners]) fn();
  return current;
}

export function hydrateUserPrefs(remote: Partial<UserPreferences> | null | undefined) {
  if (!remote || typeof remote !== "object" || !Object.keys(remote).length) return;
  setLocalUserPrefs(remote);
}

export function subscribeUserPrefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
