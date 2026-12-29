"""Media I/O + ffmpeg primitives shared by every handler.

All durations at this layer are seconds-as-float at the ffmpeg boundary;
callers convert from the DB's milliseconds.

ONE STORE: THE PROJECT'S OWN FOLDER. `QAMBA_MEDIA_ROOT` names the directory
the app keeps this project's media in, and every `b2_*` call below is a file
operation under it. No bucket, no credential, no network — a render reads and
writes the same disk the rows live on.

The `b2_` names are kept on purpose. Every handler in this package calls them,
they are the object-store verbs rather than anyone's product name, and
renaming them to `media_get`/`media_put` would touch ~60 call sites to say
nothing new. What they no longer imply is a bucket: the cloud build had two
more stores behind these functions (an S3 client with an app key, and a
presigned PUT through a hosted route) and neither is part of this one. Both
are gone rather than dormant — a code path that reaches for a write credential
for somebody else's storage is not something to leave lying in a local app.

A KEY IS ATTACKER-ADJACENT DATA, which is what `safe_key` is for: it arrives
on a row, and it is used to build a path.
"""
import json
import os
import re
import shutil
import subprocess

#: This project's media directory. Read at CALL time rather than captured at
#: import, because one interpreter is started per job and a test may set it
#: either way round.
MEDIA_ROOT_ENV = "QAMBA_MEDIA_ROOT"


def media_root():
    """The project folder this process serves, or None."""
    return os.environ.get(MEDIA_ROOT_ENV) or None


def store_mode():
    """Whether this process has anywhere to put a render.

    Named rather than left to fail on the first write: finding out after the
    sampling is the whole cost this avoids.
    """
    return "folder" if media_root() else "none"


def safe_key(key):
    """A relative path under the media root, or a refusal.

    An object key is ATTACKER-ADJACENT DATA in the same narrow sense
    `localstore::safe_key` names on the Rust side: it can arrive from a row a
    pull copied down, and it is used to build a path. The twin of that
    function, and deliberately as strict — no absolute paths, no `..`, no
    backslashes, no drive letters.
    """
    k = str(key or "").strip().replace("\\", "/")
    if not k or k.startswith("/") or ":" in k.split("/")[0]:
        raise ValueError(f"unsafe media key: {key!r}")
    parts = [p for p in k.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise ValueError(f"unsafe media key: {key!r}")
    if not parts:
        raise ValueError(f"unsafe media key: {key!r}")
    return "/".join(parts)


def local_path(key, root=None):
    """Where a key lives on this machine. Only meaningful in FOLDER mode."""
    base = root or media_root()
    if not base:
        raise RuntimeError(f"{MEDIA_ROOT_ENV} is not set")
    return os.path.join(base, *safe_key(key).split("/"))


class FfmpegError(RuntimeError):
    pass


# ---------------------------------------------------------------- media ----
def _root():
    root = media_root()
    if not root:
        raise RuntimeError(
            f"{MEDIA_ROOT_ENV} is not set, so this process has no media folder "
            "to read or write — the app sets it when it spawns the pipeline")
    return root


def b2_get(key, dest):
    """Copy one stored object to `dest`.

    A MISSING FILE IS NAMED, and that matters more here than it looks: a row
    is not a file. A project can reference media it does not hold — a job that
    was cancelled between registering an asset and writing it, a project
    folder somebody moved things out of — and the browser copes by rendering
    nothing (`localMediaUrl` returns null and the player says so). The
    pipeline cannot, so it says which key and where it looked rather than
    failing somewhere further in on a file that is not there.
    """
    src = local_path(key, _root())
    if not os.path.exists(src):
        raise RuntimeError(f"{key} is not in this project's media folder ({src})")
    os.makedirs(os.path.dirname(os.path.abspath(dest)) or ".", exist_ok=True)
    shutil.copyfile(src, dest)
    return dest


def b2_put(local, key, content_type="video/mp4", *, ai=None):
    """Store one file under `key`.

    `content_type` is a bucket concept and a no-op on a folder — the extension
    carries it here, exactly as it does for every file the app itself writes.
    Kept in the signature because ~30 call sites pass it and dropping it would
    be a rename with nothing behind it.

    `ai` ("generated" | "composite") marks the file as AI output first
    (EU AI Act Art. 50(2), see ai_marking). Opt-in per call site, because this
    function also writes trims, staging copies and frames of media a person
    uploaded, and labelling those as AI-made would be false. Never raises."""
    if ai:
        import ai_marking
        ai_marking.mark_file(local, ai)
    dest = local_path(key, _root())
    os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
    shutil.copyfile(local, dest)
    return key


def b2_delete(key):
    try:
        os.remove(local_path(key, _root()))
        return True
    except OSError:
        return False


def b2_list(prefix=""):
    """Iterate every key under a prefix (the GC sweep)."""
    root = _root()
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            full = os.path.join(dirpath, name)
            key = os.path.relpath(full, root).replace(os.sep, "/")
            if prefix and not key.startswith(prefix):
                continue
            st = os.stat(full)
            yield key, st.st_size, st.st_mtime


# ----------------------------------------------------------------- ffmpeg ----
def run_ff(args, label="", cancel_check=None, timeout=3600, cwd=None):
    """Run ffmpeg with optional cooperative cancellation (poll cancel_check
    every second; kill the process when it returns True). `cwd` lets a filter
    name a file RELATIVELY — a `subtitles=` path is escaped twice over, and a
    Windows temp path is exactly what breaks it."""
    proc = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error"] + args,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                            cwd=cwd)
    waited = 0.0
    while True:
        try:
            _, err = proc.communicate(timeout=1)
            break
        except subprocess.TimeoutExpired:
            waited += 1
            if cancel_check and cancel_check():
                proc.kill()
                proc.communicate()
                raise InterruptedError(f"ffmpeg {label} canceled")
            if waited > timeout:
                proc.kill()
                proc.communicate()
                raise FfmpegError(f"ffmpeg {label} timed out")
    if proc.returncode != 0:
        raise FfmpegError(f"ffmpeg {label} failed: {(err or '')[-400:]}")


# ---------------------------------------------------------------- loudness ---
# Every recorded dialogue line is LEVELLED before it becomes an H3 reference.
# H3 re-voices a reference at close to its own level, and nothing upstream
# normalised the recordings: Undertow EP01's block dialogue tracks measured
# from -21.9 to -37.8 dB in their speech frames (b27 vs b131, one voice engine,
# one episode), and the takes copied that spread — the owner's "sometimes the
# dialogue would just become very quiet". A STATIC gain per line, not
# `loudnorm`: single-pass loudnorm is a dynamic compressor and pumps on a
# three-second line, and two-pass is two ffmpeg runs to arrive at one number.
LINE_TARGET_LUFS = -20.0
LINE_TP_CEILING_DB = -1.5
LINE_GAIN_MAX_DB = 18.0


def _log(msg):
    # status imports comfy and sb; a lazy import keeps `import media` light.
    try:
        from status import log
        log(msg)
    except Exception:  # noqa: BLE001
        print(msg, flush=True)


def parse_loudness(stderr):
    """(integrated LUFS, true peak dBFS) from an `ebur128=peak=true` run's
    stderr — the LAST readings, which are the summary (the running meter
    prints -70 LUFS lines first). Pure."""
    ints = re.findall(r"I:\s*(-?[\d.]+)\s*LUFS", stderr or "")
    peaks = re.findall(r"Peak:\s*(-?[\d.]+)\s*dBFS", stderr or "")
    return (float(ints[-1]) if ints else None,
            float(peaks[-1]) if peaks else None)


def loudness(path):
    """(integrated LUFS, true peak dBFS) of one file, or (None, None)."""
    try:
        err = subprocess.run(["ffmpeg", "-v", "info", "-i", path, "-af", "ebur128=peak=true",
                              "-f", "null", "-"], capture_output=True, text=True,
                             timeout=300).stderr
        return parse_loudness(err)
    except Exception as e:  # noqa: BLE001 — a measurement, never fatal
        _log(f"loudness of {os.path.basename(path)} unmeasurable: {e}")
        return None, None


def line_gain_db(integrated, true_peak, *, target=LINE_TARGET_LUFS,
                 ceiling=LINE_TP_CEILING_DB):
    """The static gain that seats a line at `target` LUFS without pushing its
    true peak past `ceiling`; 0 for an unmeasurable file (a silent or broken
    clip must not be boosted into noise). Pure."""
    if integrated is None or integrated <= -69.0:
        return 0.0
    g = target - integrated
    if true_peak is not None:
        g = min(g, ceiling - true_peak)
    return round(max(-LINE_GAIN_MAX_DB, min(LINE_GAIN_MAX_DB, g)), 1)


def level_line_file(path, **kw):
    """Measure one recorded line and rewrite it at the dialogue reference
    level in place (same container). Returns the gain applied. Best effort: a
    file that cannot be measured or rewritten is left as it was."""
    i, tp = loudness(path)
    g = line_gain_db(i, tp, **kw)
    if abs(g) < 0.5:
        return 0.0
    root, ext = os.path.splitext(path)
    tmp = f"{root}.lvl{ext or '.wav'}"
    try:
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", path, "-af", f"volume={g}dB", tmp],
                       check=True, capture_output=True, timeout=300)
        os.replace(tmp, path)
        return g
    except Exception as e:  # noqa: BLE001
        _log(f"line level of {os.path.basename(path)} not applied: {e}")
        try:
            os.remove(tmp)
        except OSError:
            pass
        return 0.0


