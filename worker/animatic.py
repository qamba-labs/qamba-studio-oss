"""The animatic — a storyboard as a timed, voiced, captioned preview, on the CPU.

WHY. A twenty-minute episode is hours of H3 at $3.36/hr, and until now the
only way to WATCH the plan was to render it: the storyboard page shows panels
one scene at a time, with no timing and no sound. Every input a preview needs
already exists — a panel per beat, beat durations on the plan's own clock, and
`dialogue_spine.build_for_storyboard`, which records the whole storyboard's
dialogue as one track with each line's absolute span. This module turns those
into a plan; `handlers/animatic.py` renders it with ffmpeg and nothing else.

Adapted from OpenSlop's core format (stills + motion + voice + captions on a
derived timeline — COSTU-41). No OpenSlop code: its renderer is Remotion, which
the AGPL open build cannot carry.

THIS MODULE IS PURE (json/math/os/re/textwrap only), so the plan, the captions
and every ffmpeg argument list are testable without a database or a binary —
and it runs unchanged in the desktop's bundled Python, which carries
`requests` and nothing else.

Three rules the plan keeps, each silent when broken:

  * BEATS ARE ORDERED BY (scene idx, beat idx), never by a block's `beat_ids`.
    That is the planner's own clock (`plan_blocks`, `dialogue_spine._runs`);
    `beat_ids` is a block's membership list and is not guaranteed to be in
    story order. Walking the wrong order puts a line's caption under the wrong
    picture while every duration still sums correctly.
  * SEGMENT DURATIONS SUM EXACTLY TO THE BEATS'. One segment per beat, each the
    beat's own `duration_ms`, so the animatic's clock IS the storyboard's —
    which is also what the spine's absolute spans are measured on.
  * FRAMES ARE ALLOCATED CUMULATIVELY. Each segment ends on the frame nearest
    its END time on the whole clock rather than rounding its own length, so
    rounding never accumulates: the picture is within half a frame of the plan
    at every cut, and at the end.
"""
import os
import re
import textwrap

FPS = 24
WIDTH, HEIGHT = 1280, 720
#: How far a Ken Burns move travels across one segment (1.0 -> 1.08). Enough to
#: read as movement on a still, small enough not to crop a panel's framing.
MOTION_ZOOM = 0.08
#: Refs count from one — `director_tools.REF_BASE`, restated rather than
#: imported because that module pulls the database client in at import.
REF_BASE = 1

VISUAL_KINDS = ("still", "panel", "plate", "card")


def scene_ref(idx):
    return f"S{int(idx) + REF_BASE}"


def shot_ref(idx):
    return f"b{int(idx) + REF_BASE}"


# ------------------------------------------------------------------ plan ---
def ordered_beats(scenes, scene_beats):
    """[(scene, beat)] in story order — (scene idx, beat idx), nothing else."""
    out = []
    for s in sorted(scenes, key=lambda x: int(x.get("idx") or 0)):
        beats = scene_beats.get(s["id"]) or []
        for b in sorted(beats, key=lambda x: int(x.get("idx") or 0)):
            out.append((s, b))
    return out


def usable_image(asset):
    """Is this asset row a picture ffmpeg can open and nobody has binned?"""
    if not asset or not asset.get("b2_key") or asset.get("deleted_at"):
        return False
    kind = asset.get("kind")
    if kind in ("image", "frame"):
        return True
    ct = str(asset.get("content_type") or "")
    if ct.startswith("image/"):
        return True
    return bool(re.search(r"\.(png|jpe?g|webp)$", asset["b2_key"], re.I))


