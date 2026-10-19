"""Cue sheet jobs (COSTU-59) — the I/O around worker/cue_sheet.py.

Every decision lives in the pure module: what the sheet holds, which cues a
render pass queues, what placing them on a cut does, what the mix check
reports. This file reads the rows those functions need and writes back what
they decide, so a job here is one `sb` read per table and one write per row the
plan names — nothing is decided twice.

One job kind, `cue_sheet`, with `payload.op`:
  derive  {storyboard_id, timeline_id?}   build/refresh audio_meta.cue_sheet
  render  {storyboard_id, cue_ids?, kinds?, retry_failed?}   queue the renders
  place   {storyboard_id, timeline_id, cue_ids?, force?, duck?, detach_dialogue?,
           gate_babble?, follow_takes?}   gate_babble (default off) runs `gate` after;
          follow_takes (default off) repoints a detached dialogue clip at the take
          its picture plays now
  check   {storyboard_id, timeline_id}    the mix report (doubling, levels)
  gate    {storyboard_id, timeline_id, dry_run?}   dip each Dialogue-lane clip's
          stray speech, from its take review's babble windows (babble_gate.py)
  rescore_beds {storyboard_id, reasons?, block_ids?, activate?, review?, confirm?}
          a new MMAudio sound for dialogue-free takes flagged with unrequested
          music (or speech) — a dry run unless confirm (bed_replace.py);
          review:false skips the new take's own review (no reviewer there)

A rendered cue LANDS through `land()` — music_gen / sfx_gen / v2a_gen call it
when their `payload.target` names a `cue_id`, which is what keeps a cue render
from being mistaken for the storyboard's master track (`music._attach`).
"""
import os
import subprocess
import time

import babble_gate as BG
import bed_replace as BR
import cue_sheet as CS
import media
import resolve as R
import sb
from status import log


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _in(ids):
    return ",".join(str(i) for i in ids if i)


# ------------------------------------------------------------------ reads ---

def _story(sid):
    rows = sb.get(f"storyboards?id=eq.{sid}"
                  f"&select=id,episode_id,audio_asset_id,audio_meta,brief")
    if not rows:
        raise RuntimeError(f"storyboard {sid} not found")
    return rows[0]


def _project_id(story):
    ep = story.get("episode_id")
    if not ep:
        return None
    rows = sb.get(f"episodes?id=eq.{ep}&select=project_id")
    return (rows[0] if rows else {}).get("project_id")


def _plan_rows(story):
    sid = story["id"]
    scenes = sb.get(f"scenes?storyboard_id=eq.{sid}"
                    f"&select=id,idx,slug,duration_ms,environment_id,meta,scene_prompt"
                    f"&order=idx") or []
    beats = []
    ids = [s["id"] for s in scenes]
    if ids:
        beats = sb.get(f"beats?scene_id=in.({_in(ids)})"
                       f"&select=id,scene_id,idx,duration_ms,dialogue,sfx,meta"
                       f"&order=idx") or []
    by_scene = {}
    for b in beats:
        by_scene.setdefault(b["scene_id"], []).append(b)
    blocks = sb.get(f"generation_blocks?storyboard_id=eq.{sid}"
                    f"&select=id,idx,scene_ids,beat_ids,t_start_ms,t_end_ms,params,"
                    f"audio_mode,audio_refs,active_take_id&order=idx") or []
    return scenes, by_scene, blocks


def _spine_lines(sid):
    rows = sb.get(f"assets?meta->>kind=eq.dialogue_spine&meta->>storyboard_id=eq.{sid}"
                  f"&select=id,meta&order=created_at.desc&limit=1") or []
    return ((rows[0].get("meta") or {}).get("lines") if rows else None) or None


