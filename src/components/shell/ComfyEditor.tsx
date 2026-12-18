// ComfyUI's own editor, framed in the Workflows tab.
//
// The frame is the relay's wrapper page (`src-tauri/src/comfyrelay.rs`), which
// holds ComfyUI in a same-origin frame of its own and takes two instructions
// by message: OPEN a staged workflow, and SAVE — hand the graph on screen back.
// Everything here is the app's half of that conversation.
//
// SAVING NEVER EDITS A BUNDLED TEMPLATE. The worker drives those graphs by
// node class, which only holds for graphs this studio wrote, so a saved graph
// is filed under Imported (driven by tagged slots) — the same row every time,
// so saving twice updates one workflow. The panel says so where the button is.
import React, { useEffect, useRef, useState } from "react";
import { ExternalLink, RotateCcw, Save } from "lucide-react";
import {
  importComfyGraph, openComfy, stageForComfy, type ComfyRelay,
} from "../../lib/comfyLocal";
import { saveGap } from "../../lib/comfyImport";
import type { ApiGraph, UiGraph } from "../../lib/workflowAdapter";

/** What the editor should have open. `key` changes when the SELECTION does —
 *  not when its row is re-read, or a save would reload the canvas under the
 *  person who just pressed it. */
export type EditorTarget =
  | { key: string; name: string; source: { ui?: UiGraph | null; api?: ApiGraph | null };
      /** the library row this is, when it is one: Save goes back into it */
      rowId?: string }
  | { key: string; name: string; file: string };

type Msg = { qamba?: string; ev?: string; op?: string; id?: number; file?: string;
             graph?: unknown; message?: string };

const INK_MUTE = "var(--ink3)";
const INK_WARN = "var(--acc-t)";


