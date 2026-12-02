"""Fish Audio Drama 3 on the pod — voice CLONING and cast lines (2026-11-22).

Drama 3 is a 35B mixture-of-experts TTS (3B active per token, FP8 experts,
37 GB of engine weights) served by SGLang-Omni (`sgl-omni serve`, its own venv
at /data/venvs/drama, unit `drama-tts`, 127.0.0.1:7880). The wire is the
OpenAI-shaped `/v1/audio/speech` plus Drama's own `references` list:

    {"input": text, "response_format": "wav",
     "references": [{"audio_path": <path on this box>, "text": <transcript>}]}

WHAT IT IS FOR, and what it is not. It clones a voice from a clip and its
transcript (zero-shot, no registration) and reads bracketed POINT TAGS in the
text — `[sighs]`, `[laughs]` — where the event should land. It has NO voice
design from prose, so it can never cast a character from `doc.voice` on its
own: `CAN_DESIGN = False` keeps it out of `voice_engines.available()` and
therefore out of plan-time casting. It speaks a voice that already exists —
a `voice_clones` sample, or a cast member's designed Breeze/Qwen clip.

THE SAME SURFACE AS `qwen_voice`, name for name, so `voice_engines` dispatches
to it with a dict lookup, and the same parking rule: it shares the render GPU.
It is much bigger than the other two (~37 GB of weights + KV cache + vocoder),
so the server is capped at about half the card (`--tts_engine.gpu_memory_
fraction`, set in the unit) and `ensure_up` asks ComfyUI to release its models
before starting the unit — a 37 GB load beside a resident H3 is an OOM.

OUTPUT IS 24 kHz MONO, by conversion. Drama's vocoder writes its own rate; the
exchange assembler (`concat_wavs`) lays clips end to end with no resample and
asserts every local engine shares `LOCAL_SAMPLE_RATE`, so the WAV is resampled
here once rather than every caller learning a second rate.

LICENCE: Fish Audio Research Licence — research and non-commercial by default;
commercial use needs Fish Audio's licence. The studio offers it to all members
on the owner's decision (2026-11-22) with "Built with Fish Audio" credited on
the row.
"""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
import wave

try:
    import fcntl
except ImportError:          # Windows: no client-side lock, see `_flock`
    fcntl = None

import gpu_park

SAMPLE_RATE = 24000
LOCK_PATH = os.path.join(tempfile.gettempdir(), "drama-tts.lock")
HOLD_PATH = os.path.join(tempfile.gettempdir(), "drama-tts-hold.lock")
LABEL = "drama-tts"
MODEL_ID = "fishaudio-drama-3"
#: No voice design from prose — see the module docstring.
CAN_DESIGN = False
#: A cloned line takes no separate instruction; delivery rides as a point tag
#: inside the text, which `dialogue_synth` places for tag engines.
SUPPORTS_DIRECTION = False
#: Point tags in square brackets, like ElevenLabs v3.
EVENT_STYLE = "brackets"
#: Each reference may be at most 60 s (server default); a longer one is a 400.
MAX_REFERENCE_S = 60.0

GPU_BUSY_PATH = (os.environ.get("DRAMA_GPU_BUSY_PATH")
                 or os.environ.get("BREEZE_GPU_BUSY_PATH")
                 or os.path.join(tempfile.gettempdir(), "qamba-gpu-busy"))
UNIT = os.environ.get("DRAMA_UNIT")
if UNIT is None:
    UNIT = "drama-tts"
WAIT_FOR_GPU_S = int(os.environ.get("DRAMA_WAIT_S") or 900)
# The server captures CUDA graphs on startup and loads 37 GB off gp3 at
# ~125 MB/s on a cold page cache: five minutes is the floor, not a margin.
START_WAIT_S = int(os.environ.get("DRAMA_START_WAIT_S") or 600)
COMFY_URL = (os.environ.get("COMFY_URL") or "http://127.0.0.1:8188").rstrip("/")
#: Where references are written for the server to read. The unit starts the
#: server with `--allowed-local-media-path` set to this directory, so a local
#: path in a request can name nothing outside it.
REF_DIR = os.environ.get("DRAMA_REF_DIR") or os.path.join(tempfile.gettempdir(), "drama-refs")