def build_ctx(story):
    """Everything `cue_sheet.derive` reads, from the live rows."""
    scenes, by_scene, blocks = _plan_rows(story)
    envs = {}
    env_ids = sorted({s["environment_id"] for s in scenes if s.get("environment_id")})
    if env_ids:
        for e in sb.get(f"bible_entries?id=in.({_in(env_ids)})&select=id,name,doc") or []:
            envs[e["id"]] = {"name": e.get("name"),
                             "sound": (e.get("doc") or {}).get("sound")}
    meta = story.get("audio_meta") or {}
    master = None
    if story.get("audio_asset_id"):
        master = {"asset_id": story["audio_asset_id"],
                  "locked": any(b.get("audio_mode") == "locked"
                                and ((b.get("params") or {}).get("locked_kind") or "music")
                                == "music" for b in blocks)}
    brief = story.get("brief") if isinstance(story.get("brief"), dict) else {}
    return {"scenes": scenes, "beats": by_scene, "score": meta.get("score") or {},
            "environments": envs, "soundscape": brief.get("soundscape"),
            "blocks": blocks, "master": master, "spine_lines": _spine_lines(story["id"])}


def build_cut(story, timeline_id):
    """Everything `placement_plan` / `check_mix` read about one cut."""
    tracks = sb.get(f"tracks?timeline_id=eq.{timeline_id}&order=idx") or []
    clips = []
    tids = [t["id"] for t in tracks]
    if tids:
        clips = sb.get(f"clips?track_id=in.({_in(tids)})") or []
    aids = sorted({c["asset_id"] for c in clips if c.get("asset_id")})
    assets = {}
    for i in range(0, len(aids), 80):
        for a in sb.get(f"assets?id=in.({_in(aids[i:i + 80])})"
                        f"&select=id,duration_ms,meta,kind") or []:
            assets[a["id"]] = a
    scenes, by_scene, blocks = _plan_rows(story)
    clock = CS.plan_clock(scenes, by_scene)
    take_ids = [b["active_take_id"] for b in blocks if b.get("active_take_id")]
    transcripts = {}
    if take_ids:
        for r in sb.get(f"take_reviews?take_id=in.({_in(take_ids)})"
                        f"&select=block_id,transcript&order=created_at.desc") or []:
            m = ((r.get("transcript") or {}).get("matches")) or []
            if r.get("block_id") and r["block_id"] not in transcripts and m:
                transcripts[r["block_id"]] = m
    pictures = CS.pictures_of(tracks, clips)
    speech = CS.dialogue_windows(pictures, blocks, clock, transcripts=transcripts,
                                 spine_lines=_spine_lines(story["id"]))
    return {"timeline_id": timeline_id,
            "tracks": tracks, "clips": clips, "assets": assets, "blocks": blocks,
            "speech": speech, "clock": clock, "pictures": pictures,
            "levels": _take_levels(pictures), "voice": _block_voice(blocks, by_scene)}


def _block_voice(blocks, by_scene):
    """{block_id: {speaks, offset}} — whether a block has any scripted line,
    and how its delivery moves the dialogue target (`CS.delivery_offset`).
    Placement levels a speaking block by its speech and a silent one as a bed."""
    beat_by_id = {b["id"]: b for bs in (by_scene or {}).values() for b in bs}
    out = {}
    for bl in blocks or []:
        lines = [d for bid in (bl.get("beat_ids") or [])
                 for d in ((beat_by_id.get(bid) or {}).get("dialogue") or [])
                 if isinstance(d, dict) and (d.get("line") or "").strip()]
        out[bl["id"]] = {"speaks": bool(lines), "offset": CS.delivery_offset(lines)}
    return out


def _take_levels(pictures):
    """{asset_id: {speech_lufs, integrated_lufs}} for the takes on the picture
    lane — keyed by ASSET, because a clip may play a pinned take that is not
    its block's active one, and the level that matters is the one it plays."""
    aids = sorted({p["asset_id"] for p in pictures if p.get("asset_id")})
    out = {}
    for i in range(0, len(aids), 80):
        takes = sb.get(f"block_takes?asset_id=in.({_in(aids[i:i + 80])})"
                       f"&select=id,asset_id") or []
        by_take = {t["id"]: t["asset_id"] for t in takes}
        if not by_take:
            continue
        for r in sb.get(f"take_reviews?take_id=in.({_in(list(by_take))})"
                        f"&select=take_id,metrics&order=created_at.desc") or []:
            a = by_take.get(r.get("take_id"))
            m = r.get("metrics") or {}
            if a and a not in out:
                out[a] = {"speech_lufs": m.get("speech_lufs"),
                          "integrated_lufs": m.get("integrated_lufs")}
    return out


