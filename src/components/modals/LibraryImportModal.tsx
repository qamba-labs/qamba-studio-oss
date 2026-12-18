// Copy a global Bible entry into this project. The project keeps its own copy.
import React, { useEffect, useState } from "react";
import { Library } from "lucide-react";
import ModalShell from "./ModalShell";
import { importLibraryEntry, loadLibraryBible } from "../../lib/db/libraryBible";
import type { BibleKind, LibraryBibleEntry } from "../../lib/db/types";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";

export default function LibraryImportModal({
  projectId, bibleKind, onImported,
}: {
  projectId: string;
  bibleKind?: string;
  onImported?: () => void;
}) {
  const close = useWorkspaceStore((s) => s.closeModal);
  const [rows, setRows] = useState<LibraryBibleEntry[]>([]);
  const [kind, setKind] = useState<BibleKind | "">((bibleKind as BibleKind) || "");
  const [err, setErr] = useState<string | null>(null);
  const [clash, setClash] = useState<LibraryBibleEntry | null>(null);

  const load = () => {
    void loadLibraryBible(kind ? { kind: kind as BibleKind } : {}).then(setRows);
  };
  useEffect(load, [kind]);

  const go = async (entry: LibraryBibleEntry, onConflict?: "rename" | "replace" | "skip") => {
    setErr(null);
    try {
      await importLibraryEntry(entry.id, projectId, onConflict ? { onConflict } : {});
      onImported?.();
      close();
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      if (msg.includes("already in this project")) setClash(entry);
      else setErr(msg);
    }
  };

  return (
    <ModalShell icon={<Library size={16} />} title="Add from library" onClose={close} context="Global Bible" width={560}
      footer={<span className="sum">{err ?? "Import copies the entry into this project."}</span>}>
      <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
        {(["", "character", "environment", "prop", "style", "lore"] as const).map((k) => (
          <button key={k || "all"} className={"ws-ghost" + (kind === k ? " on" : "")} onClick={() => setKind(k)}>
            {k || "All"}
          </button>
        ))}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 360, overflow: "auto" }}>
        {rows.map((e) => (
          <button key={e.id} className="ws-ghost" style={{ justifyContent: "space-between" }} onClick={() => void go(e)}>
            <span>{e.name}</span>
            <span className="mono">{e.kind}</span>
          </button>
        ))}
        {!rows.length && <div className="ws-empty">Nothing in the library for this kind yet.</div>}
      </div>
      {clash && (
        <div style={{ marginTop: 12, display: "flex", gap: 8, alignItems: "center" }}>
          <span>A {clash.kind} named {clash.name} is already here.</span>
          <button className="ws-ghost" onClick={() => void go(clash, "rename")}>Rename</button>
          <button className="ws-ghost" onClick={() => void go(clash, "replace")}>Replace</button>
          <button className="ws-ghost" onClick={() => void go(clash, "skip")}>Skip</button>
        </div>
      )}
    </ModalShell>
  );
}
