"""Narration in a stock voice, on an engine that still exists.

OpenAI shut `gpt-4o-mini-tts`, `tts-1` and `tts-1-hd` down on 2027-01-06, and
its `/v1/audio/speech` endpoint has no model left: the replacement it names is
a Realtime conversation model that its own page says "may not match your text
word for word", which rules it out for a line, a caption or a voice reference.

The six preset NAMES outlive it. They are on `voices.openai_voice` rows, on
finished assets, in saved character sheets and in jobs waiting to be retried,
so each one is mapped here to the nearest ElevenLabs library voice
(`dialogue_synth.VOICE_TABLE`, by name so an id lives in one place), with a
description a LOCAL engine can design from when there is no ElevenLabs key.

A CHARACTER is never sent here for a voice reference: `handlers/tts` gives one
the voice they are cast in, or casts them. This is for lines nobody is.
"""
from status import log

# preset -> (ElevenLabs library voice, what a local engine designs it from)
PRESETS = {
    "alloy": ("Elara", "A woman, speaking English: a clear, neutral, even voice."),
    "echo": ("Finley", "A man, speaking English: a crisp, steady, precise voice."),
    "fable": ("Eldrin", "A man, speaking British English: a warm storyteller's voice."),
    "onyx": ("Sawyer", "A man, speaking English: a deep, low, unhurried voice."),
    "nova": ("Elowen", "A young woman, speaking English: a bright, quick, energetic voice."),
    "shimmer": ("Talia", "A woman, speaking English: a soft, light, breathy voice."),
    # Three more the v1 studio's voice form offers.
    "ash": ("Lawrence", "A young man, speaking English: a confident, direct voice."),
    "sage": ("Alicia", "A woman, speaking English: a calm, clear, courteous voice."),
    "coral": ("Florence", "A woman, speaking English: a smooth, warm, measured voice."),
}
DEFAULT = "alloy"


def preset(name):
    """A known preset name; anything else is the neutral one, as it always was."""
    n = str(name or "").strip().lower()
    return n if n in PRESETS else DEFAULT


def el_voice_id(name):
    import dialogue_synth as ds
    want = PRESETS[preset(name)][0]
    return next(row[0] for row in ds.VOICE_TABLE if row[1] == want)


def description(name):
    return PRESETS[preset(name)][1]


def no_engine(ds):
    """The refusal when nothing here can speak, naming what would."""
    return (f"OpenAI's text-to-speech was shut down, and there is "
            f"{ds.no_engine_reason()}. Add an ElevenLabs key, or set up a "
            f"speech engine")


def engine():
    """Who narrates: ElevenLabs where there is a key, else a local engine that
    can design a voice. Raises the reason when there is neither."""
    import dialogue_synth as ds
    provider, why = ds.resolve_provider("elevenlabs", log=log)
    if not provider:
        raise RuntimeError(no_engine(ds))
    if why:
        log(f"narration: {why}")
    return provider


def speak(text, name=None, emotion=None):
    """One narrated line -> (mp3 bytes, provider, voice id)."""
    import dialogue_synth as ds
    provider = engine()
    if provider == "elevenlabs":
        vid = el_voice_id(name)
        return ds._synth(vid, ds._speech_text(text, emotion or "")), provider, vid
    m = ds.ENG.engine(provider)
    vid = f"{provider}:design"
    return (m.to_mp3(m.design(description(name),
                              ds._speech_text(text, emotion or "", vid))),
            provider, vid)