# ----------------------------------------------------------------- writes ---

def _save_sheet(sid, sheet):
    """Merge the sheet into audio_meta — re-read first, so a master track or a
    score written meanwhile by another job is not overwritten."""
    rows = sb.get(f"storyboards?id=eq.{sid}&select=audio_meta") or [{}]
    meta = dict(rows[0].get("audio_meta") or {})
    meta["cue_sheet"] = sheet
    sb.patch(f"storyboards?id=eq.{sid}", {"audio_meta": meta})


def _cue(sheet, cue_id):
    for c in (sheet or {}).get("cues") or []:
        if c.get("id") == cue_id:
            return c
    return None


def measure_quiet(path, asset_ms=None):
    """A render's quiet stretches, measured the way placement reads them
    (`cue_sheet.audible_offset`) — ffmpeg silencedetect at QUIET_DB."""
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-af",
                        "silencedetect=n=%ddB:d=%.2f" % (CS.QUIET_DB, CS.QUIET_MIN_MS / 1000.0),
                        "-f", "null", "-"], capture_output=True, text=True, timeout=180)
    if r.returncode != 0:
        raise RuntimeError("silencedetect failed: " + (r.stderr or "")[-200:])
    return CS.quiet_spans(r.stderr, asset_ms)


def _measure_loudness(path, asset_id):
    """{lufs, tp, asset_id} of one cue render, or None. Placement seats a cue
    by `cue_sheet.cue_gain_db(cue, lufs)`, and until this existed it read a
    `provenance.lufs` nothing wrote — so every cue was placed against an
    ASSUMED -13 LUFS while the renders measured -18.0 on average (-27.6 to
    -11.6): each landed ~5 LU under its own target, one 14.6 LU under
    (audio-voice.md §4.2). The asset id rides along so a re-render is never
    levelled by the reading of the render it replaced (`cue_sheet.cue_lufs`)."""
    i, tp = media.loudness(path)
    if i is None or i <= -69.0:
        return None
    return {"lufs": round(i, 1), "tp": (round(tp, 1) if tp is not None else None),
            "asset_id": asset_id}


def land(target, asset, info, *, job_id=None, path=None):
    """A render made for a cue lands ON that cue — asset, measured length,
    status, and (given the local file) its quiet stretches. Returns True when
    the target named a cue (so the caller does NOT also treat the asset as a
    master track)."""
    cid, sid = (target or {}).get("cue_id"), (target or {}).get("storyboard_id")
    if not cid:
        return False
    if not sid:
        log(f"cue {cid}: no storyboard on the target — the render stays in the library")
        return True
    quiet = None
    loud = None
    if path:
        # measured BEFORE the sheet is read, so the read-modify-write stays short
        try:
            quiet = {"asset_id": asset["id"],
                     "spans": measure_quiet(path, (info or {}).get("duration_ms"))}
        except Exception as e:  # noqa: BLE001 — a measurement must not fail a render
            log(f"cue {cid}: could not measure the render's silences ({e}) — "
                f"placement measures it instead")
        loud = _measure_loudness(path, asset["id"])
    story = _story(sid)
    sheet = dict((story.get("audio_meta") or {}).get("cue_sheet") or {})
    cue = _cue(sheet, cid)
    if cue is None:
        log(f"cue {cid}: gone from the sheet — the render stays in the library")
        return True
    hist = list(cue.get("history") or [])
    if cue.get("asset_id") and cue.get("asset_id") != asset["id"]:
        hist.append({"asset_id": cue["asset_id"], "at": cue.get("rendered_at")})
    cue.update({"asset_id": asset["id"],
                "asset_ms": int((info or {}).get("duration_ms") or 0),
                "status": "rendered", "rendered_at": _now(), "job_id": job_id,
                "history": hist[-CS.HISTORY_KEEP:], "error": None})
    if quiet is not None:
        cue["quiet"] = quiet
    if loud is not None:
        cue["provenance"] = {**(cue.get("provenance") or {}), **loud}
    _save_sheet(sid, sheet)
    log(f"cue {cid}: rendered -> asset {asset['id']} "
        f"({cue['asset_ms'] / 1000:.1f}s"
        f"{', %d quiet stretch(es)' % len(quiet['spans']) if quiet and quiet['spans'] else ''})")
    return True


