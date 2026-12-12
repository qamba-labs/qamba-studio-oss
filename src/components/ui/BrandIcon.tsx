// A maker's logo, from the SVGs in src/assets/brands (see lib/brands.ts).
//
// Drawn without innerHTML: a coloured logo is an <img>, and a single-colour one
// is a CSS mask over `currentColor` so it takes the surrounding text colour —
// an <img> cannot, and a black OpenAI mark on this app's dark menus is
// invisible.
import React from "react";
import { BRAND_FILE, type Brand } from "../../lib/brands";

const URLS = import.meta.glob("../../assets/brands/*.{svg,png}", {
  eager: true, query: "?url", import: "default",
}) as Record<string, string>;

const urlFor = (file: string, ext: "svg" | "png" = "svg") =>
  URLS[`../../assets/brands/${file}.${ext}`];

export default function BrandIcon({ brand, size = 16, style }: {
  brand: Brand; size?: number; style?: React.CSSProperties;
}) {
  const meta = BRAND_FILE[brand];
  const url = urlFor(meta.file, meta.ext ?? "svg");
  if (!url) return null;
  if (!meta.mono) {
    return <img src={url} alt="" aria-hidden="true" width={size} height={size}
                style={{
                  flex: "none", display: "block",
                  ...(meta.ext === "png" ? { borderRadius: 3, objectFit: "cover" as const } : {}),
                  ...style,
                }} />;
  }
  return (
    <span aria-hidden="true" style={{
      flex: "none", display: "block", width: size, height: size,
      background: "currentColor",
      forcedColorAdjust: "none",
      WebkitMaskImage: `url("${url}")`, maskImage: `url("${url}")`,
      WebkitMaskRepeat: "no-repeat", maskRepeat: "no-repeat",
      WebkitMaskSize: "contain", maskSize: "contain",
      WebkitMaskPosition: "center", maskPosition: "center",
      ...style,
    }} />
  );
}
