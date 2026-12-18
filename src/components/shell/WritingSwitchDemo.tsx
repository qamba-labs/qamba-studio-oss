// /ui/writing — the Faithful/Creative switch in the two bars it lives in: the
// library composer's round-button row and the extend/chain modal's prompt bar.
// Here because the real surfaces are behind a sign-in and a project, and the
// only risk this switch carries is visual: that it sits in a tight flex row
// without wrapping or crowding the enhance button.
import { useState } from "react";
import { Undo2, Wand2 } from "lucide-react";
import "../../styles/timeline.css";
import { WritingSwitch, type Writing } from "./WritingSwitch";

export default function WritingSwitchDemo() {
  const [a, setA] = useState<Writing>("faithful");
  const [b, setB] = useState<Writing>("creative");
  return (
    <div style={{ padding: 24, display: "grid", gap: 28, background: "var(--well)", minHeight: "100vh",
                  color: "var(--body-dim)", fontSize: 12, fontFamily: "var(--font-ui)" }}>
      <section>
        <div className="mono" style={{ color: "var(--low)", marginBottom: 8 }}>composer toolbar</div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, maxWidth: 520, padding: 10,
                      borderRadius: 14, background: "var(--a03)" }}>
          <button className="gd-round wand" title="enhance"><Wand2 size={14} /></button>
          <button className="gd-round" title="undo"><Undo2 size={14} /></button>
          <WritingSwitch value={a} onChange={setA} />
          <span className="gd-sep" />
          <span style={{ color: "#8a93a6" }}>MiniMax H3 · PDD</span>
        </div>
      </section>
      <section style={{ maxWidth: 560 }}>
        <div className="mono" style={{ color: "var(--low)", marginBottom: 8 }}>extend / chain modal</div>
        <div className="bam-promptbar">
          <label className="mono" style={{ fontSize: 10.5, letterSpacing: "0.08em",
                                           textTransform: "uppercase", color: "var(--low)" }}>Prompt</label>
          <span style={{ flex: 1 }} />
          <button type="button" className="bam-mini"><Undo2 size={12} /> undo</button>
          <WritingSwitch value={b} onChange={setB} />
          <button type="button" className="bam-mini on"><Wand2 size={12} /> enhance</button>
        </div>
        <textarea className="ws-input" rows={3} style={{ width: "100%", marginTop: 6 }}
                  defaultValue={'Mara says, "You put pineapple on the pizza again?"'} />
      </section>
      <section>
        <div className="mono" style={{ color: "var(--low)", marginBottom: 8 }}>while rewriting</div>
        <WritingSwitch value="faithful" onChange={() => {}} disabled />
      </section>
    </div>
  );
}