def probe(path):
    """{width, height, duration_ms, fps, has_audio, bytes} for a media file,
    plus `vcodec`, `pix_fmt` and `bit_rate` (bits/s) — what proxy_reason
    reads to decide whether the editor can play the file as it stands."""
    r = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json",
                        "-show_format", "-show_streams", path],
                       capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        raise FfmpegError(f"ffprobe failed: {r.stderr[-300:]}")
    info = json.loads(r.stdout)
    out = {"width": None, "height": None, "duration_ms": None, "fps": None,
           "has_audio": False, "bytes": None,
           "vcodec": None, "pix_fmt": None, "bit_rate": None}
    fmt = info.get("format", {})
    if fmt.get("duration"):
        out["duration_ms"] = int(float(fmt["duration"]) * 1000)
    if fmt.get("size"):
        out["bytes"] = int(fmt["size"])
    try:
        out["bit_rate"] = int(fmt["bit_rate"]) if fmt.get("bit_rate") else None
    except ValueError:
        pass
    for st in info.get("streams", []):
        if st.get("codec_type") == "video" and out["width"] is None:
            out["width"], out["height"] = st.get("width"), st.get("height")
            out["vcodec"], out["pix_fmt"] = st.get("codec_name"), st.get("pix_fmt")
            fr = st.get("avg_frame_rate") or st.get("r_frame_rate") or "0/1"
            try:
                num, den = fr.split("/")
                if float(den):
                    out["fps"] = round(float(num) / float(den), 3)
            except ValueError:
                pass
        if st.get("codec_type") == "audio":
            out["has_audio"] = True
    return out


#: ffmpeg output options that LABEL a picture bt709/limited. On ffmpeg 7 and
#: later they also CONVERT one that carries no label: the filter graph
#: negotiates colour space, reads "unknown" as bt601, and rewrites the pixels.
#: Measured on 8.1.2: an unlabelled clip through the timeline render came back
#: 17.8 luma levels off its source on average, a labelled one 0.2. So every
#: encode that uses these puts `color_label(src)` FIRST in its filter chain.
COLOR_TAGS = ["-colorspace", "bt709", "-color_primaries", "bt709",
              "-color_trc", "bt709", "-color_range", "tv"]


