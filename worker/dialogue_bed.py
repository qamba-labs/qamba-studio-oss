"""An effects bed under LOCKED dialogue — the "+ effects" half of the default
dialogue mode (dialogue_mode.py `locked_fx`).

A locked dialogue block ships its recording 1:1 (`dialogue_audio: locked`):
exact words and the character's own voice — 8/8 lines against 3-4/8 for every
path that lets H3 generate the sound (eval/dlg) — but between the lines there is
only the spine's -44 LUFS pink room tone. No rain, no footsteps, no room. This
adds the room back without touching a word, as the last step of the master pass:

  1. MMAudio watches the finished take and writes a soundtrack for it — the graph
     `v2a_gen` builds, "music, speech, voices" as the negative at cfg 4.5 and 25
     steps (bed_replace's recipe), prompted with the writer's own effects notes;
  2. Demucs strips every voice from that soundtrack. MMAudio SEES people talking
     and re-voices them as lip-synced gibberish whatever the negative says:
     measured on six locked blocks, 5 carried invented speech and three lines
     were lost in the mix; stripped, no speech was left in any of them and all
     8 lines came through (eval/sfx, 2026-09-26). Never lay an unstripped
     picture-watching bed under dialogue — this module has no path that does;
  3. the stripped bed is placed BELOW_SPEECH_LU under the take's own speech
     loudness, dipped DUCK_DB under each line with RAMP_S ramps, limited, and
     muxed onto the take with the picture COPIED — the exact mix the effects
     test measured (and the owner listened to), filter for filter.

It FAILS OPEN to the take as rendered: no Demucs on this worker, no MMAudio pack,
a failed render, a bed that comes back silent — each costs the room, never the
render, and the reason is written on the take (`meta.dialogue_bed.skipped`) and
in the journal. A block with no dialogue is never locked, so it never reaches
this: it keeps H3's own sound.

Demucs runs in its OWN venv (infra/install_demucs.sh; `DEMUCS_PYTHON`), as a
subprocess — the rule every torch-pinning engine here follows (s2-pro, Breeze,
Qwen), and it keeps a torch import out of the worker process. Demucs is MIT.
MMAudio's WEIGHTS are CC BY-NC 4.0 (its authors'), which is an owner decision
recorded in eval/sfx/RESULTS.md, not something this module can settle.
"""
import os
import shutil
import subprocess
import tempfile

import media

# ---- the render (bed_replace's recipe — one MMAudio render, two callers) ----
MODEL_KEY = "mmaudio-large-44k-v2"
NEGATIVE = "music, speech, voices"
CFG = 4.5
STEPS = 25
BACKENDS = ("mmaudio",)
PROMPT_MAX = 200

# ---- the mix (eval/sfx/sfx_analyze.py, measured) ----------------------------
BELOW_SPEECH_LU = 10.0
DUCK_DB = 4.0
RAMP_S = 0.15
LIMIT = 0.891            # -1 dBTP as a linear ceiling
# alimiter looks ahead by its attack and so DELAYS everything it passes by that
# much: measured +4.98 ms on the dialogue of a real locked take. ffmpeg 5.1+
# can compensate (`latency=1`); the pod's 4.4.2 cannot, so the mix trims the
# attack off the head itself — the same correction, portable to both.
LIMIT_ATTACK_MS = 5
MIX_SR = 48000
GAIN_MIN_DB = -40.0
# A stripped bed quieter than -30 LUFS needs more than +20 dB to reach its
# place, which is amplifying Demucs' residue rather than a sound — clamp, and
# let a nearly empty bed stay nearly empty.
GAIN_MAX_DB = 20.0
SILENT_LUFS = -60.0

# ---- voice stripping ----------------------------------------------------------
DEMUCS_MODEL = "htdemucs"
DEMUCS_TIMEOUT_S = 600
DEFAULT_DEMUCS_PYTHON = "/data/venvs/demucs/bin/python"
DEFAULT_TORCH_HOME = "/data/models/demucs"


def wanted(params, delivered_locked):
    """Whether this take gets a bed. Only a take that SHIPS the recording 1:1
    (the audiolock path) — a take on the reference or track path generated its
    own room and effects, and a music-video lock is the master track. Pure."""
    return bool(delivered_locked) and \
        str((params or {}).get("dialogue_bed") or "").strip().lower() in BACKENDS


def prompt_for(beats, env_sound=""):
    """What MMAudio is told the shot sounds like: the writer's own effects notes
    (each beat's `sfx`) in shot order, deduplicated, or the location's `sound`
    when no beat names one. MMAudio conditions on the FRAMES; the prompt only
    names the sources the picture may not make obvious, so empty is legal.
    Clipped at a sentence end, like bed_replace.prompt_of. Pure."""
    seen, parts = set(), []
    for b in beats or []:
        s = " ".join(str((b or {}).get("sfx") or "").split())
        if s and s.lower() not in seen:
            seen.add(s.lower())
            parts.append(s if s[-1] in ".!?" else s + ".")
    text = " ".join(parts) or " ".join(str(env_sound or "").split())
    if len(text) <= PROMPT_MAX:
        return text
    cut = text[:PROMPT_MAX]
    end = cut.rfind(". ")
    return cut[:end + 1] if end > 40 else cut.rstrip()


