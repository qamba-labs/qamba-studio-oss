"""Audio analysis for take review: deterministic DSP first, ASR second.

No LLM decides whether audio clips or a line was cut off — those are
measurements. ffmpeg computes loudness/silence/clipping; faster-whisper
yields word timestamps that contract.compare_dialogue judges against the
expected lines. Every layer degrades gracefully: a pod without the ASR
package still gets the DSP report and a note saying transcription was
unavailable, never a failed review job.
"""
import json
import math
import re
import subprocess

from status import log


def _run(args):
    return subprocess.run(["ffmpeg", "-v", "info", *args, "-f", "null", "-"],
                          capture_output=True, text=True).stderr


def parse_ebur128(stderr):
    """The LAST matches win: ffmpeg's running meter prints an `I:` line per
    frame starting at -70 LUFS while loudness accumulates, and the summary
    block at the end holds the real integrated value. Grabbing the first
    match scored every take 'silent' (live blocks 0 and its retake both
    'measured' -70 with a -4.6 dBFS peak — a contradiction)."""
    out = {}
    ints = re.findall(r"I:\s*(-?[\d.]+)\s*LUFS", stderr)
    if ints:
        out["integrated_lufs"] = float(ints[-1])
    peaks = re.findall(r"Peak:\s*(-?[\d.]+)\s*dBFS", stderr)
    if peaks:
        out["true_peak_dbfs"] = float(peaks[-1])
    return out


def dsp_metrics(path, content_ms):
    """Loudness, clipping, silence — the boring truths."""
    out = {}
    try:
        out.update(parse_ebur128(_run(["-i", path, "-af", "ebur128=peak=true"])))
    except Exception as e:  # noqa: BLE001
        log(f"audioqa ebur128 failed: {e}")
    silences = []
    try:
        err = _run(["-i", path, "-af", "silencedetect=noise=-38dB:d=0.9"])
        for s, e in re.findall(r"silence_start: ([\d.]+)[\s\S]*?silence_end: ([\d.]+)", err):
            silences.append([round(float(s), 2), round(float(e), 2)])
    except Exception as e:  # noqa: BLE001
        log(f"audioqa silencedetect failed: {e}")
    out["silence_gaps"] = silences
    issues = []
    # Evidence windows (ms, take clock): a loudness or peak figure is a
    # property of the whole take and says so ("whole-take" is a MEASURED
    # basis here — the meter read all of it); a silence gap is localised.
    whole = {"evidence_ms": [0, int(content_ms or 0)],
             "evidence": {"source": "dsp", "basis": "whole-take"}}
    if out.get("integrated_lufs") is not None and out["integrated_lufs"] < -38:
        issues.append({"code": "SILENT_TAKE", "severity": "high",
                       "detail": f"integrated loudness {out['integrated_lufs']:.1f} LUFS — "
                                 f"effectively silent", **whole})
    if out.get("true_peak_dbfs") is not None and out["true_peak_dbfs"] > -0.1:
        issues.append({"code": "CLIPPING", "severity": "medium",
                       "detail": f"true peak {out['true_peak_dbfs']:.2f} dBFS", **whole})
    long_gaps = [g for g in silences if g[1] - g[0] > max(2.5, content_ms / 4000)]
    if long_gaps:
        issues.append({"code": "LONG_SILENCE", "severity": "low",
                       "detail": f"{len(long_gaps)} silence gap(s) over "
                                 f"{max(2.5, content_ms / 4000):.1f}s: {long_gaps[:3]}",
                       "evidence_ms": [int(round(long_gaps[0][0] * 1000)),
                                       int(round(long_gaps[0][1] * 1000))],
                       "evidence": {"source": "dsp", "basis": "measured"}})
    return out, issues


