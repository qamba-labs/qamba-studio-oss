// The scene header's video model: what this scene's blocks render on, and how
// long one of them may be. See lib/sceneModel for what a pick writes.
import React, { useMemo, useState } from "react";
import { Check, ChevronDown, Film, Loader2 } from "lucide-react";
import Dropdown from "../ui/Dropdown";
import TieredModelMenu from "../ui/TieredModelMenu";
import type { ModelCatalogRow, Scene } from "../../lib/db/types";
import { pickSceneModel } from "../../lib/db/sceneModel";
import { blockLengthNote, maxBlockMs, pickReceipt, scenePick, type TimedBlock } from "../../lib/sceneModel";
import { blockRenderRefusal } from "../../lib/blockModel";
import { blockRef } from "../../../director/refs.js";

export default function SceneModelPicker({
  scene, sceneTitle, blocks, rows, episodeModel, disabled, onDone, save = pickSceneModel,
}: {
  scene: Scene;
  sceneTitle: string;
  /** The blocks covering this scene. */
  blocks: TimedBlock[];
  /** The video rows of the catalogue, marked for this machine and account. */
  rows: ModelCatalogRow[];
  /** What a scene with no pick renders on. */
  episodeModel: string | null | undefined;
  /** A block of the scene is rendering. */
  disabled?: boolean;
  /** Said on the page after a pick, or when it could not be saved. */
  onDone: (message: string) => void;
  /** Harness seam: `/ui/scenemodel` has no session to write with. */
  save?: typeof pickSceneModel;
}) {
  const [saving, setSaving] = useState(false);
  const pick = scenePick(scene);
  const name = (id: string | null | undefined) =>
    rows.find((m) => m.id === id)?.display_name ?? id ?? "the episode's model";
  const videoRows = useMemo(() => rows.filter((m) => m.kind === "video"), [rows]);

  const choose = async (id: string | null) => {
    if (saving || id === pick) return;
    setSaving(true);
    try {
      const r = await save(scene, id, { blocks, rows, episodeModel });
      onDone(`${sceneTitle}: ` + pickReceipt(name(id ?? episodeModel), r, blocks.length, blockRef));
    } catch (e) {
      onDone(`Couldn't change the video model: ${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  const ms = maxBlockMs(pick ?? episodeModel, rows);
  const length = ms ? `blocks up to ${Math.floor(ms / 100) / 10} s` : null;
  return (
    <Dropdown width={330} align="right" className="qb-scenemodel"
      trigger={({ open, toggle }) => (
        <button type="button" className={"qb-modelbtn" + (open ? " on" : "") + (pick ? " own" : "")}
                onClick={toggle} disabled={disabled || saving} aria-haspopup="listbox" aria-expanded={open}
                aria-label={`${sceneTitle}: video model, ${name(pick ?? episodeModel)}`}
                title={disabled ? "A block of this scene is rendering"
                  : `${pick ? "This scene's own video model" : "The episode's video model"}: `
                    + `${name(pick ?? episodeModel)}${length ? `, ${length}` : ""}`}>
          {saving ? <Loader2 size={13} className="ns-spin" /> : <Film size={13} aria-hidden="true" />}
          <span>{name(pick ?? episodeModel)}</span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      )}>
      {(close) => (
        <>
          <div className="ws-menu-label">Video model for this scene</div>
          <button className="ws-menu-row qs-prow" role="option" aria-selected={!pick}
                  onClick={() => { close(); void choose(null); }}>
            <span className="qs-ptext">
              <span className="qs-pname">Same as the episode</span>
              <span className="qs-pnote">{name(episodeModel)}</span>
            </span>
            {!pick && <Check size={13} aria-hidden="true" />}
          </button>
          <TieredModelMenu models={videoRows} value={pick} close={close}
                           onPick={(id) => void choose(id)}
                           refuse={blockRenderRefusal}
                           noteFor={(m) => blockLengthNote(m.id, rows)} />
        </>
      )}
    </Dropdown>
  );
}