def seconds_lines(lines):
    """Spine placements (`t0_ms`/`t1_ms`, block-relative — dialogue_spine.
    block_lines) -> [{t0, t1}] in seconds on the TAKE's clock. The trimmed take
    opens at the block's content start, which is what block-relative means.
    Pure."""
    out = []
    for l in lines or []:
        try:
            a, b = int(l.get("t0_ms")), int(l.get("t1_ms"))
        except (TypeError, ValueError):
            continue
        if b > a:
            out.append({"t0": max(0, a) / 1000.0, "t1": b / 1000.0})
    return out


def gate_expr(lines, ramp_s=RAMP_S):
    """An ffmpeg expression: 1 inside any line, 0 away from them, with `ramp_s`
    linear ramps either side — the effects test's trapezoid. None with no
    lines. Pure."""
    parts = []
    for l in lines or []:
        a, b = float(l["t0"]), float(l["t1"])
        if b <= a:
            continue
        parts.append(f"min(1,max(0,min((t-{a - ramp_s:.3f})/{ramp_s},"
                     f"({b + ramp_s:.3f}-t)/{ramp_s})))")
    return "+".join(parts) or None


def bed_gain_db(speech_lufs, bed_lufs, below=BELOW_SPEECH_LU):
    """The static gain that seats the bed `below` LU under the speech, or None
    when either side is unmeasurable — a bed placed by guess is either inaudible
    or on top of the dialogue, so it declines (score_mix's rule). Pure."""
    if speech_lufs is None or speech_lufs <= -69.0:
        return None
    if bed_lufs is None or bed_lufs <= SILENT_LUFS:
        return None
    g = (speech_lufs - below) - bed_lufs
    return round(max(GAIN_MIN_DB, min(GAIN_MAX_DB, g)), 1)


def mix_filter(gain_db, lines, *, picture_s=None, duck_db=DUCK_DB, ramp_s=RAMP_S, sr=MIX_SR,
               limit=LIMIT, attack_ms=LIMIT_ATTACK_MS):
    """The filtergraph: input 0 is the take, input 1 the stripped bed. The bed
    at `gain_db`, dipped `duck_db` under every line; the take untouched; summed
    without normalisation (amix's default divides by the input count, which
    would take 6 dB off the dialogue for the crime of having a room under it);
    a limiter as a ceiling. `duration=first`: the take decides the length.

    Two corrections after the limiter, both measured on a real locked take:
    the attack is trimmed off the head (the lookahead delays the words by it,
    and 4.4.2 has no `latency` switch), and with `picture_s` the track is padded
    and cut to the PICTURE'S length. Without that the limiter's flush and the
    AAC encoder's last frame left the audio 25 ms past the picture (8.608 s on a
    8.583 s take), and an assembled cut joins each take at its CONTAINER end —
    every bedded block would have pushed the next one late. Pure."""
    g = 10 ** (gain_db / 20)
    gate = gate_expr(lines, ramp_s)
    if gate:
        duck = 10 ** (-duck_db / 20)
        vol = f"volume='{g:.6f}*(1-(1-{duck:.4f})*min(1,{gate}))':eval=frame"
    else:
        vol = f"volume={g:.6f}"
    tail = f",atrim=start={attack_ms / 1000:.6f},asetpts=PTS-STARTPTS"
    if picture_s:
        tail += f",apad,atrim=end={float(picture_s):.6f}"
    return (f"[1:a]aresample={sr},{vol},aformat=channel_layouts=stereo[bed];"
            f"[0:a]aresample={sr},aformat=channel_layouts=stereo[dx];"
            f"[dx][bed]amix=inputs=2:normalize=0:duration=first,"
            f"alimiter=limit={limit}:attack={attack_ms}:release=50{tail}[a]")


def picture_seconds(path):
    """The video stream's own duration in seconds, or None. The container's is
    the LONGER of the streams, so it cannot be the bound for the audio."""
    try:
        r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0",
                            "-show_entries", "stream=duration", "-of", "csv=p=0", path],
                           capture_output=True, text=True, timeout=60)
        v = float((r.stdout or "").strip().splitlines()[0])
        return v if v > 0 else None
    except (ValueError, IndexError, OSError, subprocess.SubprocessError):
        return None


