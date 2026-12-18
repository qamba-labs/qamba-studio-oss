// Chrome shared by Chat mode's right-hand pane: the tab row, the slot views
// put their own actions into, and the blurred ambient picture behind the app.
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { Images, LayoutGrid, ListVideo, MessageSquare, Users } from "lucide-react";
import { supabase, mediaUrl } from "../../lib/supabase";
import type { WsView } from "../../components/shell/TopBar";
import { TAB_LABEL, TAB_ORDER, chatTabHref, type TabTarget } from "../../lib/guide";

// THE EPISODE'S TAB ROW IS ITS STEPS. Brief is the guide's page (one-shot, as
// a workspace route); Cast and world, Storyboard and Render (the blocks' render
// progress) are Chat mode pages; Watch and Library follow. The guide heads its own
// page with the same row, so the two read as one place rather than two tools.
const TAB_VIEW: Partial<Record<TabTarget, WsView>> = {
  cast: "bible", storyboard: "storyboard", render: "render", watch: "watch", library: "library",
};

const SLOT_ID = "qs-pane-actions";

/** The tab row at the top of Chat mode's right pane. Its right end is a slot
 *  (`PaneActions`) each view fills with its own summary and buttons, so the
 *  row reads as one header rather than a tab bar stacked on a toolbar. */
export function ChatPaneTabs({ view, base }: { view: WsView; base: string | null }) {
  const nav = useNavigate();
  const m = base?.match(/^\/project\/([^/]+)\/ep\/([^/]+)$/) ?? null;
  return (
    <div className="qs-panetabs">
      <nav className="qs-tabs" aria-label="Episode steps">
        {TAB_ORDER.map((t, i) => {
          const on = TAB_VIEW[t] === view;
          return (
            <button key={t} className={on ? "on" : ""}
                    aria-current={on ? "page" : undefined}
                    disabled={!m}
                    onClick={() => m && base && nav(chatTabHref(base, m[1], m[2], t))}>
              {i < 4 && <span className="qs-tabn num" aria-hidden>{i + 1}</span>}
              {TAB_LABEL[t]}
            </button>
          );
        })}
      </nav>
      <span className="qs-spacer" />
      <div id={SLOT_ID} className="qs-paneacts" />
    </div>
  );
}

/** Put a view's summary and actions at the right end of the pane's tab row.
 *  Outside Chat mode (or before the row has mounted) it renders in place, so a
 *  view used elsewhere — a harness, Edit mode's side panel — still shows them. */
export function PaneActions({ children }: { children: React.ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setSlot(document.getElementById(SLOT_ID)); }, []);
  if (!slot) return <div className="qs-paneacts inline">{children}</div>;
  return createPortal(children, slot);
}

/** The blurred picture behind the whole app: the project's cover, or failing
 *  that its newest image. Static — it is rasterised once and never animates,
 *  so it costs the compositor nothing per frame. */
export function Ambient({ projectId, coverId }: { projectId: string; coverId: string | null }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    (async () => {
      let key: string | null = null;
      if (coverId) {
        const { data } = await supabase.from("assets").select("b2_key,kind").eq("id", coverId).maybeSingle();
        if (data && (data as { kind: string }).kind === "image") key = (data as { b2_key: string }).b2_key;
      }
      if (!key) {
        const { data } = await supabase.from("assets").select("b2_key").eq("project_id", projectId)
          .eq("kind", "image").is("deleted_at", null).order("created_at", { ascending: false }).limit(1);
        key = (data as { b2_key: string }[] | null)?.[0]?.b2_key ?? null;
      }
      if (live) setSrc(key ? mediaUrl(key) : null);
    })().catch(() => {});
    return () => { live = false; };
  }, [projectId, coverId]);
  if (!src) return null;
  return <img className="qs-amb" src={src} alt="" aria-hidden="true" decoding="async" />;
}

/** The phone's bottom navigation (≤720px only; CSS hides it elsewhere). On a
 *  phone one surface fits at a time, so Chat mode's two columns become two of
 *  these tabs, and Edit mode is the last one. "Chat" is not a route — it shows
 *  the director over whichever pane tab you were on — so it is a flag the shell
 *  owns and passes in. */
export function PhoneNav({ base, view, chatShown, onChat }: {
  base: string | null; view: WsView; chatShown: boolean; onChat: (on: boolean) => void;
}) {
  const nav = useNavigate();
  const go = (v: WsView) => { onChat(false); if (base) nav(`${base}/${v}`); };
  const items: { key: string; label: string; on: boolean; act: () => void; icon: React.ReactNode }[] = [
    { key: "chat", label: "Chat", on: chatShown && view !== "timeline", act: () => {
        onChat(true); if (base && view === "timeline") nav(`${base}/storyboard`);
      }, icon: <MessageSquare size={17} /> },
    { key: "storyboard", label: "Storyboard", on: !chatShown && view === "storyboard", act: () => go("storyboard"), icon: <LayoutGrid size={17} /> },
    { key: "bible", label: "Cast", on: !chatShown && view === "bible", act: () => go("bible"), icon: <Users size={17} /> },
    { key: "library", label: "Library", on: !chatShown && view === "library", act: () => go("library"), icon: <Images size={17} /> },
    { key: "edit", label: "Edit", on: view === "timeline", act: () => go("timeline"), icon: <ListVideo size={17} /> },
  ];
  return (
    <nav className="qs-phonenav" aria-label="Sections">
      {items.map((i) => (
        <button key={i.key} className={i.on ? "on" : ""} aria-current={i.on ? "page" : undefined}
                disabled={!base} onClick={i.act}>
          {i.icon}<span>{i.label}</span>
        </button>
      ))}
    </nav>
  );
}