def color_label(path):
    """The filter that fills in whatever colour label `path` is MISSING, or "".

    It changes no pixel, which is the contract the labels always had here: the
    pixels are right, say so. Only what is missing is filled in — a source that
    declares its own space (a phone's bt601, an HDR clip) keeps it, so ffmpeg
    can still convert it properly. RGB pictures get nothing: they have no
    matrix to label. An unreadable file gets nothing either; the encode that
    follows is what should report that."""
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0",
                        "-show_entries",
                        "stream=pix_fmt,color_range,color_space,color_transfer,color_primaries",
                        "-of", "json", path], capture_output=True, text=True, timeout=60)
    try:
        st = json.loads(r.stdout)["streams"][0]
    except (ValueError, KeyError, IndexError):
        return ""
    if not str(st.get("pix_fmt") or "").startswith(("yuv", "nv", "p0", "p2", "p4")):
        return ""
    missing = [f"{opt}={val}" for key, opt, val in (
        ("color_range", "range", "tv"), ("color_space", "colorspace", "bt709"),
        ("color_primaries", "color_primaries", "bt709"),
        ("color_transfer", "color_trc", "bt709"))
        if st.get(key) in (None, "", "unknown")]
    return "setparams=" + ":".join(missing) if missing else ""


_ffmpeg_major = None


def ffmpeg_converts_unlabelled():
    """Whether this machine's ffmpeg is one that shifted unlabelled clips before
    `color_label` (7.0 and later). A build whose version cannot be read counts
    as one: the only cost of being wrong is re-rendering a cached clip once."""
    global _ffmpeg_major
    if _ffmpeg_major is None:
        try:
            out = subprocess.run(["ffmpeg", "-version"], capture_output=True,
                                 text=True, timeout=30).stdout
            m = re.match(r"ffmpeg version n?(\d+)\.", out)
            _ffmpeg_major = int(m.group(1)) if m else 99
        except Exception:
            _ffmpeg_major = 99
    return _ffmpeg_major >= 7


def has_audio(path):
    try:
        return probe(path)["has_audio"]
    except Exception:
        return False


def video_stream_facts(path):
    """-> {"rate": "48/1" | None, "frames": int | None} for the first video
    stream, read off the container without decoding.

    `rate` is the EXACT rational ffprobe reports. `probe()` rounds fps to three
    decimals, which is fine for arithmetic and wrong for a filter that has to
    land every frame back on the stream's own grid — 47.952 is not 48000/1001.
    `frames` is the container's `nb_frames`, which mp4 carries for free; None
    when the container does not say, which is a reason for a caller to decline
    rather than guess."""
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0",
                        "-show_entries", "stream=r_frame_rate,avg_frame_rate,nb_frames",
                        "-of", "json", path], capture_output=True, text=True, timeout=60)
    out = {"rate": None, "frames": None}
    if r.returncode != 0:
        return out
    try:
        st = (json.loads(r.stdout).get("streams") or [{}])[0]
    except (ValueError, IndexError):
        return out
    for key in ("r_frame_rate", "avg_frame_rate"):
        v = st.get(key) or ""
        if "/" in v and v.split("/")[1] not in ("0", ""):
            out["rate"] = v
            break
    try:
        out["frames"] = int(st.get("nb_frames")) if st.get("nb_frames") else None
    except (TypeError, ValueError):
        pass
    return out


def pair_similarity(video_path, *, thumb=32, detail_w=256, cancel_check=None):
    """-> [(thumb_ssim, detail_psnr_y)] for every consecutive pair of frames,
    pair i being frames i and i+1, in ONE decode.

    Two measures because they answer two different questions, and neither can
    answer the other's:
      * SSIM of 32x32 thumbnails separates a HARD CUT from motion — at that size
        movement barely registers while a new shot changes everything;
      * PSNR of the luma at 256 px wide separates a TRUE DUPLICATE from a
        near-static pair — a thumbnail cannot, because on these takes most
        ordinary pairs score above 0.99 at 32x32 (measured; see
        handlers/post.INTERP_DUP_PSNR).

    ffmpeg's own `ssim`/`psnr` filters, so this needs no numpy and runs on any
    box that renders. The stats files are named RELATIVELY and ffmpeg runs in a
    scratch directory: a filter argument cannot carry a Windows temp path."""
    import tempfile
    work = tempfile.mkdtemp(prefix="qamba_pairs_")
    graph = (
        "[0:v]split=2[t][d];"
        f"[t]scale={int(thumb)}:{int(thumb)}:flags=bilinear,format=yuv420p,"
        "setpts=PTS-STARTPTS,split[t0][t1];"
        "[t1]trim=start_frame=1,setpts=PTS-STARTPTS[t2];"
        "[t0][t2]ssim=stats_file=ssim.log:shortest=1[to];"
        f"[d]scale={int(detail_w)}:-2:flags=bilinear,format=yuv420p,"
        "setpts=PTS-STARTPTS,split[d0][d1];"
        "[d1]trim=start_frame=1,setpts=PTS-STARTPTS[d2];"
        "[d0][d2]psnr=stats_file=psnr.log:shortest=1[do]")
    try:
        run_ff(["-i", os.path.abspath(video_path), "-filter_complex", graph,
                "-map", "[to]", "-f", "null", "-", "-map", "[do]", "-f", "null", "-"],
               "pair-similarity", cancel_check, cwd=work)

        def column(name, pattern):
            vals = {}
            with open(os.path.join(work, name)) as f:
                for line in f:
                    n = re.search(r"\bn:(\d+)", line)
                    v = re.search(pattern, line)
                    if n and v:
                        vals[int(n.group(1))] = float(v.group(1))
            return vals
        # SSIM goes NEGATIVE on a hard cut between anti-correlated pictures;
        # a pattern without the minus drops exactly the pair the gate exists for.
        ssim = column("ssim.log", r"All:(-?[0-9.]+)")
        psnr = column("psnr.log", r"psnr_y:(-?[0-9.]+|inf)")
        return [(ssim[n], psnr[n]) for n in sorted(ssim) if n in psnr]
    finally:
        shutil.rmtree(work, ignore_errors=True)