def speech_lufs(take, lines):
    """The take's loudness over its lines (their spans concatenated), else the
    whole take's integrated loudness. The latter is close for a locked take:
    between the lines there is only the -44 LUFS room tone, which the meter's
    relative gate drops."""
    spans = [(l["t0"], l["t1"]) for l in lines or [] if l["t1"] > l["t0"]]
    if spans:
        parts = "".join(f"[0:a]atrim={a:.3f}:{b:.3f},asetpts=PTS-STARTPTS[s{i}];"
                        for i, (a, b) in enumerate(spans))
        cat = ("".join(f"[s{i}]" for i in range(len(spans)))
               + f"concat=n={len(spans)}:v=0:a=1,ebur128=peak=true[o]")
        try:
            err = subprocess.run(
                ["ffmpeg", "-nostdin", "-v", "info", "-i", take, "-filter_complex",
                 parts + cat, "-map", "[o]", "-f", "null", "-"],
                capture_output=True, text=True, timeout=300).stderr
            i, _ = media.parse_loudness(err)
            if i is not None and i > -69.0:
                return i
        except Exception:  # noqa: BLE001 — fall through to the whole take
            pass
    i, _ = media.loudness(take)
    return i


def demucs_python():
    """The interpreter that runs Demucs, or None: `DEMUCS_PYTHON`, else the
    venv infra/install_demucs.sh makes, when it is there."""
    p = os.environ.get("DEMUCS_PYTHON") or DEFAULT_DEMUCS_PYTHON
    return p if os.path.isfile(p) and os.access(p, os.X_OK) else None


