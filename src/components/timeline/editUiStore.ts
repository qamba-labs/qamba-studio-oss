// Edit mode's own UI state: which left tab and inspector tab are showing, the
// mixer gutter, the lanes whose volume curve is armed, and the Add sound
// popover. Shared between TimelineView, WsTimeline and the inspector, which
// otherwise had no common owner — the inspector's "Volume curve" switch and
// the lane's own curve overlay must read one armed set, or the switch says
// one thing while the lane does another.
//
// The tab picks persist per machine (they describe how this person likes the
// editor laid out, not anything about the film); the armed set and the
// popover deliberately do not.
import { create } from "zustand";

export type LeftTab = "storyboard" | "library" | "workflows";
export type InspTab = "shot" | "adjust" | "advanced";
export type LaneTab = "mix" | "rack";
export type SoundTab = "voice" | "sfx" | "music" | "v2a" | "library";

const LS = "qamba.edit.ui";

interface Persisted { leftTab: LeftTab; inspTab: InspTab; laneTab: LaneTab; mixer: boolean }

function load(): Persisted {
  const d: Persisted = { leftTab: "storyboard", inspTab: "shot", laneTab: "mix", mixer: false };
  try {
    const raw = JSON.parse(localStorage.getItem(LS) ?? "{}") as Partial<Persisted>;
    return {
      leftTab: (["storyboard", "library", "workflows"] as const).includes(raw.leftTab as LeftTab)
        ? raw.leftTab as LeftTab : d.leftTab,
      inspTab: (["shot", "adjust", "advanced"] as const).includes(raw.inspTab as InspTab)
        ? raw.inspTab as InspTab : d.inspTab,
      laneTab: raw.laneTab === "rack" ? "rack" : "mix",
      mixer: !!raw.mixer,
    };
  } catch { return d; }
}

interface EditUi extends Persisted {
  /** lanes whose automation curve is being drawn (UI only) */
  autoLanes: Set<string>;
  /** the Add sound popover, anchored at a timeline time */
  addSound: { atMs: number; tab?: SoundTab } | null;
  /** Which take of the selected shot is in the cut, as the takes bar counts
   *  them — published by the bar so the transport's "shot 6, take 2" agrees
   *  with it without a second query. */
  takeNo: { clipId: string; n: number } | null;
  set<K extends keyof Persisted>(k: K, v: Persisted[K]): void;
  toggleAuto(trackId: string): void;
  openAddSound(atMs: number, tab?: SoundTab): void;
  closeAddSound(): void;
}

export const useEditUi = create<EditUi>((set, get) => ({
  ...load(),
  autoLanes: new Set(),
  addSound: null,
  takeNo: null,
  set(k, v) {
    set({ [k]: v } as Partial<EditUi>);
    const { leftTab, inspTab, laneTab, mixer } = get();
    try { localStorage.setItem(LS, JSON.stringify({ leftTab, inspTab, laneTab, mixer })); } catch { /* private mode */ }
  },
  toggleAuto(trackId) {
    const next = new Set(get().autoLanes);
    if (next.has(trackId)) next.delete(trackId); else next.add(trackId);
    set({ autoLanes: next });
  },
  openAddSound(atMs, tab) { set({ addSound: { atMs, tab } }); },
  closeAddSound() { set({ addSound: null }); },
}));
