// timeline_markers — the reads and writes. Kept out of db/timeline.ts so the
// clip/track half does not grow a second concern, and so the one rule that
// matters here is in one place: THE TABLE IS OPTIONAL. A frontend can ship
// before its migration is applied, so a failed read is "this database has no
// markers" (null), never an error that takes the timeline load down with it.
import { supabase } from "../supabase";
import type { TimelineMarker } from "./types";

/** A cut's markers, or null when the table is not there (or unreadable). The
 *  editor binds the realtime channel to this table only on a non-null answer
 *  — see realtimeTables.ts for why an unpublished table must never be bound. */
export async function loadMarkers(timelineId: string): Promise<TimelineMarker[] | null> {
  try {
    const { data, error } = await supabase
      .from("timeline_markers").select("*").eq("timeline_id", timelineId).order("t_ms");
    if (error) return null;
    return (data ?? []) as TimelineMarker[];
  } catch {
    return null;
  }
}

/** Who is placing a marker: this install, the one identity the app has
 *  (`localOwnerId`, which also stamps `owner_id` on local rows). */
export async function markerAuthor(): Promise<string | null> {
  try {
    const { localOwnerId } = await import("../localPlane");
    return localOwnerId();
  } catch {
    return null;
  }
}

/** Insert (or put back, on undo) whole rows, ids kept — an undo that re-added a
 *  marker under a new id would leave every later step naming the old one. */
export async function restoreMarkers(rows: readonly TimelineMarker[]): Promise<void> {
  if (!rows.length) return;
  const clean = rows.map(({ created_at: _c, updated_at: _u, ...r }) => r);
  const { error } = await supabase.from("timeline_markers").upsert(clean, { onConflict: "id" });
  if (error) throw error;
}

export async function updateMarker(id: string, patch: Partial<TimelineMarker>): Promise<void> {
  const { error } = await supabase.from("timeline_markers").update(patch).eq("id", id);
  if (error) throw error;
}

export async function deleteMarker(id: string): Promise<void> {
  const { error } = await supabase.from("timeline_markers").delete().eq("id", id);
  if (error) throw error;
}

/** A duplicated cut carries the markers of the one it was made from. Best
 *  effort: a copy without its markers is still the copy that was asked for. */
export async function copyMarkers(fromTimelineId: string, toTimelineId: string): Promise<void> {
  const rows = await loadMarkers(fromTimelineId);
  if (!rows?.length) return;
  const copies = rows.map((m) => ({
    id: crypto.randomUUID(), timeline_id: toTimelineId, t_ms: m.t_ms,
    label: m.label, color: m.color, note: m.note, created_by: m.created_by,
  }));
  const { error } = await supabase.from("timeline_markers").insert(copies);
  if (error) console.warn("markers: the duplicated cut has none", error);
}