def devoice(src, out_wav, *, python=None, timeout=DEMUCS_TIMEOUT_S):
    """Strip every voice from `src` into `out_wav`: Demucs htdemucs split into
    vocals / no_vocals, keeping no_vocals — the effects test's exact command.
    GPU when the venv's torch sees one, then once more on the CPU (a render
    still resident on the card can leave too little for it). Raises with the
    reason; the caller fails open."""
    py = python or demucs_python()
    if not py:
        raise RuntimeError("voice stripping (Demucs) is not installed here — run "
                           "infra/install_demucs.sh, or set DEMUCS_PYTHON")
    tmp = tempfile.mkdtemp(prefix="qamba_devoice_")
    env = dict(os.environ)
    th = os.environ.get("DEMUCS_TORCH_HOME") or (
        DEFAULT_TORCH_HOME if os.path.isdir(DEFAULT_TORCH_HOME) else None)
    if th:
        env["TORCH_HOME"] = th
    try:
        wav = os.path.join(tmp, "bed.wav")
        media.run_ff(["-i", src, "-ar", "44100", "-ac", "2", wav], "devoice input")
        last = ""
        for device in ([], ["-d", "cpu"]):
            try:
                r = subprocess.run(
                    [py, "-m", "demucs", "--two-stems=vocals", "-n", DEMUCS_MODEL,
                     "-o", tmp, *device, wav],
                    stdin=subprocess.DEVNULL, capture_output=True, text=True,
                    timeout=timeout, env=env)
            except subprocess.TimeoutExpired:
                last = f"timed out after {timeout}s"
                continue
            stem = os.path.join(tmp, DEMUCS_MODEL, "bed", "no_vocals.wav")
            if r.returncode == 0 and os.path.exists(stem):
                shutil.copyfile(stem, out_wav)
                return out_wav
            last = " ".join((r.stderr or r.stdout or "").split())[-300:]
        raise RuntimeError(f"Demucs failed: {last or 'no output'}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def mix(take, bed, out, lines, gain_db, *, cancel_check=None):
    """Lay the stripped bed under the take -> `out` (picture copied, AAC 192k
    stereo — what the master pass writes), ending on the picture's last frame."""
    f = mix_filter(gain_db, lines, picture_s=picture_seconds(take))
    media.run_ff(["-i", take, "-i", bed, "-filter_complex", f,
                  "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac",
                  "-b:a", "192k", "-movflags", "+faststart", out],
                 "dialogue bed mix", cancel_check=cancel_check)
    return out


def _stage_take(take, jid):
    """Copy the take into ComfyUI's input dir for MMAudio to read. The name
    carries the job id, which is what `staging.sweep_job` collects it by."""
    root = os.environ.get("COMFY_ROOT", "/home/ubuntu/ComfyUI")
    name = f"qamba_dbed_{jid}.mp4"
    shutil.copyfile(take, os.path.join(root, "input", name))
    return name


def render(take, *, prompt, seed, jid, on_tick=None):
    """MMAudio over the finished take -> a local mp3 of the new soundtrack.

    The graph is `v2a_gen`'s (graphs.mmaudio_graph, whose sampler already
    offloads its models after the pass, so nothing is left beside the next
    block's H3). Imports are local: this runs inside the master pass, and a
    module import here would drag ComfyUI's client into anything that only
    wants the pure half."""
    import comfy
    import graphs
    import mmaudio_spec as MS
    import resolve as R
    from handlers.images import _node_spec
    from handlers.v2a import _require_nodes
    _require_nodes()
    entry = R.v2a_model(MODEL_KEY)
    dur = int(media.probe(take).get("duration_ms") or 8000)
    seconds = MS.clamp_seconds(dur, entry.get("max_seconds"))
    built = graphs.mmaudio_graph(
        entry, video=_stage_take(take, jid), prompt=prompt, negative=NEGATIVE,
        seconds=seconds, seed=int(seed) & 0x7FFFFFFF, steps=STEPS, cfg=CFG,
        node_spec=_node_spec("MMAudioModelLoader"),
        feature_spec=_node_spec("MMAudioFeatureUtilsLoader"),
        sampler_spec=_node_spec("MMAudioSampler"))
    pid = comfy.submit(built["graph"])
    outputs = comfy.wait(pid, on_tick=on_tick, timeout=1800)
    out = os.path.join(tempfile.gettempdir(), f"{jid}_dbed_raw.mp3")
    comfy.fetch_output(outputs, built["outputs"], out)
    return out


def apply(take, *, params, delivered_locked, lines, beats, env_sound="", seed=0, jid,
          render_fn=None, devoice_fn=None, log=print, cancel_check=None, on_tick=None):
    """Give a locked take its bed.

    -> {"path": what to publish, "meta": for the take's asset (None when no bed
    was asked for), "bed": the stripped bed's local file or None, "temps":
    files the caller removes}. Never raises: every failure publishes the take
    as rendered and says why in `meta.skipped`."""
    res = {"path": take, "meta": None, "bed": None, "temps": []}
    if not wanted(params, delivered_locked):
        return res
    meta = {"backend": "mmaudio", "model": MODEL_KEY}
    res["meta"] = meta
    if devoice_fn is None and not demucs_python():
        # Checked BEFORE the render: MMAudio's GPU time buys nothing that can be
        # laid under dialogue without the strip. The fix is named for the plane
        # it applies to — a shell script is not advice for a laptop.
        meta["skipped"] = (
            "this machine has no voice-stripping step (Demucs) for the effects bed yet — "
            "the take ships the recording over its room tone"
            if os.environ.get("MODEL_TIER") == "desktop" else
            "voice stripping (Demucs) is not installed on this worker — the take ships "
            "the recording over its room tone; run infra/install_demucs.sh to give "
            "locked dialogue its effects bed")
        log(f"dialogue bed skipped: {meta['skipped']}")
        return res
    tmp = tempfile.gettempdir()
    try:
        secs = seconds_lines(lines)
        prompt = prompt_for(beats, env_sound)
        raw = (render_fn or render)(take, prompt=prompt, seed=seed, jid=jid,
                                    on_tick=on_tick)
        res["temps"].append(raw)
        stripped = os.path.join(tmp, f"{jid}_dbed_dv.wav")
        res["temps"].append(stripped)
        (devoice_fn or devoice)(raw, stripped)
        bed_i, _ = media.loudness(stripped)
        sp = speech_lufs(take, secs)
        g = bed_gain_db(sp, bed_i)
        meta.update({"prompt": prompt, "seed": int(seed) & 0x7FFFFFFF, "stripped": True,
                     "speech_lufs": sp, "bed_lufs": bed_i, "below_speech_lu": BELOW_SPEECH_LU,
                     "duck_db": DUCK_DB, "lines": len(secs)})
        if g is None:
            meta["skipped"] = ("the bed came back silent once its voices were stripped"
                               if bed_i is None or bed_i <= SILENT_LUFS
                               else "the take's speech could not be measured")
            log(f"dialogue bed skipped: {meta['skipped']}")
            return res
        out = os.path.join(tmp, f"{jid}_dbed.mp4")
        res["temps"].append(out)
        mix(take, stripped, out, secs, g, cancel_check=cancel_check)
        meta["gain_db"] = g
        res.update(path=out, bed=stripped)
        log(f"dialogue bed: MMAudio + Demucs, bed {bed_i:.1f} LUFS placed {g:+.1f} dB "
            f"({BELOW_SPEECH_LU:.0f} LU under {sp:.1f} LUFS speech), dipped {DUCK_DB:.0f} dB "
            f"under {len(secs)} line(s)")
        return res
    except Exception as e:  # noqa: BLE001 — the room is optional, the render is not
        # …but a CANCEL is not a failure of the bed: the trim's cancel check
        # (InterruptedError) and ComfyUI's tick (comfy.Canceled) both end the job.
        if isinstance(e, InterruptedError) or type(e).__name__ == "Canceled":
            raise
        meta["skipped"] = f"{type(e).__name__}: {e}"[:300]
        log(f"dialogue bed skipped: {meta['skipped']}")
        return res
