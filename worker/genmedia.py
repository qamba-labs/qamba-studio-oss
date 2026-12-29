"""
genmedia.py — storyboard stills (OpenAI gpt-image-1.5) and dialogue audio
(Fish Audio, or a stock narration voice) for the worker.

Keys come from the environment (OPENAI_API_KEY, FISH_API_KEY) — the pod's
own env, or, on the desktop, the key Rust places into the child from the
keychain. The v1 studio's lines use Fish first per project preference; if it
errors (e.g. 402 no-credit) or the voice has no Fish reference, the line is
read in a stock voice (`stock_voices`) so the pipeline still produces audio.
"""
import json, os, subprocess, tempfile, urllib.error, urllib.request

IMG_STYLE = ("dark sci-fi cyberpunk anime style, Ghost-in-the-Shell mood, "
             "cinematic lighting, atmospheric, highly detailed, 16:9 film still")

FISH_API = "https://api.fish.audio"
#: The hosted Fish model, NAMED on every request. The header is optional and
#: an absent or misspelt one is not an error: Fish serves and bills it as
#: `s3-pro`. `s2-pro` is what the catalogue's `fish-s2` row says it is.
FISH_MODEL = "s2-pro"


def _openai():
    from openai import OpenAI
    return OpenAI(api_key=os.environ["OPENAI_API_KEY"])


def generate_image(prompt, ref_image_paths=None, size="1536x1024", quality="medium",
                   style=IMG_STYLE):
    """
    Return PNG bytes for a storyboard still. When the shot has linked reference
    images, use the OpenAI image-EDIT endpoint with those references as visual
    inputs so the character + environment are carried into the still; otherwise
    fall back to plain text-to-image.

    `style` is appended to the prompt — pass a different one (or "") for
    reference art, which shouldn't inherit the storyboard's cyberpunk look.
    """
    import base64
    oai = _openai()
    suffix = f". {style}" if style else ""
    if ref_image_paths:
        full = (f"{prompt}. Keep the main character's appearance and the environment "
                f"consistent with the provided reference images{suffix}")
        files = [open(p, "rb") for p in ref_image_paths]
        try:
            r = oai.images.edit(model="gpt-image-1.5", image=files, prompt=full,
                                size=size, quality=quality)
        finally:
            for f in files:
                try: f.close()
                except Exception: pass
    else:
        full = f"{prompt}{suffix}"
        r = oai.images.generate(model="gpt-image-1.5", prompt=full,
                                size=size, quality=quality)
    return base64.b64decode(r.data[0].b64_json)


def _mp3_duration(data):
    with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as f:
        f.write(data); path = f.name
    try:
        out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                              "format=duration", "-of", "default=nw=1:nk=1", path],
                             capture_output=True, text=True)
        return round(float(out.stdout.strip() or 0), 2)
    except Exception:
        return 0.0
    finally:
        try: os.remove(path)
        except OSError: pass


def fish_tts(text, reference_id):
    """One line in a registered Fish Audio voice -> mp3 bytes. Raises.

    Over plain urllib, NOT `fish_audio_sdk`: that package is in no requirements
    file here, so the import failed on every machine and the caller's fallback
    then read the line in OpenAI's stock voice — a cloned voice that was never
    once the clone, with only a log line to say so.
    """
    key = os.environ.get("FISH_API_KEY")
    if not key:
        raise RuntimeError("Fish Audio needs a Fish Audio key — add one under "
                           "API keys")
    req = urllib.request.Request(
        f"{FISH_API}/v1/tts", method="POST",
        data=json.dumps({"text": text, "reference_id": reference_id,
                         "format": "mp3"}).encode(),
        headers={"Content-Type": "application/json", "model": FISH_MODEL,
                 "Authorization": f"Bearer {key}"})
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        # Their own sentence: out of credit (402), a deleted voice (400).
        detail = (e.read() or b"")[:300].decode("utf-8", "replace")
        raise RuntimeError(f"Fish Audio refused the line ({e.code}) {detail}".strip()) from None


def generate_audio(text, *, emotion=None, fish_reference_id=None, stock_voice="alloy"):
    """
    The v1 studio's line -> (mp3_bytes, duration_sec, provider). Fish Audio
    first (per project preference) when a key + reference exist, else a stock
    voice. `stock_voice` is a preset name off `voices.openai_voice`; the column
    keeps its name and `stock_voices` says who reads it now.

    A CLONE never comes through here: it calls `fish_tts` and fails when Fish
    does, because a stranger's voice sounds exactly like a clone gone wrong.
    """
    line = text.strip() or "..."
    if os.environ.get("FISH_API_KEY") and fish_reference_id:
        try:
            data = fish_tts(f"[{emotion}] {line}" if emotion else line, fish_reference_id)
            return data, _mp3_duration(data), "fish"
        except Exception as e:  # noqa: BLE001 — a stock read beats no audio here
            print(f"[genmedia] Fish TTS failed ({e}); using a stock voice", flush=True)
    import stock_voices
    data, provider, _voice = stock_voices.speak(line, stock_voice, emotion)
    return data, _mp3_duration(data), provider