def visual_for(scene, beat, assets, plates):
    """(kind, asset row or None) — the picture a beat is shown as.

    The chain is the ref plan's own precedence and then two fallbacks:
    a user's still (`still_asset_id`) outranks the drawn panel
    (`panel_asset_id`) — `panelSpec.beatImageId` — then the scene's location
    MASTER plate, then a card carrying the slug and the action. A missing or
    binned asset falls through rather than stopping the render: the animatic
    exists to show what the plan is, and one absent picture is information,
    not a failure.
    """
    meta = beat.get("meta") or {}
    for kind, key in (("still", "still_asset_id"), ("panel", "panel_asset_id")):
        a = assets.get(meta.get(key)) if meta.get(key) else None
        if usable_image(a):
            return kind, a
    env = scene.get("environment_id")
    plate = plates.get(env) if env else None
    if usable_image(plate):
        return "plate", plate
    return "card", None


def frame_at(ms, fps=FPS):
    """The frame nearest `ms` on the whole clock — integer, half rounds up."""
    return (int(ms) * int(fps) + 500) // 1000


def _words(text):
    return len(re.findall(r"[\w']+", str(text or "")))


def animatic_plan(scenes, scene_beats, assets=None, plates=None, *, fps=FPS):
    """The whole animatic as data. Pure.

    `assets` is {asset_id: row} for every still/panel a beat names;
    `plates` is {environment_id: row} for each scene location's master plate.
    Returns segments (one per beat), a per-scene pacing report, the beats that
    had no still or panel, and the total on the storyboard's own clock.
    """
    assets, plates = assets or {}, plates or {}
    segments, missing = [], []
    by_scene = {}
    t, moving = 0, 0
    for s, b in ordered_beats(scenes, scene_beats):
        dur = max(0, int(b.get("duration_ms") or 0))
        kind, a = visual_for(s, b, assets, plates)
        if kind == "card":
            motion = "hold"          # a zooming text card jitters, and says nothing more
        else:
            motion = "push_in" if moving % 2 == 0 else "pull_out"
            moving += 1
        ref = f"{scene_ref(s.get('idx') or 0)} {shot_ref(b.get('idx') or 0)}"
        dialogue = [{"speaker": (d.get("speaker") or "").split(" — ")[0].strip(),
                     "line": (d.get("line") or "").strip()}
                    for d in (b.get("dialogue") or []) if (d.get("line") or "").strip()]
        seg = {
            "beat_id": b.get("id"), "scene_id": s["id"],
            "scene": s.get("slug") or scene_ref(s.get("idx") or 0), "ref": ref,
            "t0_ms": t, "duration_ms": dur,
            "frames": frame_at(t + dur, fps) - frame_at(t, fps),
            "visual": {"kind": kind, "asset_id": (a or {}).get("id"),
                       "b2_key": (a or {}).get("b2_key")},
            "motion": motion,
            "dialogue": dialogue,
        }
        if kind == "card":
            seg["card"] = {"title": f"{ref} · {seg['scene']}",
                           "text": (b.get("action") or "").strip()}
        if kind in ("plate", "card"):
            missing.append({"beat_id": b.get("id"), "ref": ref,
                            "scene": seg["scene"], "used": kind})
        segments.append(seg)
        sc = by_scene.setdefault(s["id"], {
            "scene_id": s["id"], "ref": scene_ref(s.get("idx") or 0),
            "slug": s.get("slug") or "", "t0_ms": t, "duration_ms": 0,
            "shots": 0, "lines": 0, "words": 0, "pictures": 0})
        sc["duration_ms"] += dur
        sc["shots"] += 1
        sc["lines"] += len(dialogue)
        sc["words"] += sum(_words(d["line"]) for d in dialogue)
        sc["pictures"] += kind in ("still", "panel")
        t += dur
    scene_rows = []
    for s in sorted(scenes, key=lambda x: int(x.get("idx") or 0)):
        sc = by_scene.get(s["id"])
        if not sc:
            continue
        mins = sc["duration_ms"] / 60000.0
        sc["words_per_min"] = round(sc["words"] / mins) if mins > 0 else 0
        scene_rows.append(sc)
    return {"fps": fps, "total_ms": t, "frames": frame_at(t, fps),
            "segments": segments, "scenes": scene_rows,
            "missing_visuals": missing}


def fmt_clock(ms):
    ms = max(0, int(ms))
    m, s = divmod(ms / 1000.0, 60)
    return f"{int(m)}:{s:04.1f}"


