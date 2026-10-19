"""ElevenLabs Voice Design — a voice made from a written description, not
picked from the stock table.

`dialogue_synth.cast_voice` matches a character's prose to the nearest of a
dozen library voices, so every warm young woman in every project is the same
woman. Voice Design generates new voices from the description itself:

  POST /v1/text-to-voice/design  -> three previews, each a `generated_voice_id`
                                    plus the audio of it reading `text`
  POST /v1/text-to-voice         -> one preview saved as an ordinary `voice_id`

A saved voice is the same kind of value as `bible_entries.doc.el_voice_id`, so
nothing downstream changes: `tts` speaks it like any library voice, on v3 or
v4. A preview that is never saved costs only the preview text's characters and
uses no voice slot; saving uses one slot.

Request fields are checked here rather than passed through, for the same
reason `el_settings` checks voice settings: an out-of-range value is a 422
from ElevenLabs after the job has already been claimed, and a silently
dropped one is a voice that did not get the direction it was given.
"""
import base64
import json
import os
import urllib.error
import urllib.request

API = "https://api.elevenlabs.io/v1"
# eleven_ttv_v3 takes audio tags in the preview text and a reference clip;
# multilingual_ttv_v2 is the API's default. Only these two are documented.
DESIGN_MODELS = ("eleven_ttv_v3", "eleven_multilingual_ttv_v2")
DEFAULT_MODEL = "eleven_ttv_v3"
TEXT_RANGE = (100, 1000)          # the endpoint's own limits on `text`
DESCRIPTION_MAX = 1000
RANGES = {"loudness": (-1.0, 1.0), "guidance_scale": (0.0, 100.0),
          "quality": (-1.0, 1.0), "prompt_strength": (0.0, 1.0)}


class DesignError(Exception):
    """Raised with a message the caller can act on."""


def design_body(payload):
    """The `/text-to-voice/design` request for a job payload, checked."""
    desc = str(payload.get("voice_description") or "").strip()
    if not desc:
        raise DesignError("voice_design needs a voice_description")
    if len(desc) > DESCRIPTION_MAX:
        raise DesignError(f"voice_description is {len(desc)} characters; at most {DESCRIPTION_MAX}")
    model = str(payload.get("model_id") or DEFAULT_MODEL)
    if model not in DESIGN_MODELS:
        raise DesignError(f"unknown design model {model!r}; one of {', '.join(DESIGN_MODELS)}")
    body = {"voice_description": desc, "model_id": model}
    text = str(payload.get("text") or "").strip()
    if text:
        lo, hi = TEXT_RANGE
        if not lo <= len(text) <= hi:
            raise DesignError(f"preview text is {len(text)} characters; ElevenLabs takes {lo}–{hi}")
        body["text"] = text
    else:
        body["auto_generate_text"] = True
    for k, (lo, hi) in RANGES.items():
        if payload.get(k) is None:
            continue
        x = float(payload[k])
        if not lo <= x <= hi:
            raise DesignError(f"{k}={x} is outside {lo}–{hi}")
        if k == "prompt_strength" and model != "eleven_ttv_v3":
            raise DesignError("prompt_strength needs eleven_ttv_v3")
        body[k] = x
    if payload.get("seed") is not None:
        body["seed"] = int(payload["seed"]) % 4294967296
    if payload.get("should_enhance") is not None:
        body["should_enhance"] = bool(payload["should_enhance"])
    return body


def save_body(payload):
    """The `/text-to-voice` request that keeps one preview as a voice."""
    gid = str(payload.get("generated_voice_id") or "").strip()
    name = str(payload.get("voice_name") or "").strip()
    desc = str(payload.get("voice_description") or "").strip()
    if not gid or not name or not desc:
        raise DesignError("saving a designed voice needs generated_voice_id, voice_name and voice_description")
    body = {"generated_voice_id": gid, "voice_name": name[:100], "voice_description": desc[:DESCRIPTION_MAX]}
    labels = payload.get("labels")
    if isinstance(labels, dict) and labels:
        body["labels"] = {str(k)[:40]: str(v)[:80] for k, v in list(labels.items())[:10]}
    others = [str(x) for x in (payload.get("played_not_selected_voice_ids") or []) if x and str(x) != gid]
    if others:
        body["played_not_selected_voice_ids"] = others[:10]
    return body


def _post(path, body, timeout=180):
    key = os.environ.get("ELEVENLABS_API_KEY")
    if not key:
        raise DesignError("ELEVENLABS_API_KEY is unset on this worker")
    req = urllib.request.Request(f"{API}{path}", data=json.dumps(body).encode(), method="POST",
                                 headers={"xi-api-key": key, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            h = {k.lower(): v for k, v in r.headers.items()}
            cost = h.get("character-cost")
            return json.loads(r.read()), (int(cost) if str(cost or "").isdigit() else None)
    except urllib.error.HTTPError as e:
        detail = e.read()[:400].decode(errors="replace")
        # 409: a design for this account is already generating; the job fails
        # and its caller retries, rather than this worker sleeping on it
        raise DesignError(f"elevenlabs {path} refused ({e.code}): {detail}") from None


def design(payload):
    """-> (previews [{generated_voice_id, audio(bytes), media_type, duration_s}], text, credits)."""
    body = design_body(payload)
    res, credits = _post("/text-to-voice/design?output_format=mp3_44100_128", body)
    previews = []
    for p in res.get("previews") or []:
        audio = p.get("audio_base_64") or p.get("audio_base64")
        if not p.get("generated_voice_id") or not audio:
            continue
        previews.append({"generated_voice_id": p["generated_voice_id"], "audio": base64.b64decode(audio),
                         "media_type": p.get("media_type") or "audio/mpeg",
                         "duration_s": p.get("duration_secs")})
    if not previews:
        raise DesignError("elevenlabs returned no previews")
    return previews, res.get("text") or body.get("text") or "", credits


def save(payload):
    """-> the saved voice's id."""
    res, _ = _post("/text-to-voice", save_body(payload), timeout=60)
    vid = res.get("voice_id")
    if not vid:
        raise DesignError("elevenlabs saved no voice_id")
    return vid