def fail(target, error, *, job_id=None):
    """A cue render that died marks its cue failed, with the reason."""
    cid, sid = (target or {}).get("cue_id"), (target or {}).get("storyboard_id")
    if not (cid and sid):
        return
    try:
        story = _story(sid)
        sheet = dict((story.get("audio_meta") or {}).get("cue_sheet") or {})
        cue = _cue(sheet, cid)
        if cue is not None:
            cue.update({"status": "failed", "error": str(error)[:300], "job_id": job_id})
            _save_sheet(sid, sheet)
    except Exception as e:  # noqa: BLE001 — a failure path must not raise anew
        log(f"cue {cid}: could not record the failure ({e})")


# ------------------------------------------------------------------- ops ----

def _derive(job, story, p):
    prev = (story.get("audio_meta") or {}).get("cue_sheet") or {}
    sheet = CS.derive(build_ctx(story), prev, now=_now())
    if p.get("timeline_id"):
        cut = build_cut(story, p["timeline_id"])
        sheet["cues"] = CS.resolve_edit(sheet.get("cues") or [], cut["pictures"],
                                        cut["blocks"])
    _save_sheet(story["id"], sheet)
    return {"summary": CS.summary(sheet)}


def _render(job, story, p):
    sheet = dict((story.get("audio_meta") or {}).get("cue_sheet") or {})
    if not sheet.get("cues"):
        raise RuntimeError("no cue sheet yet — run op 'derive' first")
    # A local-only backend (YuE2) renders on the desktop tier, where the user
    # downloaded the weights; anywhere else only under the recorded owner
    # override, which the job carries through to the asset's provenance.
    from handlers import music
    local_ok = R.TIER == "desktop"
    override = p.get("local_only_override")
    if override != music.LOCAL_ONLY_OVERRIDE:
        override = None
    plan = CS.render_plan(sheet, p.get("cue_ids"), p.get("kinds"),
                          retry_failed=bool(p.get("retry_failed")),
                          local_ok=local_ok or bool(override))
    pid = _project_id(story)
    queued, notes = [], []
    for t in plan["cues"]:
        cue = _cue(sheet, t["id"])
        row, note = CS.cue_job(sheet, cue, storyboard_id=story["id"], project_id=pid,
                               episode_id=story.get("episode_id"),
                               priority=int(p.get("priority") or 5),
                               local_ok=local_ok, override=override)
        if row is None:
            plan["skipped"].append({"id": t["id"], "why": note})
            continue
        if note:
            notes.append(f"{t['id']}: {note}")
        made = sb.insert("jobs", row)
        cue.update({"status": "queued", "job_id": made.get("id"), "error": None,
                    "attempts": int(cue.get("attempts") or 0) + 1})
        queued.append({"id": t["id"], "job_id": made.get("id"), "kind": row["kind"]})
    _save_sheet(story["id"], sheet)
    log(f"cue_sheet render: {len(queued)} queued, {len(plan['skipped'])} skipped "
        f"(~{plan['est_gpu_s'] / 60:.1f} GPU min estimated)")
    return {"queued": queued, "skipped": plan["skipped"], "notes": notes,
            "est_gpu_s": plan["est_gpu_s"]}


def _next_idx(tracks):
    return max([int(t.get("idx") or 0) for t in tracks] or [0]) + 1


