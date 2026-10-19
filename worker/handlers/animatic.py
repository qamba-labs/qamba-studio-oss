"""`animatic_render` — the whole storyboard as a timed, voiced, captioned
preview, rendered with ffmpeg alone (cpu lane; `plan_cli.KINDS` too, so the
desktop's bundled Python runs it with the pod stopped).

The plan, the captions and every ffmpeg argument list are `animatic.py`'s and
are pure; this module is the I/O around them:

  1. TIMING — the same measured-dialogue refit `launch_render` runs before it
     packs blocks, applied IN MEMORY (`persist=False`). The animatic previews
     the timing the render will actually use, and because that growth is
     deterministic, the dialogue spine it builds is the one the launch will
     find by content hash and reuse — no second recording.
  2. PICTURES — each beat's still, else its panel, else the scene location's
     master plate, else a card with the slug and the action.
  3. SOUND — `dialogue_spine.build_for_storyboard`, recorded on whichever
     engine each character is CAST on (ElevenLabs, Breeze, Qwen3-TTS — every
     row of `voice_engines.ENGINES`; `dialogue_synth` decides, not this file).
     A line already recorded needs no engine at all: clips and the spine are
     content-addressed. When it cannot run (an uncast speaker, a character cast
     on an engine this box cannot reach) the animatic is SILENT and says why —
     naming the speaker and the engine's own reason — in the job note and on
     the asset: a preview that quietly dropped its voices would read as a
     pacing problem. A music video's master track IS the
     programme (the spine never runs there). A film's score
     (`storyboards.audio_asset_id`) goes UNDER, by `score_mix`'s own measured
     level rule and cue envelope.
  4. CAPTIONS — SRT + WebVTT from the spine's own spans, registered beside the
     MP4. Burned in only when this ffmpeg has the `subtitles` filter (libass);
     Homebrew's does not, the pod's usually does — asked, never assumed.
"""
import concurrent.futures
import os
import shutil
import subprocess
import tempfile
import threading
import time

import sb
import media
from status import log

import animatic as A