def base_url():
    return (os.environ.get("DRAMA_TTS_URL") or "").rstrip("/")


def enabled():
    return bool(base_url())


def health(timeout=5):
    if not enabled():
        return None
    try:
        with urllib.request.urlopen(f"{base_url()}/health", timeout=timeout) as r:
            return r.status == 200
    except Exception:  # noqa: BLE001 — "not answering" is the answer
        return None


def not_serving_reason():
    if enabled():
        return (f"Fish Audio Drama 3 is configured at {base_url()} but is not "
                f"answering — start it, or check its log")
    return ("Fish Audio Drama 3 is not serving on this box — run "
            "infra/install_drama_tts.sh, then set DRAMA_TTS_URL")


def _local_service():
    u = base_url()
    return bool(UNIT) and ("127.0.0.1" in u or "localhost" in u)


def _systemctl(verb):
    try:
        r = subprocess.run(["sudo", "-n", "systemctl", verb, UNIT],
                           capture_output=True, timeout=60)
        return r.returncode == 0
    except Exception:  # noqa: BLE001
        return False


def _active():
    try:
        r = subprocess.run(["systemctl", "is-active", UNIT],
                           capture_output=True, text=True, timeout=15)
        return r.stdout.strip() == "active"
    except Exception:  # noqa: BLE001
        return False


def park(log=print):
    return gpu_park.park(sys.modules[__name__], log=log)


def unpark():
    gpu_park.unpark(sys.modules[__name__])


def gpu_busy():
    return gpu_park.busy(sys.modules[__name__])


def _free_comfy(log=print):
    """Ask ComfyUI to drop its resident models before a 37 GB load.

    Never raises: a ComfyUI that is down holds nothing, and one that refuses
    leaves the unit to fail its own start with a log that says so."""
    try:
        req = urllib.request.Request(
            f"{COMFY_URL}/free", data=json.dumps(
                {"unload_models": True, "free_memory": True}).encode(),
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=30):
            pass
        log(f"{LABEL}: asked ComfyUI to free its models before loading")
    except Exception as e:  # noqa: BLE001
        log(f"{LABEL}: could not ask ComfyUI to free memory ({e}) — starting anyway")


def ensure_up(wait_s=None, log=print, _sleep=time.sleep, hold=None):
    if not health() and _local_service() and not _active():
        _free_comfy(log)
    return gpu_park.ensure_up(sys.modules[__name__], wait_s=wait_s, log=log,
                              _sleep=_sleep, hold=hold)


_warned = set()


def _warn_once(key, msg, log=print):
    if key not in _warned:
        _warned.add(key)
        log(msg)


def _flock(stack, log=print):
    """Best-effort client lock — `qwen_voice._flock`'s reasoning exactly."""
    if fcntl is None:
        return
    try:
        lk = stack.enter_context(open(LOCK_PATH, "a+"))
        fcntl.flock(lk, fcntl.LOCK_EX)
        stack.callback(fcntl.flock, lk, fcntl.LOCK_UN)
    except OSError as e:
        _warn_once("lock", f"{LOCK_PATH} is not usable ({e}) — continuing "
                           f"without the client-side lock", log)


def _wav(pcm, rate=SAMPLE_RATE):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


def _resample(audio_bytes):
    """Whatever the vocoder wrote -> 24 kHz mono s16 WAV.

    ffmpeg emits RAW PCM here and the header is written by `_wav`: a WAV
    written to a pipe cannot be seeked back to fill in its sizes, so ffmpeg
    leaves them at 0xFFFFFFFF and `wav_duration_ms` then read every line as
    ~25 hours long (measured on the first live run, 2026-11-22) — which is the
    number the planner floors shot durations on."""
    r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", "pipe:0", "-ac", "1",
                        "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1"],
                       input=audio_bytes, capture_output=True, timeout=120)
    if r.returncode != 0 or not r.stdout:
        raise RuntimeError(f"{LABEL}: could not decode the server's audio: "
                           f"{(r.stderr or b'')[-200:].decode(errors='replace')}")
    return _wav(r.stdout)