def pacing_report(plan, lines=None):
    """The plan as a table a person can judge pacing from.

    With the spine's measured `lines`, each scene also reports how much of it
    is SPEECH — which is the number that tells a talky scene from a slow one.
    """
    speech = {}
    for l in lines or []:
        for sc in plan["scenes"]:
            a, b = sc["t0_ms"], sc["t0_ms"] + sc["duration_ms"]
            t0, t1 = int(l.get("t0_ms") or 0), int(l.get("t1_ms") or 0)
            ov = min(b, t1) - max(a, t0)
            if ov > 0:
                speech[sc["scene_id"]] = speech.get(sc["scene_id"], 0) + ov
    out = [f"{'scene':<5} {'slug':<22} {'start':>7} {'length':>7} {'shots':>5} "
           f"{'lines':>5} {'words':>5} {'wpm':>4} {'pics':>7}"
           + (f" {'speech':>7}" if lines else "")]
    for sc in plan["scenes"]:
        row = (f"{sc['ref']:<5} {sc['slug'][:22]:<22} {fmt_clock(sc['t0_ms']):>7} "
               f"{sc['duration_ms'] / 1000:>6.1f}s {sc['shots']:>5} {sc['lines']:>5} "
               f"{sc['words']:>5} {sc['words_per_min']:>4} "
               f"{sc['pictures']:>3}/{sc['shots']:<3}")
        if lines:
            pct = 100.0 * speech.get(sc["scene_id"], 0) / max(1, sc["duration_ms"])
            row += f" {pct:>6.0f}%"
        out.append(row)
    n_missing = len(plan["missing_visuals"])
    out.append(f"total {fmt_clock(plan['total_ms'])} · {len(plan['segments'])} shots · "
               f"{len(plan['scenes'])} scenes · {plan['frames']} frames at {plan['fps']}fps"
               + (f" · {n_missing} shot(s) without a still or panel" if n_missing else ""))
    return "\n".join(out)


# -------------------------------------------------------------- captions ---
def caption_cues(lines):
    """Cues from the spine's placed lines — the SAME spans, not re-derived.

    The spine measured where every line lands on the storyboard clock; a
    caption that disagreed with it would be a second clock for the same words.
    """
    cues = []
    for l in lines or []:
        text = str(l.get("line") or "").strip()
        t0, t1 = int(l.get("t0_ms") or 0), int(l.get("t1_ms") or 0)
        if not text or t1 <= t0:
            continue
        cues.append({"start_ms": t0, "end_ms": t1,
                     "speaker": str(l.get("speaker") or "").strip(), "text": text})
    cues.sort(key=lambda c: (c["start_ms"], c["end_ms"]))
    return cues


def planned_cues(plan):
    """Cues from the PLAN, for an animatic with no recorded dialogue.

    Each beat's lines share its window in proportion to their word counts —
    a reading aid, not a measurement, and the asset meta says which it is.
    """
    cues = []
    for seg in plan["segments"]:
        lines = seg.get("dialogue") or []
        if not lines or seg["duration_ms"] <= 0:
            continue
        weights = [max(1, _words(d["line"])) for d in lines]
        total, t = sum(weights), seg["t0_ms"]
        for d, w in zip(lines, weights):
            span = seg["duration_ms"] * w // total
            cues.append({"start_ms": t, "end_ms": t + span,
                         "speaker": d["speaker"], "text": d["line"]})
            t += span
    return cues


def _stamp(ms, sep):
    ms = max(0, int(ms))
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, milli = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{milli:03d}"


def srt(cues):
    blocks = []
    for i, c in enumerate(cues, 1):
        text = f"{c['speaker']}: {c['text']}" if c.get("speaker") else c["text"]
        blocks.append(f"{i}\n{_stamp(c['start_ms'], ',')} --> "
                      f"{_stamp(c['end_ms'], ',')}\n{text}\n")
    return "\n".join(blocks)