def gray_frames(video_path, indices, *, width=256, timeout=600):
    """-> (w, h, {index: bytes}): the frames at `indices` (0-based, in stream
    order) as 8-bit luma, scaled to `width` wide, from ONE decode.

    `setpts=N/FRAME_RATE/TB` after the select renumbers the kept frames
    back to back. Without it the rawvideo muxer's constant-frame-rate sync
    fills every gap between two selected frames with copies, and the bytes
    that come back are mostly duplicates of the wrong frames. An index past
    the end of the clip is simply absent from the result — a caller asks
    only for what it gets.
    """
    want = sorted({int(i) for i in indices if int(i) >= 0})
    if not want:
        return 0, 0, {}
    info = probe(video_path) or {}
    sw, sh = int(info.get("width") or 0), int(info.get("height") or 0)
    if not (sw and sh):
        raise FfmpegError(f"could not read the size of {video_path}")
    w = max(2, int(width) // 2 * 2)
    h = max(2, int(round(sh * w / sw / 2)) * 2)
    expr = "+".join(f"eq(n,{i})" for i in want)
    vf = (f"select='{expr}',setpts=N/FRAME_RATE/TB,"
          f"scale={w}:{h}:flags=area,format=gray")
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", video_path, "-vf", vf,
                        "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                       capture_output=True, timeout=timeout)
    if r.returncode != 0:
        raise FfmpegError(f"frame decode failed: {r.stderr.decode(errors='replace')[-300:]}")
    size = w * h
    got = [r.stdout[k * size:(k + 1) * size] for k in range(len(r.stdout) // size)]
    return w, h, dict(zip(want, got))


def laplacian_variance(buf, w, h):
    """The variance of the 4-neighbour Laplacian over a luma frame's interior —
    the ordinary focus/motion-blur measure, highest on the frame with the most
    crisp edges. numpy when the Python has it; the plain loop gives the same
    number where it does not (the desktop's engine Python ships `requests`
    and nothing else)."""
    w, h = int(w), int(h)
    if w < 3 or h < 3:
        return 0.0
    try:
        import numpy as np
    except ImportError:
        np = None
    if np is not None:
        a = np.frombuffer(bytes(buf), dtype=np.uint8).reshape(h, w).astype(np.float64)
        lap = (4 * a[1:-1, 1:-1] - a[:-2, 1:-1] - a[2:, 1:-1]
               - a[1:-1, :-2] - a[1:-1, 2:])
        return float(lap.var())
    s = s2 = 0
    for y in range(1, h - 1):
        row = y * w
        for x in range(row + 1, row + w - 1):
            v = 4 * buf[x] - buf[x - 1] - buf[x + 1] - buf[x - w] - buf[x + w]
            s += v
            s2 += v * v
    n = (w - 2) * (h - 2)
    mean = s / n
    return float(s2 / n - mean * mean)


def frame_score(lap_var, mean_luma, recency=0.0, recency_weight=0.7):
    """How good a frame is to start from or to show as a reference: sharp
    first, well exposed second, and — for a chain anchor — recent.

    The reference studio's continuity scorer, restated from the numbers in
    research/maestro2/finishing.md §3.8: log1p of the Laplacian variance
    (so a very sharp frame does not swamp everything else), minus how far
    the mean luma sits from mid-grey as a fraction of it, plus 0.7 times the
    frame's recency in [0, 1]. A caller with no reason to prefer late frames
    passes recency 0."""
    import math
    return (math.log1p(max(0.0, float(lap_var)))
            - abs(float(mean_luma) - 127.5) / 127.5
            + float(recency_weight) * float(recency))


def frame_count(video_path):
    """Frames in the first video stream: the container's own count when it
    has one, else duration x rate. None when neither can be read."""
    facts = video_stream_facts(video_path)
    if facts.get("frames"):
        return int(facts["frames"])
    info = probe(video_path) or {}
    if info.get("duration_ms") and info.get("fps"):
        return max(1, int(round(info["duration_ms"] / 1000.0 * info["fps"])))
    return None


def score_frames(video_path, indices, *, recency_from=None, width=256):
    """-> [(index, score)] for the frames at `indices` that decoded, scored by
    `frame_score`. `recency_from` is the index recency counts up from — the
    earliest candidate scores 0 and the last index asked for scores 1; None
    scores every frame's recency 0."""
    w, h, frames = gray_frames(video_path, indices, width=width)
    if not frames:
        return []
    last = max(frames)
    out = []
    for i, buf in sorted(frames.items()):
        if recency_from is None or last <= recency_from:
            rec = 0.0
        else:
            rec = (i - recency_from) / float(last - recency_from)
        mean = sum(buf) / float(len(buf))
        out.append((i, frame_score(laplacian_variance(buf, w, h), mean, rec)))
    return out


def sharpest_frame_index(video_path, *, samples=24):
    """The best-scored of `samples` frames spread evenly over the clip, with no
    preference for early or late — a reference picture for a face pass that
    has no sheet to use. 0 when the clip cannot be read, which is the frame
    every caller could have used anyway."""
    n = frame_count(video_path) or 0
    if n <= 1:
        return 0
    k = max(1, min(int(samples), n))
    picks = sorted({int(round(j * (n - 1) / max(1, k - 1))) for j in range(k)})
    scored = score_frames(video_path, picks)
    return max(scored, key=lambda t: t[1])[0] if scored else 0


def tail_candidates(n_frames, fps, *, window=None, max_candidates=14):
    """The frame indices a chain anchor is chosen from: the last
    max(8, 1.75 x fps) frames — the reference studio's window (the note's
    §3.8) — sampled down to at most `max_candidates`, always including the
    very last frame."""
    n = int(n_frames)
    if n <= 0:
        return []
    span = int(window) if window else max(8, int(1.75 * float(fps or 24)))
    first = max(0, n - span)
    pool = list(range(first, n))
    if len(pool) <= max_candidates:
        return pool
    k = int(max_candidates)
    picks = {first + int(round(j * (n - 1 - first) / (k - 1))) for j in range(k)}
    picks.add(n - 1)
    return sorted(picks)


def best_tail_frame(video_path, out_png, *, window=None, max_candidates=14):
    """Write the best-scored recent frame of a take to `out_png` at full size
    and return {"index", "from_end", "frames", "score"}: the anchor a chained
    block opens on when `chain_anchor` asks for a sharp one.

    The last frame is where a shot is most often mid-motion, and it is staged
    `fully_preserved` as the successor's opening frame — so a motion-blurred
    last frame becomes a motion-blurred first frame. This trades a few frames
    of time for a crisper opening; how much time is what the recency term
    keeps small, and whether the successor's trimmed warmup hides the step
    back is the A/B question the note leaves open."""
    n = frame_count(video_path)
    if not n:
        raise FfmpegError(f"could not count the frames of {video_path}")
    fps = (probe(video_path) or {}).get("fps") or 24
    cands = tail_candidates(n, fps, window=window, max_candidates=max_candidates)
    scored = score_frames(video_path, cands, recency_from=cands[0])
    if not scored:
        raise FfmpegError("no candidate frame decoded")
    idx, score = max(scored, key=lambda t: t[1])
    run_ff(["-i", video_path, "-vf", f"select='eq(n,{idx})',setpts=N/FRAME_RATE/TB",
            "-frames:v", "1", out_png], "best-tail-frame")
    if not os.path.exists(out_png):
        raise FfmpegError("best tail frame produced no file")
    return {"index": idx, "from_end": n - 1 - idx, "frames": n, "score": round(score, 4)}


def content_cut_args(head_f, keep_f, audio_start_ms, audio_ms, *, audio=True):
    """-> ffmpeg args cutting a render to its content window, each stream on its own clock.

    The PICTURE keeps frames [head_f, head_f + keep_f) by INDEX
    (`trim=start_frame`), so the window cannot land a frame out whatever a
    printed time rounds to. The master pass used one shared output-side
    `-ss {trim_start_ms/1000:.3f}`, and 22 warmup frames print as 0.917, past
    frame 22's own 0.91667 — so every take began on frame 23 and was one content
    frame short (measured on a frame-numbered clip: 89 frames, 23..111, for the
    content window 22..111).

    `keep_f=None` keeps every frame from `head_f` (and `audio_ms=None` all the
    sound from its start). That is the clip_gen head trim, which used an
    output-side `-ss` at a half-frame offset instead. That was exact on ffmpeg
    8.1 and NOT on 4.4.2 (the pod's) or 6.1: their mp4 muxer fills the half
    frame before the first kept picture by repeating it, so a 102-frame cut
    came back 103 frames and a capped one lost its last content frame (measured
    on frame-numbered clips, 2026-09-26). Cutting by index starts the picture
    at zero, so there is nothing to fill.

    The SOUND is cut at the milliseconds its own plan was built on (`atrim`, the
    same filter ffmpeg inserts for an output `-ss`/`-t`): an audio slice's
    lead-in is `frames_to_ms(warmup_f)`, so a locked or spine block's sound
    lands exactly where it always did. The two clocks differ by under a
    millisecond at the head, which is the rounding of that lead-in."""
    head_f = int(head_f)
    vtrim = f"trim=start_frame={head_f}"
    if keep_f is not None:
        vtrim += f":end_frame={head_f + int(keep_f)}"
    args = ["-vf", f"{vtrim},setpts=PTS-STARTPTS"]
    if audio:
        atrim = f"atrim=start={audio_start_ms / 1000:.6f}"
        if audio_ms is not None:
            atrim += f":duration={audio_ms / 1000:.6f}"
        args += ["-af", f"{atrim},asetpts=PTS-STARTPTS"]
    return args


def transcode_web(src, dst, cancel_check=None):
    """Faststart web mp4, h264 yuv420p crf20, ≤1080p tall, audio preserved
    (H3 takes carry native audio)."""
    args = ["-i", src, "-movflags", "+faststart", "-c:v", "libx264",
            "-pix_fmt", "yuv420p", "-crf", "20", "-preset", "veryfast",
            "-vf", "scale=-2:'min(1080,ih)'"]
    args += (["-c:a", "aac", "-b:a", "192k", "-ac", "2"] if has_audio(src) else ["-an"])
    run_ff(args + [dst], "transcode", cancel_check)
    if not os.path.exists(dst):
        raise FfmpegError("transcode produced no file")


def transcode_chain(src, dst, cancel_check=None, cap_h=1080, pre_vf=None):
    """Normalise a ComfyUI output for the NEXT post-chain hop.

    `cap_h` IS THE FRAME THE RENDER IS GOING TO, and it was a constant 1080 —
    which made the post chain unable to deliver above 1080p AT ALL. Every pass
    writes through here, so a SeedVR2 restore to 3840x2112 was squashed to
    1962x1080 one hop later and the body render then fitted THAT to the
    timeline: a 4K master was a 1080p master resampled up twice, with the
    restore's whole point discarded in between and nothing saying so. Measured
    — a 2x refine of a 1280x704 take came back from this function 1964x1080.
    The caller passes the timeline's own height (`render_clip_with_post`),
    because the body render fits to that immediately and anything above it
    really is waste; the 1080 default keeps every standalone `post_*` job and
    every render below it byte-identical.

    Not `transcode_web`: that one is the delivery/preview transcode and its
    crf 20 veryfast is a WEB quality. A chain intermediate is re-encoded once
    per pass — a four-pass chain put every clip through four crf-20
    generations before the clip render ever saw it, which is a measurable
    share of "the final render is softer than the timeline". crf 12 here is
    visually lossless; the files are temps on /data and are deleted per hop.

    Audio is STREAM-COPIED when it can be. The chain passes either preserve
    the source soundtrack (ltx_refine, color_match wire it through) or have it
    re-muxed whole (`_windowed`), so re-encoding it per hop was pure
    generation loss. ComfyUI writes aac, so the copy is the normal case; the
    fallback re-encode covers anything else.

    The picture is TAGGED bt709/tv. ComfyUI's SaveVideo writes correct
    limited-range yuv and tags nothing (measured with a ramp through the live
    engine), so the pixels are already right — the tags make every player and
    every later ffmpeg read them the same way. `color_label` is what keeps the
    tagging from becoming a conversion on a newer ffmpeg.

    `pre_vf` runs in front of the cap in the SAME encode — the interpolation
    gate's frame holds ride here, so gating costs no extra generation. Absent,
    the arguments are exactly what they always were.
    """
    vf = f"scale=-2:'min({max(2, int(cap_h))},ih)'"
    if pre_vf:
        vf = f"{pre_vf},{vf}"
    vf = ",".join(f for f in (color_label(src), vf) if f)
    base = ["-i", src, "-movflags", "+faststart", "-c:v", "libx264",
            "-pix_fmt", "yuv420p", "-crf", "12", "-preset", "veryfast",
            "-vf", vf] + COLOR_TAGS
    if not has_audio(src):
        run_ff(base + ["-an", dst], "transcode-chain", cancel_check)
    else:
        try:
            run_ff(base + ["-c:a", "copy", dst], "transcode-chain", cancel_check)
        except FfmpegError:
            run_ff(base + ["-c:a", "aac", "-b:a", "192k", "-ac", "2", dst],
                   "transcode-chain", cancel_check)
    if not os.path.exists(dst):
        raise FfmpegError("chain transcode produced no file")


def stream_format(path):
    """What has to agree before two files can be joined without re-encoding:
    codec, frame, pixel format and rate of the picture; codec, rate and layout
    of the sound (None for a silent file)."""
    r = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json",
                        "-show_streams", path], capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        raise FfmpegError(f"ffprobe failed: {r.stderr[-300:]}")
    picture = sound = None
    for st in json.loads(r.stdout).get("streams", []):
        if st.get("codec_type") == "video" and picture is None:
            picture = (st.get("codec_name"), st.get("width"), st.get("height"),
                       st.get("pix_fmt"), st.get("r_frame_rate"))
        if st.get("codec_type") == "audio" and sound is None:
            sound = (st.get("codec_name"), st.get("sample_rate"), st.get("channels"))
    if picture is None:
        raise FfmpegError(f"{os.path.basename(path)} has no picture")
    return {"picture": picture, "sound": sound}


def picture_seconds(path):
    """How long the PICTURE runs. The container's own length includes a sound
    track that usually ends a few ms later."""
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=duration:format=duration", "-of", "json", path],
                       capture_output=True, text=True, timeout=60)
    try:
        d = json.loads(r.stdout)
        return float((d.get("streams") or [{}])[0].get("duration") or d["format"]["duration"])
    except (ValueError, KeyError, TypeError) as e:
        raise FfmpegError(f"{os.path.basename(path)} has no readable length") from e


def join_target(formats, durations):
    """None when every file already agrees, so a stream copy joins them.
    Otherwise the frame and rate covering the most running time: the format
    that asks the fewest seconds of the episode to be resampled. Pure."""
    if len({(f["picture"], f["sound"]) for f in formats}) <= 1:
        return None
    seconds = {}
    for f, ms in zip(formats, durations):
        _codec, w, h, _pix, rate = f["picture"]
        seconds[(w, h, rate)] = seconds.get((w, h, rate), 0) + (ms or 0)
    w, h, rate = max(seconds, key=seconds.get)
    return {"width": w - w % 2, "height": h - h % 2, "rate": rate}


def join_videos(paths, out, *, label="join"):
    """Join finished takes in order. -> the common format they were brought to,
    or None when they were joined as they stood.

    An episode on one model is uniform and is stream-copied, as it always was.
    One whose scenes use different models is not: a studio pass and a supplier's
    differ in frame, rate and sound, and the concat demuxer copies the first
    file's settings over all of them without an error, so the later ones play
    wrong. Those are each encoded once, in one format, then joined exactly."""
    formats = [stream_format(p) for p in paths]
    target = join_target(formats, [probe(p)["duration_ms"] for p in paths])
    made = []
    try:
        if target:
            w, h = target["width"], target["height"]
            for i, p in enumerate(paths):
                piece = f"{out}.{i:03d}.mp4"
                made.append(piece)
                vf = ",".join(x for x in (
                    color_label(p), f"scale={w}:{h}:force_original_aspect_ratio=decrease",
                    f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2", "setsar=1",
                    f"fps={target['rate']}") if x)
                # The sound is carried as it is: the exact join below decodes
                # it, and holds a silent take's slot with silence.
                run_ff(["-i", p, "-map", "0:v:0", "-map", "0:a:0?", "-vf", vf,
                        "-t", f"{picture_seconds(p):.3f}", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        "-crf", "17", "-preset", "veryfast"] + COLOR_TAGS + ["-c:a", "copy", piece],
                       f"{label} piece")
            from handlers.render import _concat_exact
            _concat_exact(f"{os.path.basename(out)}_{os.getpid()}",
                          [(q, int(round(picture_seconds(p) * 1000))) for q, p in zip(made, paths)], out)
            return target
        lst = f"{out}.txt"
        made.append(lst)
        with open(lst, "w") as fh:
            fh.write("\n".join(f"file '{p}'" for p in paths))
        run_ff(["-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", out], label)
    finally:
        for p in made:
            if os.path.exists(p):
                os.remove(p)
    return target


def extract_sheet(video_path, out_png, *, in_ms=0, out_ms=None, tiles=3):
    """A 3x3 contact sheet of frames spread evenly across [in_ms, out_ms] —
    the SHOT'S colour distribution as one image.

    For a colour-match reference, one frame is too small a sample: a global
    transfer matches the whole clip to whatever instant the frame happened to
    catch, and a real shot swings — measured 57..71 YAVG inside one 3.6s
    window, with the middle frame the single brightest moment, so the matched
    clip came back +5 luma over its own average. Nine frames pooled ARE the
    window's distribution, and the matcher lands on the shot instead of on a
    moment of it. The sample rate overshoots (tiles^2 + ~1) because `tile`
    pads a short final sheet with BLACK cells, and one black ninth skews the
    pooled histogram by more than the problem being fixed.

    Falls back to the single middle frame when the window is too short to
    fill a sheet.
    """
    info = probe(video_path) or {}
    dur = int(info.get("duration_ms") or 0)
    a = max(0, int(in_ms or 0))
    b = int(out_ms) if out_ms else dur
    if dur and b > dur:
        b = dur
    span = (b - a) / 1000.0
    n = tiles * tiles
    fps_v = float(info.get("fps") or 24)
    if span <= 0 or span * fps_v < n:
        return extract_frame(video_path, out_png, at_ms=(a + b) // 2)
    rate = (n + 0.8) / span
    run_ff(["-ss", f"{a / 1000:.3f}", "-to", f"{b / 1000:.3f}", "-i", video_path,
            "-vf", f"fps={rate:.6f},scale=640:-2,tile={tiles}x{tiles}",
            "-frames:v", "1", out_png], "extract-sheet")
    if not os.path.exists(out_png):
        raise FfmpegError("sheet extraction produced no file")
    return out_png


def extract_frame(video_path, out_png, *, at_ms=None, from_end=False):
    """Grab one exact frame. from_end=True takes the last displayed frame."""
    if from_end:
        args = ["-sseof", "-0.3", "-i", video_path, "-update", "1", "-frames:v", "1", out_png]
    else:
        args = ["-ss", f"{(at_ms or 0) / 1000:.3f}", "-i", video_path,
                "-frames:v", "1", out_png]
    run_ff(args, "extract-frame")
    if not os.path.exists(out_png):
        raise FfmpegError("frame extraction produced no file")
    return out_png


def replace_audio(src_video, audio, dest, *, cancel_check=None):
    """Swap a video's soundtrack for `audio`. The PICTURE is copied, not
    re-encoded — `-c:v copy` — which is the whole reason this is a mux and not
    a render.

    Two consequences worth stating, because both are invisible in the file:

    * The frames are bit-identical to the source, so a take published this way
      has the SAME last frame as the take it came from. Nothing downstream of
      it in a chain needs re-rendering, which is why the caller passes
      `mark_stale=False` — a staleness sweep for a change that provably cannot
      move a chain anchor is the warning nobody reads.
    * Generated audio almost never lands on the video's exact length (MMAudio
      quantises to its own latent grid). `apad` makes the new track infinite
      and `-shortest` then ends the output at the PICTURE — so a short track is
      padded with silence and a long one is trimmed, and the clip's duration is
      untouched either way. Letting `-shortest` see the raw audio instead would
      truncate the VIDEO whenever the sound came up short, which is a silent
      edit to the cut.

    MEASURED 2026-08-24 on an 8.000s take: the video stream comes back with the
    IDENTICAL md5 (so the bit-identical claim above is proven, not assumed) and
    the muxed audio runs 7.914s against the picture's 8.000s. That 86ms is
    packet granularity, not a bug — `-shortest` stops on whole packets and an
    AAC frame is 1024 samples (21.3ms at 48kHz), so the pad lands up to one
    frame short. Said out loud because "padded with silence" reads as exact,
    and a claim that is 86ms wrong is the kind that gets diagnosed twice.
    """
    run_ff(["-i", src_video, "-i", audio,
            "-filter_complex", "[1:a]apad[aout]",
            "-map", "0:v:0", "-map", "[aout]",
            "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
            "-ac", "2", "-shortest", "-movflags", "+faststart", dest],
           label="replace_audio", cancel_check=cancel_check)


def slice_audio(src, dst, *, start_ms, duration_ms, sample_rate=32000, pad_start_ms=0):
    """Cut [start, start+duration) to stereo WAV at the model's sample rate.
    Negative start (warmup before t=0) is silence-padded so alignment holds."""
    delay = max(0, pad_start_ms)
    ss = max(0, start_ms) / 1000.0
    args = ["-ss", f"{ss:.3f}", "-i", src, "-t", f"{duration_ms / 1000.0:.3f}"]
    filters = [f"aresample={sample_rate}", "aformat=channel_layouts=stereo"]
    if delay:
        filters.insert(0, f"adelay={delay}|{delay}")
    args += ["-af", ",".join(filters), "-c:a", "pcm_s16le", dst]
    run_ff(args, "slice-audio")
    return dst


PEAK_BUCKETS = 1600
PEAK_RATE_HZ = 8000


def waveform(path, buckets=PEAK_BUCKETS):
    """Peak per bucket (0..1) for timeline waveforms, and how many ms of
    source each bucket covers — computed server-side so phones never decode a
    two-minute track.

    The bucket length is returned because the timeline draws a clip's OWN
    window of these peaks (src/lib/waveform.ts), and only this function knows
    it exactly: a bucket is `n // buckets` samples of the DECODED stream, and
    the remainder that does not fill one is dropped — so the probed duration
    divided by the count is wrong by up to 200 ms by the end of the file, and
    even re-deriving `per` from the probed duration slips by one whenever the
    decoded length and the container's straddle a multiple of 200 ms. The
    browser twin (`peakBucketMs`) only falls back to that derivation for
    assets ingested before this was recorded."""
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ac", "1",
                        "-ar", str(PEAK_RATE_HZ), "-f", "s16le", "-"],
                       capture_output=True, timeout=300)
    if r.returncode != 0 or not r.stdout:
        return [], None
    import array
    samples = array.array("h")
    samples.frombytes(r.stdout[: (len(r.stdout) // 2) * 2])
    n = len(samples)
    if not n:
        return [], None
    per = max(1, n // buckets)
    peaks = []
    for i in range(0, n, per):
        chunk = samples[i:i + per]
        peaks.append(round(max(abs(min(chunk)), abs(max(chunk))) / 32768, 3))
        if len(peaks) >= buckets:
            break
    return peaks, per * 1000 / PEAK_RATE_HZ


def waveform_peaks(path, buckets=PEAK_BUCKETS):
    """The peaks alone — `waveform` without the bucket length."""
    return waveform(path, buckets)[0]


FILMSTRIP_TILE_W, FILMSTRIP_TILE_H = 160, 90
FILMSTRIP_MAX = 60


def filmstrip(path, out_path, duration_ms, max_frames=FILMSTRIP_MAX):
    """One ROW of evenly spaced frames, 160x90 each, for the timeline's clip
    filmstrips (src/lib/filmstrip.ts). About one frame a second, capped at
    `max_frames`: tile i is the frame at i x interval_ms.

    A sprite rather than per-frame thumbnails, and read by the browser as a
    CSS background: a background image needs no CORS grant, where drawing a
    cross-origin video into a canvas taints it — the wall the take filmstrip
    already hit. One row keeps the browser's arithmetic to one axis.

    Returns {count, interval_ms, w, h}, or None when there is nothing to
    sample (no length, or ffmpeg produced nothing)."""
    import math
    if not duration_ms or duration_ms <= 0:
        return None
    count = max(1, min(int(max_frames), math.ceil(duration_ms / 1000)))
    interval_ms = duration_ms / count
    w, h = FILMSTRIP_TILE_W, FILMSTRIP_TILE_H
    vf = (f"fps=1000/{interval_ms:.6f},"
          f"scale={w}:{h}:force_original_aspect_ratio=decrease,"
          f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,"
          f"tile={count}x1")
    r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", path, "-an", "-vf", vf,
                        "-frames:v", "1", "-q:v", "5", out_path],
                       capture_output=True, timeout=600)
    if r.returncode != 0 or not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
        return None
    return {"count": count, "interval_ms": round(interval_ms, 3), "w": w, "h": h}


def filmstrip_meta(path, key, duration_ms):
    """Build `path`'s filmstrip, upload it to `key`, and return what an asset
    records as `meta.filmstrip` — or None. BEST EFFORT by design: a video with
    no strip draws the lane's plain placeholder, which is what every clip drew
    before, so a strip must never be the thing that fails an ingest or a
    render. gc_sweep keeps the key alive exactly as long as the row that names
    it, so any prefix will do."""
    import tempfile
    fd, out = tempfile.mkstemp(suffix=".jpg")
    os.close(fd)
    try:
        info = filmstrip(path, out, duration_ms)
        if not info:
            return None
        b2_put(out, key, content_type="image/jpeg")
        return {"key": key, **info}
    except Exception as e:  # noqa: BLE001
        _log(f"no filmstrip for {key}: {e}")
        return None
    finally:
        try:
            os.remove(out)
        except OSError:
            pass


# PREVIEW PROXIES — what the editor plays in place of a heavy upload.
#
# A 4K, ProRes or 100 Mbps upload is a perfectly good source and a terrible
# thing to scrub: a browser either cannot decode it at all (ProRes, 10-bit or
# 4:2:2 H.264, HEVC off Apple hardware) or decodes it slowly enough that every
# seek on the timeline is a stall. Ingest writes a light H.264 copy beside it
# and records `meta.proxy_key`; the PREVIEW prefers it (src/lib/previewProxy)
# and the RENDER never reads it — a delivered cut is always made from the
# original. Every property the editor reasons about has to survive the copy:
# the SAME frames at the same timestamps (no fps filter, so a frame index or a
# trim point means the same instant in both files), the same length and the
# same aspect ratio. What changes is the codec, the size (short edge capped at
# 1080) and the GOP — a keyframe every 12 frames, so a seek lands on one fast.

BROWSER_VIDEO_CODECS = {"h264", "vp8", "vp9", "av1"}
BROWSER_H264_PIX_FMTS = {"yuv420p", "yuvj420p"}
PROXY_SHORT_EDGE = 1080
PROXY_BITRATE_BPS = 40_000_000


def proxy_reason(info):
    """Why the editor should play a proxy of this video, or None when the
    original plays well as it stands. `info` is media.probe's."""
    w, h = info.get("width"), info.get("height")
    if not w or not h:
        return None
    codec = (info.get("vcodec") or "").lower()
    if codec and codec not in BROWSER_VIDEO_CODECS:
        return f"{codec} is not a codec every browser decodes"
    pix = (info.get("pix_fmt") or "").lower()
    if codec == "h264" and pix and pix not in BROWSER_H264_PIX_FMTS:
        return f"{pix} H.264 is not what browsers decode"
    if min(w, h) > PROXY_SHORT_EDGE:
        return f"{w}x{h} is above 1080p"
    br = info.get("bit_rate")
    if br and br > PROXY_BITRATE_BPS:
        return f"{br / 1e6:.0f} Mbps is heavy to scrub"
    return None


# The short edge at most 1080 and both edges even (yuv420p needs it), the
# long edge following the aspect ratio. Expressions rather than numbers from
# the probe: ffmpeg AUTOROTATES before user filters, so a phone clip stored
# 3840x2160 with a rotation arrives here as 2160x3840, and a scale computed
# from the probe's stored dimensions would squash it.
PROXY_VF = (f"scale='if(gte(iw,ih),-2,trunc(min({PROXY_SHORT_EDGE},iw)/2)*2)'"
            f":'if(gte(iw,ih),trunc(min({PROXY_SHORT_EDGE},ih)/2)*2,-2)'")


def make_proxy(src, dst, audio=None, cancel_check=None):
    """The editor's copy of `src` (see the note above): H.264 CRF 23, yuv420p,
    GOP 12, short edge <= 1080, AAC stereo, faststart. NO fps filter and no
    -r: the frames and their timestamps pass through untouched."""
    if audio is None:
        audio = has_audio(src)
    args = ["-i", src, "-map", "0:v:0",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
            "-g", "12", "-pix_fmt", "yuv420p", "-vf", PROXY_VF]
    args += (["-map", "0:a:0", "-c:a", "aac", "-b:a", "160k", "-ac", "2"]
             if audio else ["-an"])
    run_ff(args + ["-movflags", "+faststart", dst], "proxy", cancel_check)
    if not os.path.exists(dst) or os.path.getsize(dst) == 0:
        raise FfmpegError("proxy produced no file")
    return dst


def download(url, dest, timeout=600):
    """Stream an arbitrary HTTPS URL to disk (hosted-provider results)."""
    import requests as _rq
    with _rq.get(url, stream=True, timeout=(10, timeout)) as r:
        r.raise_for_status()
        with open(dest, "wb") as f:
            for chunk in r.iter_content(1 << 20):
                f.write(chunk)
    return dest