export default function ComfyEditor({ relay, target, onSaved, extra }: {
  relay: ComfyRelay;
  target: EditorTarget | null;
  /** a graph was filed under Imported (new or updated) */
  onSaved?: (rowId: string) => void;
  /** the caller's own controls, at the end of the bar (the Details toggle) */
  extra?: React.ReactNode;
}) {
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [ready, setReady] = useState(false);
  const [file, setFile] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [kept, setKept] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [warn, setWarn] = useState(false);
  const [saving, setSaving] = useState(false);
  const saveId = useRef(0);
  const turn = useRef(0);
  // What the message handler needs at the moment a save comes back, which is
  // later than the render it was registered in.
  const live = useRef<{ target: EditorTarget | null; file: string | null }>({ target, file });
  live.current = { target, file };

  const post = (m: Record<string, unknown>) =>
    frame.current?.contentWindow?.postMessage({ qamba: relay.ticket, ...m }, relay.origin);

  // The editor's half of the conversation. Three checks, all needed: the
  // origin is the relay's, the window is OUR frame, and the ticket matches.
  useEffect(() => {
    const on = (e: MessageEvent) => {
      const m = e.data as Msg | null;
      if (e.origin !== relay.origin || e.source !== frame.current?.contentWindow) return;
      if (!m || m.qamba !== relay.ticket) return;
      if (m.ev === "ready") setReady(true);
      else if (m.ev === "opened" && m.file) { setOpened(m.file); setErr(null); }
      else if (m.ev === "error") {
        if (m.op === "save") setSaving(false);
        setErr(m.message ?? "ComfyUI reported a problem");
      } else if (m.ev === "saved" && m.file && m.id === saveId.current) {
        void (async () => {
          try {
            // Back into the row that was opened — but only when ComfyUI is
            // still showing the file staged for it. Someone can switch tabs
            // INSIDE ComfyUI before pressing Save, and writing that other
            // graph over this row would replace a workflow with a stranger.
            const t = live.current.target;
            const rowId = t && "rowId" in t && t.rowId && m.file === live.current.file
              ? t.rowId : null;
            const r = await importComfyGraph(m.file!, m.graph, { rowId });
            setErr(null);
            // Saved is not the same as renderable. The composer only offers a
            // workflow whose prompt it can address, and the worker refuses one
            // with no save node — so say which, rather than promising a render
            // the picker will then decline.
            const gap = saveGap(r.row.slots);
            setWarn(!!gap);
            setNote(gap
              // The name is already at the left of this bar, and the reason
              // is the part a one-line bar must not cut off.
              ? `Saved. The composer can't render it yet: ${gap}.`
              : r.replaced
                ? `Saved — "${r.row.name}" in your workflows is updated.`
                : `Saved to your workflows as "${r.row.name}". Pick it in the composer to render with it.`);
            onSaved?.(r.row.id);
          } catch (x) {
            setErr(x instanceof Error ? x.message : String(x));
          } finally { setSaving(false); }
        })();
      }
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [relay.origin, relay.ticket, onSaved]);

  // A wrapper that loaded before this listener existed has already said
  // "ready" to nobody. Ask until it answers.
  useEffect(() => {
    if (ready) return;
    const t = setInterval(() => post({ op: "ping" }), 600);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, relay.editor]);

  const open = async (t: EditorTarget, fresh = false) => {
    const mine = ++turn.current;
    setErr(null); setNote(null); setKept(false); setWarn(false);
    try {
      let f: string;
      if ("file" in t) f = t.file;
      else {
        const st = await stageForComfy(t.name, t.source, { fresh });
        if (mine !== turn.current) return;
        f = st.file;
        setKept(st.kept);
        setNote(st.kept
          ? "Your edited copy opened — nothing was overwritten."
          : st.unmapped.length
            ? `${st.unmapped.length} node type${st.unmapped.length > 1 ? "s" : ""} your engine does not have `
              + `(${st.unmapped.slice(0, 3).join(", ")}) kept their shape but not their values.`
            : null);
      }
      setFile(f);
      post({ op: "open", file: f });
    } catch (x) {
      if (mine === turn.current) setErr(x instanceof Error ? x.message : String(x));
    }
  };

  const key = target?.key ?? null;
  useEffect(() => {
    if (!ready || !target) return;
    void open(target);
    // `target` is read at the moment its KEY changes, on purpose (see the type).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, key]);

  const save = () => {
    setSaving(true); setErr(null); setNote(null); setWarn(false);
    saveId.current += 1;
    post({ op: "save", id: saveId.current });
  };

  const showing = opened && file === opened;
  return (
    <div className="cfe">
      <div className="cfe-bar">
        <span className="mono cfe-name" title={file ?? undefined}>
          {target ? target.name.replace(/\.json$/, "") : "ComfyUI"}
        </span>
        <span className="cfe-state" title={err ?? note ?? undefined}
              style={{ color: err ? "#f0b9a4" : warn ? INK_WARN : INK_MUTE }}>
          {err ?? note ?? (!ready ? "Loading ComfyUI…"
            : target && !showing ? "Opening…"
            : "Edits save to your workflows, never to the built-in template.")}
        </span>
        <div style={{ flex: 1 }} />
        {kept && target && !("file" in target) && (
          <button className="ws-actbtn cfe-btn" onClick={() => void open(target, true)}
                  title="Replace ComfyUI's copy with a fresh conversion — your edits there are lost">
            <RotateCcw size={12} />Start over
          </button>
        )}
        <button className="ws-actbtn cfe-btn" onClick={() => void openComfy(undefined, file ?? undefined)}
                title="Open ComfyUI in its own window instead">
          <ExternalLink size={12} />Pop out
        </button>
        {extra}
        <button className="ws-primary cfe-save" onClick={save} disabled={!ready || saving}
                title="File the graph on screen under your workflows, where the composer can render with it">
          <Save size={13} />{saving ? "Saving…" : "Save to Qamba"}
        </button>
      </div>
      <iframe ref={frame} className="cfe-frame" src={relay.editor} title="ComfyUI editor"
              allow="clipboard-read; clipboard-write" />
    </div>
  );
}