def merge_spans(spans, pad_s=0.15):
    """[(t0_s, t1_s)] -> sorted, padded, merged [[a, b]]. Pure."""
    sp = sorted((max(0.0, float(a) - pad_s), float(b) + pad_s)
                for a, b in spans or [] if a is not None and b is not None and b > a)
    out = []
    for a, b in sp:
        if out and a <= out[-1][1]:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return out


# Below this much speech an integrated reading is one or two 400 ms gating
# blocks — too few to trust as the take's dialogue level.
SPEECH_MIN_S = 0.8


def speech_filter(spans):
    """The ffmpeg -af chain that keeps only the speech spans and meters them.
    Pure, so the expression (commas inside single quotes — a bare comma
    would split the filterchain) is testable without the binary."""
    expr = "+".join(f"between(t,{a:.3f},{b:.3f})" for a, b in spans)
    return f"aselect='{expr}',asetpts=N/SR/TB,ebur128"


def speech_loudness(path, spans, pad_s=0.15):
    """Integrated loudness (LUFS) over the SPEECH spans only — the take's
    dialogue level, which is what a mix levels dialogue by.

    The whole-take integrated reading is not that: a fight's impacts or a
    storm bed lift it and a sparse line in a quiet room sinks it, and H3's
    regenerated audio varies block to block by up to 15 dB (Undertow EP01's
    lines spanned -27..-12 dBFS). Levelling each dialogue clip to one target
    needs the speech measured by itself. None when too little speech was
    matched to measure."""
    merged = merge_spans(spans, pad_s)
    # A take of SHORT lines ("Huh." / "That's new.") has too little matched
    # speech to meter at the usual padding; widen the window around the same
    # lines before giving up (OWNER_DECISIONS_v2 item 12). Still anchored on
    # the ASR's spans, so it reads the lines and a little of their room.
    for wider in (0.4, 0.8):
        if sum(b - a for a, b in merged) >= SPEECH_MIN_S:
            break
        merged = merge_spans(spans, max(pad_s, wider))
    if sum(b - a for a, b in merged) < SPEECH_MIN_S:
        return None
    try:
        return parse_ebur128(_run(["-i", path, "-af", speech_filter(merged)])).get(
            "integrated_lufs")
    except Exception as e:  # noqa: BLE001 — a measurement, never fatal
        log(f"audioqa speech loudness failed: {e}")
        return None


_ASR = {}


def transcribe_window(path, t0_s, t1_s):
    """Word-level ASR of ONE window of a take — VAD off (a short window is mostly the line) and
    unprimed, words re-stamped on the take's clock. For re-hearing a line the whole-take pass
    flagged (contract.relisten_dialogue). None when the model is unavailable."""
    import os
    import tempfile
    try:
        if "model" not in _ASR:
            from faster_whisper import WhisperModel
            _ASR["model"] = WhisperModel("small", device="cpu", compute_type="int8")
        fd, wav = tempfile.mkstemp(suffix=".wav")
        os.close(fd)
        try:
            subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-y", "-ss", f"{t0_s:.3f}",
                            "-t", f"{max(0.1, t1_s - t0_s):.3f}", "-i", path, "-ac", "1",
                            "-ar", "16000", wav], capture_output=True, check=True)
            segments, _info = _ASR["model"].transcribe(
                wav, word_timestamps=True, vad_filter=False, language="en", beam_size=5)
            return [{"word": w.word, "start": round(t0_s + w.start, 3), "end": round(t0_s + w.end, 3),
                     **_prob(w)}
                    for seg in segments for w in (seg.words or [])]
        finally:
            try:
                os.remove(wav)
            except OSError:
                pass
    except Exception as e:  # noqa: BLE001 — an analyzer, not a gate
        log(f"audioqa transcribe_window unavailable: {e}")
        return None


