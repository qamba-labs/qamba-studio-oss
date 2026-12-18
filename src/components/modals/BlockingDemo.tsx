// The 3D blocking renderer over scene 1 of the test project (TORII), every shot at once. Here because
// "the camera frames the right person from the side the layout asked for" is a claim only a picture
// can check, and the real surface is behind a sign-in, a project and a planned storyboard. It renders
// locally and uploads nothing.
import React from "react";
import { BlockingRenderer } from "../../lib/blocking3d/render";
import { normalizeLayout } from "../../lib/blocking3d/layout";
import { castColors, colorKeySentence } from "../../lib/blocking3d/palette";
import { TORII } from "../../lib/blocking3d/fixtures";

export default function BlockingDemo() {
  const [frames, setFrames] = React.useState<{ shot: number; url: string }[]>([]);
  const [ms, setMs] = React.useState<number[]>([]);
  const [err, setErr] = React.useState<string | null>(null);
  const [raw, setRaw] = React.useState<unknown>(TORII);
  const layout = React.useMemo(() => normalizeLayout(raw), [raw]);
  // A test can hand in any layout (the layout stage's output) without a session or an upload.
  React.useEffect(() => {
    const on = (e: Event) => { (window as any).__blockingDone = false; setFrames([]); setMs([]); setRaw((e as CustomEvent).detail); };
    window.addEventListener("qamba:blocking-layout", on);
    return () => window.removeEventListener("qamba:blocking-layout", on);
  }, []);
  React.useEffect(() => {
    let dead = false;
    const r = new BlockingRenderer({ width: 960, height: 540 });
    (async () => {
      try {
        const t0 = performance.now();
        await r.init();
        const times = [performance.now() - t0];
        const out: { shot: number; url: string }[] = [];
        for (const s of layout.shots) {
          if (dead) return;
          const t = performance.now();
          const c = r.draw(layout, s.shot);
          out.push({ shot: s.shot, url: c.toDataURL("image/jpeg", 0.88) });
          times.push(performance.now() - t);
          setFrames([...out]);
        }
        setMs(times);
        (window as any).__blockingDone = true;
      } catch (e) {
        setErr(String((e as Error)?.stack ?? e));
        (window as any).__blockingDone = true;
      } finally {
        r.dispose();
      }
    })();
    return () => { dead = true; };
  }, [layout]);
  const colors = castColors(layout);
  return (
    <div style={{ padding: 16, color: "var(--ink, #ddd)", fontSize: 12 }}>
      <div style={{ display: "flex", gap: 12, alignItems: "baseline", marginBottom: 10, flexWrap: "wrap" }}>
        <b>TORII blocking</b>
        {[...colors].map(([n, c]) => (
          <span key={n} style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
            <i style={{ width: 10, height: 10, borderRadius: 2, background: c.hex, display: "inline-block" }} />{n} · {c.name}
          </span>
        ))}
        {ms.length > 0 && <span data-testid="blocking-timing">init {Math.round(ms[0])} ms · frames {ms.slice(1).map((x) => Math.round(x)).join(", ")} ms</span>}
      </div>
      {err && <pre style={{ color: "#f88", whiteSpace: "pre-wrap" }}>{err}</pre>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
        {frames.map((f) => (
          <figure key={f.shot} style={{ margin: 0 }}>
            <img src={f.url} alt={`shot ${f.shot}`} style={{ width: "100%", display: "block", borderRadius: 4 }} data-shot={f.shot} />
            <figcaption style={{ opacity: 0.7, marginTop: 2 }}>{f.shot}. {colorKeySentence(layout, f.shot)}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}
