"""A cut somebody edited is not the pipeline's to change (OWNER_DECISIONS_v2 item 7).

Two automatic paths move a laid cut without anyone asking, because the
workspace's block sync repoints every UNPINNED clip of a block at whatever take
the block activates:

* A QA correction that out-scores its original is activated. After the cut was
  laid that is a swap under an edit: in Undertow EP01 v1 the final visual batch
  promoted b35's and b55's corrections under the finished edit, both were worse
  for the cut, and both had to be switched back by hand. So a correction whose
  block has an EDITED picture clip becomes a PROPOSAL — it stays a take, the
  review says why it was not swapped in, and the takes strip activates it.
* An episode PASS activates a new take on every block. One open of the project
  during the v2 pass repointed 55 of Main's 149 picture clips to v2 takes, under
  v1's trims and over v1's detached dialogue. So a pass pins every existing cut's
  block clips to the takes they play before its first render (`clips.take_id`,
  which the sync already honours).

"Edited" is what the sync did not lay: a head trim, a length or place that is
not the block's planned window, detached or linked audio, clip ops or effects.
An untouched clip of a fresh episode is none of those, so the QA loop keeps
swapping in better takes on a cut nobody has edited yet — which is its point.
"""
import sb
from status import log

# a frame at 24 fps, and a little: the plan and the clip round differently
TOL_MS = 45
_CLIP_COLS = ("id,track_id,block_id,asset_id,t_start_ms,duration_ms,in_ms,ops,"
              "audio_fx,audio_detached,linked_clip_id,take_id")
_CHUNK = 80     # uuids per `in.(…)` — the list rides in the URL


def clip_edited(clip, block):
    """Whether a picture clip of `block` was edited by hand: its window, place
    or sound are no longer what the block sync laid. Pure."""
    start = int(block.get("t_start_ms") or 0)
    length = int(block.get("t_end_ms") or 0) - start
    if int(clip.get("in_ms") or 0) > TOL_MS:
        return True
    if abs(int(clip.get("duration_ms") or 0) - length) > TOL_MS:
        return True
    if abs(int(clip.get("t_start_ms") or 0) - start) > TOL_MS:
        return True
    if clip.get("audio_detached") or clip.get("linked_clip_id"):
        return True
    return bool(clip.get("ops") or clip.get("audio_fx"))


def _chunks(ids):
    ids = list(ids)
    for i in range(0, len(ids), _CHUNK):
        yield ids[i:i + _CHUNK]


def _all(path):
    """Every row of a GET, past PostgREST's 1000-row page (memory:
    postgrest-1000-row-cap — `limit` alone is overridden, silently)."""
    out, off = [], 0
    sep = "&" if "?" in path else "?"
    while True:
        page = sb.get(f"{path}{sep}limit=1000&offset={off}") or []
        out += page
        if len(page) < 1000:
            return out
        off += 1000


def _video_tracks(track_ids):
    tracks = []
    for ch in _chunks(set(track_ids)):
        tracks += sb.get(f"tracks?id=in.({','.join(ch)})&select=id,kind,timeline_id") or []
    return {t["id"]: t for t in tracks if t.get("kind") == "video"}


def edited_clips(block_id):
    """-> (clips, timeline names): the unpinned PICTURE clips of `block_id` that
    were edited by hand. Pinned clips are left out: they do not follow the
    block's active take, so an activation cannot reach them."""
    rows = sb.get(f"generation_blocks?id=eq.{block_id}&select=id,t_start_ms,t_end_ms")
    if not rows:
        return [], []
    clips = sb.get(f"clips?block_id=eq.{block_id}&take_id=is.null&select={_CLIP_COLS}") or []
    if not clips:
        return [], []
    video = _video_tracks(c["track_id"] for c in clips)
    edited = [c for c in clips if c["track_id"] in video and clip_edited(c, rows[0])]
    tl_ids = sorted({video[c["track_id"]]["timeline_id"] for c in edited})
    names = []
    for ch in _chunks(tl_ids):
        names += [t.get("name") or "a cut"
                  for t in sb.get(f"timelines?id=in.({','.join(ch)})&select=id,name") or []]
    return edited, names


def pin_plan(clips, takes):
    """{take_id: [clip_id, …]}: each unpinned block clip pinned to the take whose
    asset it plays. A clip playing an asset that is no take of its block (a
    placeholder, an imported file) is left alone. Pure."""
    by = {(t["block_id"], t["asset_id"]): t["id"] for t in takes if t.get("asset_id")}
    plan = {}
    for c in clips:
        if c.get("take_id") or not c.get("block_id"):
            continue
        tid = by.get((c["block_id"], c.get("asset_id")))
        if tid:
            plan.setdefault(tid, []).append(c["id"])
    return plan


def pin_episode_cuts(episode_id):
    """Pin every existing cut's unpinned block clips to the takes they play.
    -> (pinned, left) counts. Run before a pass activates its first take."""
    tls = [t["id"] for t in sb.get(f"timelines?episode_id=eq.{episode_id}&select=id") or []]
    if not tls:
        return 0, 0
    tracks = []
    for ch in _chunks(tls):
        tracks += sb.get(f"tracks?timeline_id=in.({','.join(ch)})&select=id") or []
    clips = []
    for ch in _chunks([t["id"] for t in tracks]):
        clips += _all(f"clips?track_id=in.({','.join(ch)})&block_id=not.is.null"
                      f"&take_id=is.null&select=id,block_id,asset_id,take_id")
    if not clips:
        return 0, 0
    takes = []
    for ch in _chunks({c["block_id"] for c in clips}):
        takes += _all(f"block_takes?block_id=in.({','.join(ch)})&select=id,block_id,asset_id")
    plan = pin_plan(clips, takes)
    pinned = 0
    for tid, ids in plan.items():
        for ch in _chunks(ids):
            sb.patch(f"clips?id=in.({','.join(ch)})&take_id=is.null", {"take_id": tid})
            pinned += len(ch)
    left = len(clips) - pinned
    log(f"episode cuts pinned: {pinned} clip(s) on {len(tls)} cut(s) now keep their take"
        + (f"; {left} play no take of their block and were left" if left else ""))
    return pinned, left