def apply_placement(story, timeline_id, cut, sheet, plan):
    """Write a `placement_plan` to the cut. Lanes first (clips need their ids),
    then detaches, inserts, updates, automation; the sheet records every clip
    it made with the geometry it made it at, so the next run can tell a clip
    it may move from one a person moved."""
    lane_ids = {}                     # (role, slot) -> track id
    for t in cut["tracks"]:
        r = CS.lane_role(t, cut["clips"], cut["assets"])
        if r in CS.ROLES:
            n = sum(1 for k in lane_ids if k[0] == r)
            lane_ids[(r, n)] = t["id"]
    tracks = list(cut["tracks"])
    for ln in plan["lanes"]:
        key = (ln["role"], ln["slot"])
        if key in lane_ids:
            continue
        row = sb.insert("tracks", {"timeline_id": timeline_id, "kind": "audio",
                                   "name": ln["name"], "idx": _next_idx(tracks)})
        tracks.append(row)
        lane_ids[key] = row["id"]
    by_id = {c["id"]: c for c in cut["clips"]}
    dlane = lane_ids.get(("dialogue", 0))
    for pic_id in plan["detach"]:
        pic = by_id.get(pic_id)
        if not pic or not dlane:
            continue
        half = sb.insert("clips", {
            "track_id": dlane, "asset_id": pic.get("asset_id"),
            "t_start_ms": pic.get("t_start_ms"), "duration_ms": pic.get("duration_ms"),
            "in_ms": pic.get("in_ms") or 0, "out_ms": pic.get("out_ms"),
            "block_id": pic.get("block_id"),
            "gain_db": (plan.get("detach_gain") or {}).get(pic_id, 0.0),
            "label": f"{pic.get('label') or 'clip'} · audio", "linked_clip_id": pic_id})
        sb.patch(f"clips?id=eq.{pic_id}", {"audio_detached": True,
                                          "linked_clip_id": half["id"]})
    for r in plan.get("repoint") or []:
        sb.patch(f"clips?id=eq.{r['clip_id']}", r["patch"])
    made = 0
    for ins in plan["insert"]:
        tid = lane_ids.get((ins["role"], ins["slot"]))
        if not tid:
            continue
        clip = dict(ins["clip"], track_id=tid)
        row = sb.insert("clips", clip)
        cue = _cue(sheet, ins["id"])
        if cue is not None:
            CS.set_placement(cue, timeline_id, row["id"], CS._geom(row))
            cue["status"] = "placed"
        made += 1
    for up in plan["update"]:
        sb.patch(f"clips?id=eq.{up['clip_id']}", up["patch"])
        cue = _cue(sheet, up["id"])
        if cue is not None:
            merged = dict(by_id.get(up["clip_id"]) or {}, **up["patch"])
            CS.set_placement(cue, timeline_id, up["clip_id"], CS._geom(merged))
            cue["status"] = "placed"
    auto = dict((sheet.get("mix") or {}).get("auto") or {})
    for a in plan["automation"]:
        tid = a.get("track_id") or lane_ids.get((a["role"], a["slot"]))
        if not tid:
            continue
        under = lane_ids.get(("dialogue", 0)) if a.get("duck_under") == "dialogue" else None
        patch = {"automation": a["points"]}
        if under:
            patch["duck_under_track_id"] = under
        sb.patch(f"tracks?id=eq.{tid}", patch)
        auto[tid] = CS.points_sig(a["points"])
    sheet.setdefault("mix", {})["auto"] = auto
    if made or plan["update"] or plan["automation"] or plan["detach"] or plan.get("repoint"):
        sb.patch(f"timelines?id=eq.{timeline_id}", {"render_stale": True})
    _save_sheet(story["id"], sheet)
    return {"lanes": len(plan["lanes"]), "detached": len(plan["detach"]),
            "inserted": made, "updated": len(plan["update"]),
            "repointed": len(plan.get("repoint") or []),
            "automation": len(plan["automation"]), "kept": plan["keep"],
            "skipped": plan["skipped"], "notes": plan["notes"]}