#: Concurrent ffmpeg processes for the segments. The cpu lane shares the box
#: with the pod's other pools, so this stays modest.
WORKERS = max(1, min(3, (os.cpu_count() or 2) // 2))


def resolve(kind):
    return {"animatic_render": handle_animatic_render}[kind]


def _chunks(xs, n):
    xs = list(xs)
    for i in range(0, len(xs), n):
        yield xs[i:i + n]


def _assets(ids):
    """{id: row} for every id, 60 per request (an `in.()` list rides the URL)."""
    out = {}
    for part in _chunks(sorted({i for i in ids if i}), 60):
        for r in sb.get(f"assets?id=in.({','.join(part)})"
                        f"&select=id,kind,b2_key,content_type,deleted_at,width,height"):
            out[r["id"]] = r
    return out


def _plates(env_ids):
    """{environment_id: asset row} — the MASTER plate (slot < 90 — archived
    rows are withdrawn), else any non-grid plate. A coverage sheet is a GRID of
    views and would show on screen as one; it is never the fallback."""
    out = {}
    for env in sorted({e for e in env_ids if e}):
        rows = sb.get(f"bible_assets?entry_id=eq.{env}&role=eq.master"
                      f"&slot=lt.90&order=slot&limit=1")
        if not rows:
            rows = [r for r in sb.get(f"bible_assets?entry_id=eq.{env}&slot=lt.90"
                                      f"&order=slot&select=asset_id,role")
                    if r.get("role") != "coverage"][:1]
        if rows:
            a = sb.asset_by_id(rows[0]["asset_id"])
            if a:
                out[env] = a
    return out


def ffmpeg_has_filter(name):
    try:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-filters"],
                           capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return any(len(ln.split()) > 1 and ln.split()[1] == name
               for ln in r.stdout.splitlines())


class _Cancel:
    """A cancel check the segment pool can share: one DB read per 5s, not one
    per ffmpeg process per second."""

    def __init__(self, jid):
        self.jid, self.at, self.hit = jid, 0.0, False
        self.lock = threading.Lock()

    def __call__(self):
        with self.lock:
            if not self.hit and time.time() - self.at > 5:
                self.at = time.time()
                try:
                    self.hit = sb.cancel_requested(self.jid)
                except Exception:  # noqa: BLE001 — a blip is not a cancel
                    pass
            return self.hit


def _audio(jid, tmp, story, project, scenes, scene_beats, ep, plan, cancel):
    """(wav path, source, note, spine lines, score note).

    `source` is "spine" | "master" | "silent"; `note` says why when it is not
    what was wanted."""
    total_ms = plan["total_ms"]
    T = f"{total_ms / 1000.0:.3f}"
    out = os.path.join(tmp, "audio.wav")
    locked = bool(story.get("audio_asset_id")) and project.get("medium") == "music_video"

    if locked:
        a = sb.asset_by_id(story["audio_asset_id"])
        if a and a.get("b2_key"):
            src = os.path.join(tmp, "master" + (os.path.splitext(a["b2_key"])[1] or ".mp3"))
            media.b2_get(a["b2_key"], src)
            media.run_ff(["-i", src, "-af",
                          f"apad=whole_dur={T},atrim=0:{T},aresample=48000",
                          "-ac", "2", out], "animatic master", cancel)
            return out, "master", None, [], None
        locked = False

    spine, note = None, None
    import dialogue_spine as DSP
    try:
        spine = DSP.build_for_storyboard(scenes, scene_beats, story, ep, ep["project_id"])
        if spine is None:
            note = "no dialogue in this storyboard"
    except Exception as e:      # noqa: BLE001 — a preview renders silent rather than not at all
        # The reason IS the note: `dialogue_synth` names the speaker and the
        # engine ("Priya is cast on qwen, which cannot record here — …"), and
        # the job note already reads `SILENT (…)`, so a prefix saying "no
        # recorded dialogue" would only push the actionable half out of the
        # 200 characters a progress note gets.
        note = (str(e).strip() or e.__class__.__name__)[:300]
        log(f"animatic: rendering SILENT — no recorded dialogue: {note}")

    programme = None
    if spine:
        sa = sb.asset_by_id(spine["asset_id"])
        programme = os.path.join(tmp, "spine.wav")
        media.b2_get(sa["b2_key"], programme)

    score_path, score_note = None, None
    aid = story.get("audio_asset_id")
    if aid:
        score_path, score_note = _score_input(tmp, story, scenes, plan, aid)

    if score_path:
        import score_mix as SM
        from_prog = programme or os.path.join(tmp, "silence.wav")
        if not programme:
            media.run_ff(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
                          "-t", T, from_prog], "animatic silence", cancel)
        gain = _bed_gain(score_path, programme)
        if gain is None:
            score_note = {**{k: v for k, v in score_note.items() if k != "points"},
                          "skipped": "loudness unmeasurable"}
            log("animatic: score loudness unmeasurable — declining to guess a level")
        else:
            fc = SM.filter_complex(score_note["points"], gain, cut_ms=total_ms,
                                   score_ms=score_note["score_ms"],
                                   has_programme=bool(programme))
            media.run_ff(["-i", from_prog, "-i", score_path, "-filter_complex", fc,
                          "-map", "[aout]", "-t", T, "-ar", "48000", "-ac", "2", out],
                         "animatic score", cancel)
            score_note = {k: v for k, v in score_note.items() if k != "points"}
            score_note["bed_gain_db"] = round(gain, 2)
            return out, ("spine" if spine else "silent"), note, \
                (spine or {}).get("lines") or [], score_note

    if programme:
        media.run_ff(["-i", programme, "-af",
                      f"apad=whole_dur={T},atrim=0:{T},aresample=48000",
                      "-ac", "2", out], "animatic dialogue", cancel)
        return out, "spine", None, spine.get("lines") or [], score_note
    media.run_ff(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", T, out],
                 "animatic silence", cancel)
    return out, "silent", note, [], score_note


def _score_input(tmp, story, scenes, plan, aid):
    """(local score path, note) or (None, note) — `score_mix`'s cue envelope,
    one span per SCENE on the animatic's own clock."""
    import score_mix as SM
    cues = (((story.get("audio_meta") or {}).get("score") or {}).get("cues")) or []
    slug_by_id = {s["id"]: s.get("slug") for s in scenes}
    spans_src = [{"scene_ids": [sc["scene_id"]], "t_start_ms": sc["t0_ms"],
                  "t_end_ms": sc["t0_ms"] + sc["duration_ms"]} for sc in plan["scenes"]]
    points = SM.envelope_points(SM.cue_spans(spans_src, slug_by_id, cues))
    if SM.all_silent(points):
        return None, {"asset_id": aid, "skipped": "every cue is silence"}
    a = sb.asset_by_id(aid)
    if not a or not a.get("b2_key"):
        return None, {"asset_id": aid, "skipped": "the score asset is gone"}
    path = os.path.join(tmp, "score" + (os.path.splitext(a["b2_key"])[1] or ".mp3"))
    try:
        media.b2_get(a["b2_key"], path)
    except Exception as e:  # noqa: BLE001
        return None, {"asset_id": aid, "skipped": f"could not fetch ({str(e)[:120]})"}
    score_ms = int((media.probe(path) or {}).get("duration_ms") or a.get("duration_ms") or 0)
    return path, {"asset_id": aid, "points": points, "score_ms": score_ms,
                  "cues": len(cues)}


def _bed_gain(score_path, programme):
    import score_mix as SM
    try:
        from reviewer.audioqa import _run as ff_stderr
    except ImportError:          # the open build carries no reviewer
        return None
    prog = SM.measure_lufs(programme, ff_stderr) if programme else -16.0
    return SM.bed_gain_db(SM.measure_lufs(score_path, ff_stderr), prog)


def handle_animatic_render(job):
    jid = job["id"]
    p = job.get("payload") or {}
    sid = p["storyboard_id"]
    t_start = time.time()
    boards = sb.get(f"storyboards?id=eq.{sid}")
    if not boards:
        raise ValueError(f"storyboard {sid} does not exist (or is not yours to read)")
    story = boards[0]
    ep = sb.get(f"episodes?id=eq.{story['episode_id']}&select=id,code,project_id")[0]
    project = (sb.get(f"projects?id=eq.{ep['project_id']}&select=id,medium") or [{}])[0]
    scenes = sb.get(f"scenes?storyboard_id=eq.{sid}&order=idx")
    if not scenes:
        raise ValueError("this storyboard has no scenes to preview")
    scene_beats = {s["id"]: sb.get(f"beats?scene_id=eq.{s['id']}&order=idx") for s in scenes}
    if not any(scene_beats.values()):
        raise ValueError("this storyboard has no shots to preview")
    width = int(p.get("width") or A.WIDTH) // 2 * 2
    height = int(p.get("height") or A.HEIGHT) // 2 * 2
    fps = A.FPS
    cancel = _Cancel(jid)

    # 1. timing — see the module docstring.
    refit = None
    locked = bool(story.get("audio_asset_id")) and project.get("medium") == "music_video"
    beats_ms = (story.get("audio_meta") or {}).get("beats_ms")
    if p.get("refit", True) and not (beats_ms or locked):
        from handlers.blocks import _refit_measured_beats
        grown, touched, unmeasured = _refit_measured_beats(
            scenes, scene_beats, ep["project_id"], jid=jid, persist=False)
        refit = {"grown_ms": grown, "shots": touched, "unmeasured": len(unmeasured)}

    # 2. pictures
    sb.job_progress(jid, 0.08, note="gathering pictures")
    ids = [(b.get("meta") or {}).get(k) for bl in scene_beats.values() for b in bl
           for k in ("still_asset_id", "panel_asset_id")]
    assets = _assets(ids)
    plates = _plates([s.get("environment_id") for s in scenes])
    plan = A.animatic_plan(scenes, scene_beats, assets, plates, fps=fps)
    log(f"animatic {sid[:8]}: {len(plan['segments'])} shots, "
        f"{A.fmt_clock(plan['total_ms'])}, {len(plan['missing_visuals'])} without a picture")

    tmp = tempfile.mkdtemp(prefix=f"animatic_{jid[:8]}_")
    try:
        # 3. sound (before the picture: it is the part that can fail loudly)
        sb.job_progress(jid, 0.12, note="dialogue")
        wav, audio_src, audio_note, lines, score_note = _audio(
            jid, tmp, story, project, scenes, scene_beats, ep, plan, cancel)

        # 4. the picture, one segment per beat
        sources = {}
        for seg in plan["segments"]:
            v = seg["visual"]
            if v["asset_id"] and v["asset_id"] not in sources:
                ext = os.path.splitext(v["b2_key"])[1] or ".png"
                sources[v["asset_id"]] = (v["b2_key"], os.path.join(tmp, f"src_{v['asset_id']}{ext}"))
        with concurrent.futures.ThreadPoolExecutor(WORKERS) as pool:
            list(pool.map(lambda kv: media.b2_get(kv[0], kv[1]), sources.values()))

        work = []
        for i, seg in enumerate(plan["segments"]):
            if seg["frames"] <= 0:
                continue
            out = os.path.join(tmp, f"seg_{i:05d}.mp4")
            if seg["visual"]["asset_id"]:
                args = A.segment_args(sources[seg["visual"]["asset_id"]][1], out,
                                      frames=seg["frames"], motion=seg["motion"],
                                      width=width, height=height, fps=fps)
            else:
                card = os.path.join(tmp, f"card_{i:05d}.png")
                if A.draw_card(card, seg["card"]["title"], seg["card"]["text"],
                               width=width, height=height):
                    args = A.segment_args(card, out, frames=seg["frames"], motion="hold",
                                          width=width, height=height, fps=fps)
                else:
                    args = A.blank_args(out, frames=seg["frames"], width=width,
                                        height=height, fps=fps)
            work.append((out, args, seg["ref"]))

        done, last = [0], [0.0]
        lock = threading.Lock()

        def run(item):
            out, args, ref = item
            if cancel():
                raise InterruptedError("canceled")
            media.run_ff(args, f"animatic {ref}", cancel)
            with lock:
                done[0] += 1
                if time.time() - last[0] > 3:
                    last[0] = time.time()
                    sb.job_progress(jid, 0.2 + 0.65 * done[0] / max(1, len(work)),
                                    note=f"pictures {done[0]}/{len(work)}")
            return out

        with concurrent.futures.ThreadPoolExecutor(WORKERS) as pool:
            paths = list(pool.map(run, work))

        # 5. captions
        cues = A.caption_cues(lines) if lines else A.planned_cues(plan)
        cap_mode = (p.get("captions") or "auto").lower()
        captions = {"source": ("spine" if lines else "plan") if cues else "none",
                    "cues": len(cues), "burned": False}
        if cues and cap_mode != "off":
            with open(os.path.join(tmp, "captions.srt"), "w", encoding="utf-8") as f:
                f.write(A.srt(cues))
            with open(os.path.join(tmp, "captions.vtt"), "w", encoding="utf-8") as f:
                f.write(A.vtt(cues))
        burn = (cues and cap_mode in ("auto", "burn") and ffmpeg_has_filter("subtitles"))
        if cap_mode == "burn" and not burn and cues:
            captions["burn_unavailable"] = "this ffmpeg has no `subtitles` filter (libass)"
            log("animatic: burn-in asked for, but this ffmpeg has no subtitles filter "
                "— sidecar captions only")

        # 6. mux
        sb.job_progress(jid, 0.88, note="assembling")
        with open(os.path.join(tmp, "list.txt"), "w", encoding="utf-8") as f:
            f.write(A.concat_list([os.path.basename(x) for x in paths]))
        # cwd=tmp: every name in the mux is a basename, so the temp path — a
        # Windows drive colon, a quote in a user name — never reaches a
        # filtergraph (`subtitles=`) or the concat list.
        media.run_ff(A.mux_args(plan["total_ms"], burn=bool(burn),
                                audio_name=os.path.basename(wav)),
                     "animatic mux", cancel, cwd=tmp)
        captions["burned"] = bool(burn)
        mp4 = os.path.join(tmp, "animatic.mp4")

        # 7. publish
        sb.job_progress(jid, 0.95, note="upload")
        key = f"renders/{ep['code']}/animatic_{jid}"
        media.b2_put(mp4, key + ".mp4", content_type="video/mp4", ai="composite")
        info = media.probe(mp4)
        compact = [{"beat_id": s["beat_id"], "ref": s["ref"], "t0_ms": s["t0_ms"],
                    "duration_ms": s["duration_ms"], "visual": s["visual"]["kind"],
                    "asset_id": s["visual"]["asset_id"]} for s in plan["segments"]]
        meta = {"kind": "animatic", "storyboard_id": sid, "total_ms": plan["total_ms"],
                "fps": fps, "size": [width, height], "segments": compact,
                "scenes": plan["scenes"], "missing_visuals": plan["missing_visuals"],
                "audio": audio_src, **({"audio_note": audio_note} if audio_note else {}),
                **({"score": score_note} if score_note else {}),
                **({"refit": refit} if refit else {}), "captions": captions}
        asset = sb.register_asset(
            key + ".mp4", "render", project_id=ep["project_id"], content_type="video/mp4",
            bytes_=info.get("bytes"), width=info.get("width"), height=info.get("height"),
            duration_ms=info.get("duration_ms"), fps=info.get("fps"),
            source_job_id=jid, origin="derived", meta=meta, tags=["render", "animatic"])
        if cues and cap_mode != "off":
            for ext, ct in (("srt", "application/x-subrip"), ("vtt", "text/vtt")):
                src = os.path.join(tmp, f"captions.{ext}")
                media.b2_put(src, f"{key}.{ext}", content_type=ct)
                row = sb.register_asset(
                    f"{key}.{ext}", "file", project_id=ep["project_id"], content_type=ct,
                    bytes_=os.path.getsize(src), source_job_id=jid, origin="derived",
                    meta={"kind": "captions", "storyboard_id": sid,
                          "animatic_asset_id": asset["id"], "format": ext,
                          "source": captions["source"], "cues": len(cues)},
                    tags=["animatic", "captions"])
                captions[f"{ext}_asset_id"] = row["id"]
            sb.patch(f"assets?id=eq.{asset['id']}", {"meta": {**meta, "captions": captions}})

        wall = time.time() - t_start
        missing = len(plan["missing_visuals"])
        note = (f"animatic {A.fmt_clock(plan['total_ms'])} · {len(plan['segments'])} shots · "
                + ("voiced" if audio_src == "spine" else
                   "master track" if audio_src == "master" else f"SILENT ({audio_note})")
                + (f" · {missing} without a picture" if missing else "")
                + f" · {wall:.0f}s")
        sb.job_done(jid, output_asset_id=asset["id"], progress_note=note[:200])
        log(f"JOB DONE animatic_render -> {key}.mp4 ({info.get('duration_ms')}ms, "
            f"{info.get('bytes')} bytes, {wall:.1f}s wall, audio={audio_src}, "
            f"captions={captions['source']}{' burned' if captions['burned'] else ''})")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
