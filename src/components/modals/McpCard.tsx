// Enable the stdio MCP binary, and copy the snippet Cursor or T3 Code reads.
// Off until this switch is on. The flag lives in local/_studio/mcp.json and
// is checked on every tool call, including while this window is closed.
import React, { useEffect, useState } from "react";
import { isDesktop, invokeStrict } from "../../lib/desktop";

interface McpView { enabled: boolean }

function snippet(command: string): string {
  return JSON.stringify({
    mcpServers: {
      "qamba-studio": { command },
    },
  }, null, 2);
}

export default function McpCard() {
  const desktop = isDesktop();
  const [enabled, setEnabled] = useState(false);
  const [path, setPath] = useState("qamba-mcp");
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!desktop) return;
    void (async () => {
      try {
        const cfg = await invokeStrict<McpView>("studio_mcp_get");
        setEnabled(!!cfg.enabled);
        const bin = await invokeStrict<string>("qamba_mcp_path");
        if (bin) setPath(bin);
      } catch (e) {
        setErr(String((e as Error).message ?? e));
      }
    })();
  }, [desktop]);

  const toggle = async () => {
    if (!desktop) return;
    const next = !enabled;
    try {
      const cfg = await invokeStrict<McpView>("studio_mcp_set", { enabled: next });
      setEnabled(!!cfg.enabled);
      setErr(null);
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    }
  };

  const copy = async (label: string) => {
    const text = snippet(path);
    try {
      await navigator.clipboard.writeText(text);
      setNote(`${label} snippet copied`);
    } catch {
      setNote(text);
    }
  };

  return (
    <div className="ws-card en-pref">
      <span className="ws-mlabel">MCP</span>
      <p className="en-pref-lead">
        Lets Cursor and T3 Code read and write the prompt library and the global Bible
        through the qamba-mcp binary. Off until you turn it on.
      </p>
      {!desktop && <p className="en-pref-lead">MCP is part of the desktop app.</p>}
      <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
        <input type="checkbox" checked={enabled} disabled={!desktop} onChange={() => void toggle()} />
        <span>Enable MCP</span>
      </label>
      <div className="mono" style={{ fontSize: 11, marginTop: 8, wordBreak: "break-all" }}>{path}</div>
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button className="ws-ghost" onClick={() => void copy("Cursor")}>Copy Cursor snippet</button>
        <button className="ws-ghost" onClick={() => void copy("T3 Code")}>Copy T3 Code snippet</button>
      </div>
      <pre className="mono" style={{ fontSize: 11, whiteSpace: "pre-wrap", marginTop: 8 }}>{snippet(path)}</pre>
      {note && <p className="en-pref-lead">{note}</p>}
      {err && <p className="en-pref-lead" style={{ color: "var(--st-failed-ink)" }}>{err}</p>}
    </div>
  );
}