def vtt(cues):
    out = ["WEBVTT", ""]
    for c in cues:
        # A voice span names the speaker without printing it into the line —
        # the WebVTT way to say who is talking.
        text = (f"<v {c['speaker']}>{c['text']}" if c.get("speaker") else c["text"])
        out += [f"{_stamp(c['start_ms'], '.')} --> {_stamp(c['end_ms'], '.')}", text, ""]
    return "\n".join(out)


# ---------------------------------------------------------------- ffmpeg ---
def zoom_expr(motion, frames, zoom=MOTION_ZOOM):
    """zoompan's `z` for one segment: 1 -> 1+zoom, the reverse, or constant."""
    n = max(1, int(frames) - 1)
    if motion == "push_in":
        return f"1+{zoom:.6f}*on/{n}"
    if motion == "pull_out":
        return f"{1 + zoom:.6f}-{zoom:.6f}*on/{n}"
    return "1"


def encode_args(fps=FPS):
    """The encoder settings EVERY segment shares, which is what lets the concat
    demuxer join them with `-c copy` — one generation, no re-encode."""
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
            "-pix_fmt", "yuv420p", "-r", str(fps),
            "-video_track_timescale", str(int(fps) * 1000), "-an"]


def segment_args(src, out, *, frames, motion, width=WIDTH, height=HEIGHT, fps=FPS):
    """One segment from one picture: cover-crop, then a slow Ken Burns move.

    The picture is scaled to TWICE the output before `zoompan`: zoompan snaps
    its crop window to whole input pixels, and a slow zoom over a picture the
    output's own size shimmers a pixel at a time. At 2x the snapping is half a
    output pixel and invisible.
    """
    w2, h2 = 2 * width, 2 * height
    vf = (f"scale={w2}:{h2}:force_original_aspect_ratio=increase,crop={w2}:{h2},"
          f"zoompan=z='{zoom_expr(motion, frames)}':"
          f"x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':"
          f"d={int(frames)}:s={width}x{height}:fps={fps},format=yuv420p")
    return (["-i", src, "-vf", vf, "-frames:v", str(int(frames))]
            + encode_args(fps) + [out])


def blank_args(out, *, frames, width=WIDTH, height=HEIGHT, fps=FPS, color="0x15171d"):
    """A plain card when no text can be drawn (no Pillow here)."""
    return (["-f", "lavfi", "-i", f"color=c={color}:s={width}x{height}:r={fps}",
             "-frames:v", str(int(frames))] + encode_args(fps) + [out])


def concat_list(paths):
    """The concat demuxer's list — single quotes escaped the way it expects."""
    return "".join("file '" + p.replace("'", "'\\''") + "'\n" for p in paths)


def subtitles_filter(name):
    """`subtitles=` for a file named RELATIVE to ffmpeg's working directory.

    A filtergraph path is escaped twice over (the graph, then the filter's own
    option parser), and a Windows temp path — `C:\\Users\\…` — is exactly the
    string that breaks it. The caller runs ffmpeg INSIDE the directory holding
    the captions instead, so the name is a plain basename and needs nothing.
    """
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", name or ""):
        raise ValueError(f"not a plain file name: {name!r}")
    return f"subtitles=filename={name}"