def transcribe(path):
    """Word-level ASR via faster-whisper (small, int8, CPU — a 15s clip takes
    seconds and never touches the render GPU). Returns (words, text) or
    (None, None) when the package or model is unavailable."""
    try:
        if "model" not in _ASR:
            from faster_whisper import WhisperModel
            _ASR["model"] = WhisperModel("small", device="cpu", compute_type="int8")
        segments, _info = _ASR["model"].transcribe(
            path, word_timestamps=True, vad_filter=True, language="en")
        words, text = [], []
        for seg in segments:
            text.append(seg.text)
            for w in seg.words or []:
                words.append({"word": w.word, "start": round(w.start, 3),
                              "end": round(w.end, 3), **_prob(w)})
        return words, " ".join(t.strip() for t in text).strip()
    except Exception as e:  # noqa: BLE001 — ASR is an analyzer, not a gate
        log(f"audioqa transcribe unavailable: {e}")
        return None, None


def _prob(w):
    """{"p": the ASR's own confidence in one word}, or {} when it gave none.
    The babble gate reads it (reviewer/babble.py): a word the recogniser is
    this unsure of is too often a breath or a room noise it put a word on to
    dip out of a take. Additive — every reader indexes word/start/end."""
    p = getattr(w, "probability", None)
    try:
        return {"p": round(float(p), 3)} if p is not None else {}
    except (TypeError, ValueError):
        return {}


# ------------------------------------------------------------------ the bed --
# The take's sound with its speech cut out: where the babble gate looks for a
# quiet place to put an edge, and where the unrequested-music check listens.
# ONE decode feeds both — 16 kHz mono PCM, a few hundred kilobytes for a block.
PCM_RATE = 16000


def decode_pcm(path, rate=PCM_RATE):
    """The take's audio as 16-bit mono PCM samples (an `array('h')`), or None
    when ffmpeg cannot read it. Never raises — every consumer is advisory."""
    from array import array
    try:
        r = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn", "-ac", "1",
                            "-ar", str(int(rate)), "-f", "s16le", "-"],
                           capture_output=True, timeout=300)
        if r.returncode != 0 or not r.stdout:
            return None
        pcm = array("h")
        pcm.frombytes(r.stdout[:len(r.stdout) - len(r.stdout) % 2])
        return pcm
    except Exception as e:  # noqa: BLE001 — an analyzer, not a gate
        log(f"audioqa pcm decode failed: {e}")
        return None


def rms_envelope(pcm, rate=PCM_RATE, hop_s=0.01):
    """RMS of each `hop_s` hop of 16-bit PCM, full scale 1.0. Pure, stdlib."""
    if not pcm:
        return []
    n = max(1, int(round(rate * hop_s)))
    out = []
    for i in range(0, len(pcm) - n + 1, n):
        seg = pcm[i:i + n]
        out.append(math.sqrt(sum(x * x for x in seg) / n) / 32768.0)
    return out


def bed_spans(speech, content_s, pad_s=0.35):
    """[(t0_s, t1_s)] of speech -> the complementary [[a, b]] inside
    [0, content_s]: what is left of the take once every word is cut out,
    padded. Pure."""
    cut = merge_spans(speech, pad_s)
    out, pos = [], 0.0
    for a, b in cut:
        if a > pos:
            out.append([round(pos, 3), round(min(a, content_s), 3)])
        pos = max(pos, b)
    if content_s > pos:
        out.append([round(pos, 3), round(content_s, 3)])
    return [s for s in out if s[1] - s[0] > 0.0]


def spans_loudness(path, spans, min_s=1.0):
    """Integrated loudness (LUFS) over the given spans of a file, or None when
    they hold less than `min_s` or the meter says nothing — the bed's level,
    metered the way `speech_loudness` meters the lines."""
    if sum(b - a for a, b in spans or []) < min_s:
        return None
    try:
        return parse_ebur128(_run(["-i", path, "-af", speech_filter(spans)])).get(
            "integrated_lufs")
    except Exception as e:  # noqa: BLE001 — a measurement, never fatal
        log(f"audioqa span loudness failed: {e}")
        return None