def backfill_quiet(sheet):
    """Measure the rendered music cues that landed with no `quiet` — or no
    LOUDNESS — for their current render: before either measurement existed, or
    measured on an older render. One download each, and a failure places the
    cue unmeasured."""
    todo = [c for c in sheet.get("cues") or [] if c.get("kind") == "music"
            and c.get("asset_id")
            and (CS.cue_quiet(c) is None or CS.cue_lufs(c) is None)]
    if not todo:
        return 0
    rows = {}
    ids = sorted({c["asset_id"] for c in todo})
    for i in range(0, len(ids), 80):
        for a in sb.get(f"assets?id=in.({_in(ids[i:i + 80])})"
                        f"&select=id,b2_key,duration_ms") or []:
            rows[a["id"]] = a
    n = 0
    for c in todo:
        a = rows.get(c["asset_id"]) or {}
        if not a.get("b2_key"):
            continue
        local = "/tmp/cuequiet_%s%s" % (c["asset_id"], os.path.splitext(a["b2_key"])[1] or ".mp3")
        try:
            media.b2_get(a["b2_key"], local)
            if CS.cue_quiet(c) is None:
                c["quiet"] = {"asset_id": c["asset_id"],
                              "spans": measure_quiet(local, a.get("duration_ms"))}
            if CS.cue_lufs(c) is None:
                loud = _measure_loudness(local, c["asset_id"])
                if loud is not None:
                    c["provenance"] = {**(c.get("provenance") or {}), **loud}
            n += 1
        except Exception as e:  # noqa: BLE001 — placement goes ahead unmeasured
            log(f"cue {c.get('id')}: could not measure its render's silences ({e})")
        finally:
            try:
                os.remove(local)
            except OSError:
                pass
    return n


def _place(job, story, p):
    tl = p.get("timeline_id")
    if not tl:
        raise RuntimeError("place needs a timeline_id")
    sheet = dict((story.get("audio_meta") or {}).get("cue_sheet") or {})
    if not sheet.get("cues"):
        raise RuntimeError("no cue sheet yet — run op 'derive' first")
    measured = backfill_quiet(sheet)
    if measured:
        log(f"cue_sheet place: measured the silences/loudness of {measured} earlier render(s)")
    cut = build_cut(story, tl)
    sheet["cues"] = CS.resolve_edit(sheet["cues"], cut["pictures"], cut["blocks"])
    opts = {k: p[k] for k in ("force", "duck", "detach_dialogue", "cue_ids", "follow_takes")
            if k in p}
    plan = CS.placement_plan(sheet, cut, opts)
    out = apply_placement(story, tl, cut, sheet, plan)
    log(f"cue_sheet place: {out['inserted']} inserted, {out['updated']} updated, "
        f"{out['automation']} lane(s) ducked, {len(out['kept'])} kept by hand, "
        f"{len(out['skipped'])} skipped")
    # THE BABBLE GATE RIDES ON PLACEMENT ONLY WHEN ASKED (the job's
    # `gate_babble`, or `mix.gate_babble` on the sheet): it changes what the
    # Dialogue lane plays, and its boundary rules are unmeasured on a real cut.
    if p.get("gate_babble") or (sheet.get("mix") or {}).get("gate_babble"):
        out["gate"] = _gate_cut(story, tl, sheet, dry_run=False)
    return out


# ------------------------------------------------------------ babble gate ---