def mux_args(total_ms, *, burn=False, list_name="list.txt", audio_name="audio.wav",
             captions_name="captions.srt", out_name="animatic.mp4"):
    """The final mux: the concat of every segment, the programme audio, and —
    when this ffmpeg has libass — the captions burned in. Run INSIDE the temp
    directory (every name here is a plain basename; see `subtitles_filter`).

    Written against three ffmpeg builds that disagree (4.4.2 on the pod, 6.1
    in CI and the desktop's bundled 6.0, 8.1 on a Mac), which is why it has
    the shape it has:

      * BOUNDED BY `-t`, which trims EVERY output stream to the programme.
        `-frames:v` would be an exact count, but on 4.4 it ends the WHOLE
        output when the picture reaches it, audio included — measured on the
        grid pad, 0.3s of sound gone.
      * NO `-ss`. An output-side seek into an mp4 repeats the first kept frame
        on 4.4/6.1 (the muxer fills the half frame before it), and nothing
        here needs one: the concat starts at frame 0 of segment 0.
      * The burn re-encodes with the segments' own settings; without it the
        picture is stream-copied — one generation, and the frame count is
        whatever the segments hold, which is the plan's.
    """
    T = f"{max(0, int(total_ms)) / 1000.0:.3f}"
    video = (["-vf", subtitles_filter(captions_name), "-c:v", "libx264",
              "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]
             if burn else ["-c:v", "copy"])
    return (["-f", "concat", "-safe", "0", "-i", list_name, "-i", audio_name,
             "-map", "0:v", "-map", "1:a"] + video
            + ["-c:a", "aac", "-b:a", "192k", "-t", T,
               "-movflags", "+faststart", out_name])


def draw_card(path, title, text, *, width=WIDTH, height=HEIGHT):
    """A text card for a beat with no picture, via Pillow. False when Pillow is
    absent (the desktop's Planning-only install) — the caller then renders a
    plain card and the captions still carry the dialogue."""
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        return False

    def font(size):
        try:
            return ImageFont.load_default(size=size)
        except TypeError:        # Pillow < 10.1 has no sized default
            return ImageFont.load_default()

    # Pillow's bundled default font has no em or en dash — measured: each drew
    # as an empty box — and the writer's action prose is full of them.
    plain = lambda s: str(s or "").replace("—", " - ").replace("–", "-")  # noqa: E731
    img = Image.new("RGB", (width, height), (21, 23, 29))
    d = ImageDraw.Draw(img)
    pad = int(width * 0.07)
    d.text((pad, int(height * 0.16)), plain(title), fill=(201, 122, 255),
           font=font(int(height * 0.05)))
    body = textwrap.wrap(plain(text) or "(no action written for this shot)", width=58)[:9]
    y = int(height * 0.30)
    for ln in body:
        d.text((pad, y), ln, fill=(222, 226, 235), font=font(int(height * 0.042)))
        y += int(height * 0.062)
    d.text((pad, height - pad), "no panel yet · shown as the plan's own words",
           fill=(110, 118, 136), font=font(int(height * 0.03)))
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    img.save(path)
    return True


# ------------------------------------------------------------------- cli ---
def _main(argv):
    """Print a pacing report without rendering anything.

        python3 worker/animatic.py --plan-json FILE   # {"scenes": [...], "beats": [...]}
        python3 worker/animatic.py --storyboard ID    # live, via sb (needs credentials)
    """
    import json
    if len(argv) < 3 or argv[1] not in ("--plan-json", "--storyboard"):
        print(_main.__doc__)
        return 2
    if argv[1] == "--plan-json":
        data = json.load(open(argv[2]))
        scenes, beats = data["scenes"], data["beats"]
    else:
        import sb
        scenes = sb.get(f"scenes?storyboard_id=eq.{argv[2]}&order=idx")
        beats = []
        for s in scenes:
            beats += sb.get(f"beats?scene_id=eq.{s['id']}&order=idx")
    scene_beats = {}
    for b in beats:
        scene_beats.setdefault(b["scene_id"], []).append(b)
        if isinstance(b.get("meta"), str):       # a SQL dump may carry jsonb as text
            b["meta"] = json.loads(b["meta"])
        if isinstance(b.get("dialogue"), str):
            b["dialogue"] = json.loads(b["dialogue"])
    # A pacing report does not fetch pictures, so a still or panel id counts as
    # present — the "pics" column is "has one named", not "has one on disk".
    named = {}
    for b in beats:
        for k in ("still_asset_id", "panel_asset_id"):
            aid = (b.get("meta") or {}).get(k)
            if aid:
                named[aid] = {"id": aid, "kind": "image", "b2_key": f"{aid}.png"}
    plan = animatic_plan(scenes, scene_beats, named)
    print(pacing_report(plan))
    return 0


if __name__ == "__main__":
    import sys
    raise SystemExit(_main(sys.argv))