def _as_ref_file(path):
    """The reference as a WAV this box's server can read, trimmed to the limit.

    The server reads `audio_path` itself, so the file has to be on this box and
    readable by its user; decoding to WAV here also takes the codec question
    off the server, `breeze_tts`'s rule."""
    os.makedirs(REF_DIR, exist_ok=True)
    fd, out = tempfile.mkstemp(suffix=".wav", prefix="ref_", dir=REF_DIR)
    os.close(fd)
    r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", path, "-t",
                        str(MAX_REFERENCE_S), "-ac", "1", "-ar", "44100", out],
                       capture_output=True, timeout=120)
    if r.returncode != 0:
        os.remove(out)
        raise RuntimeError(f"{LABEL}: could not decode reference clip "
                           f"{os.path.basename(path)}: "
                           f"{(r.stderr or b'')[-200:].decode(errors='replace')}")
    os.chmod(out, 0o644)
    return out


def speak(text, *, ref_audio_path=None, ref_text=None, instruction=None,
          seed=42, timeout=600, log=print, previous_takes=None):
    """One line -> 24 kHz mono WAV bytes, cloned from `ref_audio_path`.

    `ref_text` is the clip's transcript; Drama clones from (audio, text) and a
    reference with no transcript is refused rather than guessed. `instruction`
    is dropped (with one line saying so): delivery is a point tag in the text.
    `seed` is accepted for the engine contract and NOT sent — the server
    refuses a request that sets one."""
    if not enabled():
        raise RuntimeError(f"{LABEL}: DRAMA_TTS_URL is unset")
    text = (text or "").strip()
    if not text:
        raise ValueError(f"{LABEL}: empty text")
    if not ref_audio_path:
        raise ValueError(f"{LABEL}: Drama 3 speaks as an existing voice — a "
                         f"reference clip is required")
    if not (ref_text or "").strip():
        raise ValueError(f"{LABEL}: the reference clip has no transcript — Drama "
                         f"clones from the clip AND what it says")
    if (instruction or "").strip():
        _warn_once("direct", f"{LABEL}: a cloned line takes no separate "
                             f"instruction — delivery rides as a [tag] in the text", log)
    ref = _as_ref_file(ref_audio_path)
    body = {"input": text, "response_format": "wav",
            "references": [{"audio_path": ref, "text": ref_text.strip()}]}
    if previous_takes:
        body["previous_takes"] = [str(t) for t in previous_takes if str(t).strip()]
    req = urllib.request.Request(f"{base_url()}/v1/audio/speech",
                                 data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with contextlib.ExitStack() as stack:
            _flock(stack, log)
            ensure_up(log=log, hold=stack)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
    finally:
        with contextlib.suppress(OSError):
            os.remove(ref)
    wav_bytes = _resample(raw)
    if wav_duration_ms(wav_bytes) < 100:
        raise RuntimeError(f"{LABEL}: server returned no audio for '{text[:40]}'")
    return wav_bytes


def design(instruction, text, *, seed=42, language=None, log=print):
    raise NotImplementedError(
        "Fish Audio Drama 3 cannot design a voice from a description — clone "
        "one (Voice clones) or speak as a cast member whose voice already exists")


def to_mp3(wav_bytes, *, rate=44100, bitrate="128k"):
    r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "wav", "-i", "pipe:0",
                        "-ar", str(rate), "-ac", "1", "-c:a", "libmp3lame",
                        "-b:a", bitrate, "-f", "mp3", "pipe:1"],
                       input=wav_bytes, capture_output=True, timeout=120)
    if r.returncode != 0 or not r.stdout:
        raise RuntimeError(f"{LABEL}: mp3 encode failed: "
                           f"{(r.stderr or b'')[-200:].decode(errors='replace')}")
    return r.stdout


def wav_duration_ms(wav_bytes):
    with wave.open(io.BytesIO(wav_bytes), "rb") as w:
        return int(round(w.getnframes() * 1000 / w.getframerate()))


def concat_wavs(parts, *, gap_ms=350, lead_ms=0):
    """Byte-for-byte `qwen_voice.concat_wavs`: every local engine is 24 kHz
    mono s16le, so an exchange mixing engines assembles in one pass."""
    import qwen_voice
    return qwen_voice.concat_wavs(parts, gap_ms=gap_ms, lead_ms=lead_ms)


def write_temp(data, suffix=".wav"):
    fd, path = tempfile.mkstemp(suffix=suffix)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    return path