def _take_gates(asset_ids):
    """{asset_id: {spans_ms, gate_db, fade_ms, words}} from the newest review
    of the take each asset IS — the dip windows `reviewer/babble.py` measured
    on that take's own clock. An asset whose review measured nothing, or
    found nothing to dip, is absent."""
    out = {}
    ids = sorted({a for a in asset_ids if a})
    for i in range(0, len(ids), 80):
        takes = sb.get(f"block_takes?asset_id=in.({_in(ids[i:i + 80])})"
                       f"&select=id,asset_id") or []
        by_take = {t["id"]: t["asset_id"] for t in takes}
        if not by_take:
            continue
        seen = set()
        for r in sb.get(f"take_reviews?take_id=in.({_in(list(by_take))})"
                        f"&select=take_id,metrics&order=created_at.desc") or []:
            a = by_take.get(r.get("take_id"))
            if not a or a in seen:
                continue
            seen.add(a)
            bab = (r.get("metrics") or {}).get("babble") or {}
            if bab.get("judged") and bab.get("spans_ms"):
                out[a] = {"spans_ms": bab["spans_ms"],
                          "gate_db": bab.get("gate_db", -24.0),
                          "fade_ms": bab.get("fade_ms", 80),
                          "words": " ".join(w.get("w", "") for w in bab.get("gated") or [])[:120]}
    return out


def apply_gate(story, timeline_id, sheet, gplan):
    """Write a `babble_gate.plan`: the first piece onto the clip itself (it
    keeps its row, its link to the picture and its effects), the rest as new
    clips on the same lane, and the split recorded on the sheet so the next
    run never cuts it twice."""
    rec = sheet.setdefault("mix", {}).setdefault("gate", {}).setdefault(timeline_id, {})
    by_id = {s["clip_id"]: s for s in gplan["split"]}
    rows = {}
    ids = list(by_id)
    for i in range(0, len(ids), 80):
        for c in sb.get(f"clips?id=in.({_in(ids[i:i + 80])})") or []:
            rows[c["id"]] = c
    made = split = 0
    for cid, s in by_id.items():
        clip = rows.get(cid)
        if not clip:
            continue
        first, rest = s["pieces"][0], s["pieces"][1:]
        sb.patch(f"clips?id=eq.{cid}", {k: first[k] for k in BG.PIECE_KEYS})
        pieces = [cid]
        label = clip.get("label") or "audio"
        for n, piece in enumerate(rest, 2):
            row = sb.insert("clips", {
                "track_id": clip["track_id"], "asset_id": clip["asset_id"],
                "block_id": clip.get("block_id"), "audio_fx": clip.get("audio_fx") or [],
                "label": f"{label} · {'gated' if piece['gated'] else 'part'} {n}",
                **{k: piece[k] for k in BG.PIECE_KEYS}})
            pieces.append(row["id"])
            made += 1
        rec[cid] = {"asset_id": s["asset_id"], "sig": s["sig"], "pieces": pieces,
                    "at": _now()}
        split += 1
    if split:
        sb.patch(f"timelines?id=eq.{timeline_id}", {"render_stale": True})
    _save_sheet(story["id"], sheet)
    return {"split": split, "inserted": made}


def _gate_cut(story, timeline_id, sheet, *, dry_run):
    cut = build_cut(story, timeline_id)
    gates = _take_gates(c.get("asset_id") for c in cut["clips"])
    rec = ((sheet.get("mix") or {}).get("gate") or {}).get(timeline_id) or {}
    gplan = BG.plan(cut, gates, rec)
    summary = {"split": [{"clip_id": s["clip_id"], "words": s["words"],
                          "dips": sum(1 for p in s["pieces"] if p["gated"])}
                         for s in gplan["split"]],
               "skipped": gplan["skipped"], "notes": gplan["notes"]}
    if dry_run or not gplan["split"]:
        return {**summary, "applied": False}
    wrote = apply_gate(story, timeline_id, sheet, gplan)
    log(f"cue_sheet gate: {wrote['split']} dialogue clip(s) split, "
        f"{wrote['inserted']} piece(s) added")
    return {**summary, **wrote, "applied": True}


def _gate(job, story, p):
    tl = p.get("timeline_id")
    if not tl:
        raise RuntimeError("gate needs a timeline_id")
    sheet = dict((story.get("audio_meta") or {}).get("cue_sheet") or {})
    return _gate_cut(story, tl, sheet, dry_run=bool(p.get("dry_run")))


# ------------------------------------------------------- re-scoring beds ---

