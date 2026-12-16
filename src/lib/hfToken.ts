// A Hugging Face token for weight downloads, desktop only.
//
// Same shape as the Civitai token (`civitai.ts`): localStorage, and only when
// this is the desktop build. The web build has nowhere to put a multi-gigabyte
// file, so holding a third-party credential there would be an XSS prize for a
// feature it cannot use. The catalogue never reads this — `resolveSource`
// takes the token as an argument, so a test can decide "direct" versus
// "mirror" without a browser.
import { isDesktop } from "./desktop";

const TOKEN_KEY = "qamba.huggingface.token";

export const getHfToken = (): string | undefined => {
  if (!isDesktop()) return undefined;
  try {
    return localStorage.getItem(TOKEN_KEY)?.trim() || undefined;
  } catch {
    return undefined;
  }
};

export const setHfToken = (t: string | null) => {
  if (!isDesktop()) return;
  try {
    const v = t?.trim();
    if (v) localStorage.setItem(TOKEN_KEY, v);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // privacy-blocked or over quota — the field stays, the download falls
    // back to the mirror, which is the no-token path
  }
};
