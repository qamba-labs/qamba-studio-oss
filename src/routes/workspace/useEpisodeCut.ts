// Loads an episode's cut into the timeline store and keeps it live: the open
// cut (the one last looked at on this machine), realtime reconcile of its rows,
// its assets, and the auto-sync that lays rendered blocks onto it. Shared by
// Edit mode (TimelineView) and Chat mode's "Watch the cut" — both play the same
// cut through the one PreviewPlayer, so both need it loaded the same way.
import React, { useEffect, useState } from "react";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { subscribeTables, useLiveQuery } from "../../hooks/useLiveQuery";
import { storyboardsForEpisode } from "../../lib/db/director";
import { ensureLanes, ensureTimeline, syncBlocksToTimeline, timelinesForEpisode } from "../../lib/db/timeline";
import { rememberedCut } from "../../lib/timelineCuts";
import { supabase } from "../../lib/supabase";
import type { Episode } from "../../lib/db/types";

export function useEpisodeCut(episode: Episode): { sbId: string | null } {
  const store = useTimelineStore();
  const [sbId, setSbId] = useState<string | null>(null);
  const syncSig = React.useRef<string>("");
  useEffect(() => {
    // THE STORYBOARD ID IS DROPPED THE MOMENT THE EPISODE CHANGES, and it is
    // dropped HERE rather than at the bottom of this function, because the
    // pair (cut, storyboard) is what the auto-sync effect below hands to
    // `syncBlocksToTimeline` — and that lays whichever storyboard it is given
    // onto whichever cut it is given. This view is NOT remounted across a
    // project or episode switch (same route element, new params — the same
    // reason DirectorDock is keyed on the project id), so `sbId` is ordinary
    // component state that survives the switch, and it used to survive it in
    // two ways that both wrote the previous episode's blocks onto the new
    // episode's cut:
    //   - an episode with NO storyboard never reached `setSbId` at all (the
    //     old `if (sbs[0])`), so the previous one's id stood indefinitely
    //     while `tlId` had already moved to the new cut;
    //   - two loads in flight at once (switch, switch back, or just a slow
    //     first one) resolved in either order, and there was no cancellation,
    //     so one run's `store.load` could land between the other's `load` and
    //     its `setSbId`.
    // Measured on the live rows before this: 173 clips sitting on a cut whose
    // episode is not their block's, across 8 cuts in 6 projects. `null` is
    // safe to sit at — the sync effect early-returns without a storyboard.
    setSbId(null);
    let alive = true;
    (async () => {
      // The storyboard list depends on nothing in the timeline chain, so it
      // rides the first round trip instead of being a fifth sequential one.
      const [existing, sbs] = await Promise.all([
        timelinesForEpisode(episode.id),
        storyboardsForEpisode(episode.id),
      ]);
      if (!alive) return;
      // An episode can hold several cuts now, so "which one" is a question
      // with an answer: the one you were last looking at ON THIS MACHINE.
      // Checked against the list rather than loaded straight off — a cut
      // deleted in another tab is still remembered here, and `loadTimeline`
      // would throw on its `.single()`.
      const want = rememberedCut(episode.id);
      const tl = (want ? existing.find((t) => t.id === want) : null)
        ?? existing.find((t) => t.name === "Main") ?? existing[0]
        ?? (await ensureTimeline(episode.id));
      if (!alive) return;
      await ensureLanes(tl.id); // older timelines predate V2/A2/A3
      if (!alive) return;
      await store.load(tl.id);
      if (!alive) return;
      // Always written, never conditionally: `null` is the honest answer for
      // an episode that has no storyboard, and leaving the field at whatever
      // it held is what made that case the deterministic half of the bug.
      setSbId(sbs[0]?.id ?? null);
      const beats = sbs[0]?.audio_meta?.beats_ms;
      if (beats) store.setBeats(beats);
    })().catch(console.error);
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode.id]);

  // The timeline's own rows are live now. `clips`/`tracks`/`timelines` were
  // never in the realtime publication, so this editor could only ever be
  // load-once plus local mutation: a take chosen in the assembly modal, a
  // spliced take published by the pod, or an edit made in another tab reached
  // the timeline and the player only on reload. reconcile() merges without
  // stepping on an edit in progress.
  const tlId = store.timeline?.id;
  // Markers join the subscription only once a markers read has SUCCEEDED —
  // i.e. the table exists. A frontend can ship before its migration, and
  // binding a table the publication does not carry silently kills realtime
  // for the whole app (realtimeTables.ts).
  const markersLive = store.markersReady;
  useEffect(() => {
    if (!tlId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tables = ["clips", "tracks", "timelines", ...(markersLive ? ["timeline_markers"] : [])];
    const off = subscribeTables(tables, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { void useTimelineStore.getState().reconcile(); }, 250);
    });
    return () => { if (timer) clearTimeout(timer); off(); };
  }, [tlId, markersLive]);
  // An upload's length, filmstrip and preview proxy land on its ASSET row after
  // the clip is already on the cut (ingest). `assets` changes on every render
  // the studio registers, so this re-reads only the rows the cut plays — one
  // query per burst, and nothing re-renders unless one of them changed.
  useEffect(() => {
    if (!tlId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = subscribeTables(["assets"], () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { void useTimelineStore.getState().refreshAssets(); }, 1000);
    });
    return () => { if (timer) clearTimeout(timer); off(); };
  }, [tlId]);

  // Auto-sync: whenever a block lands a new active take (realtime), pull it
  // onto the timeline — no manual sync needed while a one-shot run generates.
  // `block_takes` is watched too: a retake that supersedes the active one
  // repoints the take row rather than the block, so watching blocks alone left
  // the clip playing the take it replaced.
  const { data: blockSig } = useLiveQuery(
    async () => {
      if (!sbId) return null;
      const { data } = await supabase.from("generation_blocks")
        .select("id,active_take_id,t_start_ms,t_end_ms").eq("storyboard_id", sbId).order("idx");
      const ids = (data ?? []).map((b) => b.active_take_id).filter(Boolean) as string[];
      const { data: takes } = ids.length
        ? await supabase.from("block_takes").select("id,asset_id").in("id", ids)
        : { data: [] };
      const asset = new Map((takes ?? []).map((t) => [t.id, t.asset_id]));
      return (data ?? []).map((b) =>
        `${b.id}:${b.active_take_id ?? ""}:${asset.get(b.active_take_id ?? "") ?? ""}:${b.t_start_ms}-${b.t_end_ms}`
      ).join("|");
    },
    ["generation_blocks", "block_takes"], [sbId]);
  useEffect(() => {
    if (blockSig == null || !tlId || !sbId) return;
    // KEYED ON THE CUT AS WELL AS THE BLOCKS. The guard is a ref that survives
    // switching cuts, so on the blocks alone a newly opened cut was never
    // synced — a duplicate would miss every take that landed while another cut
    // was on screen. A blank cut is protected from this by its own
    // `excluded_block_ids` stamp, not by never being asked.
    const sig = `${tlId}|${blockSig}`;
    if (syncSig.current === sig) return;
    syncSig.current = sig;
    (async () => {
      // Blocks the editor deleted are left off (`excluded_block_ids`) and the
      // `skipped` half of the result is NOT reported: this fires on its own,
      // so a note nobody asked for would arrive minutes after the delete with
      // no gesture to attach it to. There is no longer a manual sync button to
      // say it on either — this effect is the only sync, so an exclusion is
      // told by the block simply not being on the cut, and the way to put one
      // back is the same deliberate gesture as adding it: drag it from Shots.
      const { changed } = await syncBlocksToTimeline(tlId, sbId);
      // The write lands on `clips`, which the subscription above already
      // watches — but going straight to reconcile means the stage updates on
      // this tick rather than after the socket round trip.
      if (changed > 0) await useTimelineStore.getState().reconcile();
    })().catch(console.error);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockSig, sbId, tlId]);

  return { sbId };
}