def _rescore_beds(job, story, p):
    """Give the storyboard's flagged dialogue-free takes a new sound
    (bed_replace.py): a DRY RUN unless `confirm`, because each block is its
    own GPU render. `reasons` defaults to ["music"]; "speech" is opt-in."""
    _scenes, by_scene, blocks = _plan_rows(story)
    speaks = {k: v["speaks"] for k, v in _block_voice(blocks, by_scene).items()}
    tids = [b["active_take_id"] for b in blocks if b.get("active_take_id")]
    takes, reviews = {}, {}
    for i in range(0, len(tids), 80):
        chunk = _in(tids[i:i + 80])
        for t in sb.get(f"block_takes?id=in.({chunk})&select=id,asset_id,kind") or []:
            takes[t["id"]] = t
        for r in sb.get(f"take_reviews?take_id=in.({chunk})&select=take_id,issues"
                        f"&order=created_at.desc") or []:
            reviews.setdefault(r.get("take_id"), r)
    todo, skipped = BR.candidates(blocks, speaks=speaks, takes=takes, reviews=reviews,
                                  reasons=p.get("reasons") or ["music"],
                                  block_ids=p.get("block_ids"))
    listed = [{"block": c["block"], "block_id": c["block_id"], "reasons": c["reasons"]}
              for c in todo]
    if not todo:
        return {"would_rescore": [], "skipped": skipped,
                "note": "no dialogue-free take is flagged for re-scoring"}
    if p.get("confirm") is not True:
        return {"would_rescore": listed, "skipped": skipped, "confirm_required": True,
                "note": f"{len(todo)} block(s), each its own GPU render (MMAudio) — run the "
                        f"op again with confirm:true to queue them"}
    compiled = {}
    ids = [c["block_id"] for c in todo]
    for i in range(0, len(ids), 80):
        for b in sb.get(f"generation_blocks?id=in.({_in(ids[i:i + 80])})"
                        f"&select=id,compiled_prompt") or []:
            compiled[b["id"]] = b.get("compiled_prompt")
    pid = _project_id(story)
    queued = []
    for c in todo:
        row = BR.job_row(c, prompt=BR.prompt_of(compiled.get(c["block_id"])),
                         project_id=pid, episode_id=story.get("episode_id"),
                         priority=int(p.get("priority") or 5),
                         activate=p.get("activate") or "review",
                         review=p.get("review") is not False)
        made = sb.insert("jobs", row)
        queued.append({**listed[len(queued)], "job_id": made.get("id")})
    log(f"cue_sheet rescore_beds: {len(queued)} block(s) queued, {len(skipped)} skipped")
    return {"queued": queued, "skipped": skipped,
            "note": ("each lands as a " + ("new ACTIVE take" if p.get("activate") == "replace"
                                           else "PENDING take (compare, then activate it)")
                     + " with a review of its own; then place the cues again with "
                       "follow_takes so the Dialogue lane plays the new sound")}


def _check(job, story, p):
    tl = p.get("timeline_id")
    if not tl:
        raise RuntimeError("check needs a timeline_id")
    sheet = (story.get("audio_meta") or {}).get("cue_sheet") or {}
    cut = build_cut(story, tl)
    return CS.check_mix(sheet, cut, master=story.get("audio_asset_id"))


OPS = {"derive": _derive, "render": _render, "place": _place, "check": _check,
       "gate": _gate, "rescore_beds": _rescore_beds}


def handle_cue_sheet(job):
    p = job.get("payload") or {}
    op = p.get("op") or "derive"
    if op not in OPS:
        raise RuntimeError(f"unknown cue_sheet op {op!r} — have {', '.join(OPS)}")
    sid = p.get("storyboard_id")
    if not sid:
        raise RuntimeError("cue_sheet needs a storyboard_id")
    result = OPS[op](job, _story(sid), p)
    sb.job_patch(job["id"], {"status": "done", "progress": 1.0,
                             "payload": {**p, "result": result}})
    log(f"JOB DONE cue_sheet {op}")
