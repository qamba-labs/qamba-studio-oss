"""FMT 24: a dialogue-free block closes the speech channel, and speech-like
ambience becomes room tone (research/maestro2/audio-voice.md §5.4, §5.8).

Before it, only a SPEAKING block got a speech close (`_ONLY_THE_LINES`), so a
silent block said nothing about voices — 8 of Undertow's 62 dialogue-free
blocks needed their babble gated out — and a soundscape naming "distant
chatter" asked H3 for speech nobody scripted."""
import h3_prompt as H

CAST = [{"name": "Jonah Okafor", "identity_line": "a tall man in a yellow slicker"}]


def _block(action, *, dialogue=None, sfx="wind", soundscape_hint=None, audio_mode="native"):
    beats = [{"start_ms": 0, "duration_ms": 5000, "camera": "a medium shot",
              "action": action, "dialogue": dialogue or [], "sfx": sfx,
              "meta": {"cast": ["Jonah Okafor"]}}]
    return H.compile_block(
        render_ms=5000, warmup_ms=0, aspect="16:9", style="cinematic", medium="film",
        beats=beats, cast=CAST, environment={"name": "Seawall"}, mode="r2v",
        ref_slots=[{"kind": "character", "name": "Jonah Okafor", "slot": 1}],
        soundscape_hint=soundscape_hint, audio_mode=audio_mode)


def test_a_silent_block_says_no_one_speaks():
    d = _block("Jonah coils the rope and stares at the surge.")["description"]
    assert d.rstrip().endswith(H._NO_SPEECH)
    assert H._ONLY_THE_LINES not in d


def test_a_speaking_block_keeps_its_own_close_and_not_this_one():
    d = _block("Jonah turns.", dialogue=[{"speaker": "Jonah Okafor", "line": "Hold the line."}])["description"]
    assert H._ONLY_THE_LINES in d and H._NO_SPEECH not in d


def test_a_wordless_sound_the_action_asks_for_is_allowed():
    d = _block("Jonah gasps as the wave hits and pants against the rail.")["description"]
    assert d.rstrip().endswith(H._NO_SPEECH + " " + H._NONVERBAL_OK)
    plain = _block("Jonah waits.")["description"]
    assert H._NONVERBAL_OK not in plain


def test_a_locked_track_is_left_alone():
    # there the recording IS the audio and H3 generates none
    d = _block("Jonah waits.", audio_mode="locked")["description"]
    assert H._NO_SPEECH not in d


def test_speech_like_ambience_becomes_room_tone_a_clause_at_a_time():
    s = H.sanitize_sound
    assert s("distant chatter and rain") == "nonverbal room tone and rain"
    assert s("the cafe chatter rises") == "nonverbal room tone"
    assert s("indistinct voices behind the door") == "nonverbal room tone"
    assert s("a murmur of voices from the hall") == "nonverbal room tone"
    assert s("rain murmurs on the glass; the sea murmuring below") == \
        "rain patters on the glass; the sea washes below"
    # a named, scripted source is prose this never touches
    assert s("Sato's voice echoes from the city loudspeakers") == \
        "Sato's voice echoes from the city loudspeakers"
    assert s("their voices echo off the wet tiles") == "their voices echo off the wet tiles"
    assert s("character voices sound natural in the room") == "character voices sound natural in the room"
    assert s(None) is None and s("") == ""


# research/maestro2/director-prompting.md A7: Undertow's own strings, which the
# FMT 24 word table caught one of and broke the grammar of two.
UNDERTOW = [
    ("Rain, market voices, and distant sirens mix beneath the storm.",
     "Rain, nonverbal room tone, and distant sirens mix beneath the storm."),
    ("Laundry stirs in the morning breeze; distant voices rise below.",
     "Laundry stirs in the morning breeze; nonverbal room tone."),
    ("The breeze stirs the laundry; distant rooftop voices and chopsticks carry over the calm city.",
     "The breeze stirs the laundry; nonverbal room tone and chopsticks carry over the calm city."),
    ("Rain murmurs against the porthole.", "Rain patters against the porthole."),
    ("alarm tones, overlapping radio chatter, rain on glass",
     "alarm tones, nonverbal room tone, rain on glass"),
    ("sirens over rain, vendors shouting, sizzling woks, a crowd's worried murmur",
     "sirens over rain, nonverbal room tone, sizzling woks"),
]


def test_undertows_sound_fields():
    for given, want in UNDERTOW:
        assert H.sanitize_sound(given) == want, given


def test_maestros_cases_and_the_no_rule():
    s = H.sanitize_sound
    assert s("coffee shop chatter, espresso machine hiss") == "nonverbal room tone, espresso machine hiss"
    assert s("No music, only rain on the glass") == "rain on the glass"
    assert s("No sound but the hum of the reactor.") == "the hum of the reactor."
    assert s("No music; rain on the roof.") == "rain on the roof."
    assert s("Rain falls. No voices. Wind rattles the shutters.") == "Rain falls. Wind rattles the shutters."
    assert s("Rain; no music.") == "Rain."
    assert s("The corridor hums without voices.") == "The corridor hums."
    assert s("Nobody moves; rain.") == "Nobody moves; rain."        # not a negation
    # room tone once per field, whatever number of voice clauses there were
    assert s("Rain falls. Distant voices chatter. A PA crackles.") == "Rain falls. Nonverbal room tone."
    assert s("Muffled speech through the wall; a clock ticks.") == "Nonverbal room tone; a clock ticks."
    assert s("a woman singing in the next room, dishes clink") == "nonverbal room tone, dishes clink"


def test_nonhuman_sounds_that_share_a_word_are_left_alone():
    s = H.sanitize_sound
    for text in ("a kettle singing on the stove, wind whispering at the shutters",
                 "Bram pages through the ledger", "paging through old maps",
                 "gulls call over the harbour", "A chair scrapes as technicians move."):
        assert s(text) == text


def test_the_sanitizer_reaches_the_soundscape_field_once():
    out = _block("Jonah waits.", sfx="distant chatter; waves")
    assert out["soundscape"] == "nonverbal room tone; waves."
    hinted = _block("Jonah waits.", soundscape_hint="Low voices in the next room, rain murmurs")
    assert hinted["soundscape"] == "Nonverbal room tone, rain patters."


def test_all_speech_names_the_places_nonverbal_ambience():
    """A field that was nothing but voices must not become a request for
    silence ("nonverbal room tone" alone) or keep a single voice."""
    assert _block("Jonah waits.", sfx="murmuring voices; a PA announcement")["soundscape"] == \
        "Natural nonverbal ambience of Seawall."
    assert _block("Jonah waits.", sfx="No music.")["soundscape"] == "Natural nonverbal ambience of Seawall."
    assert H.only_room_tone(H.sanitize_sound("murmuring voices; a PA announcement"))
    assert not H.only_room_tone("rain")


def test_the_format_stamp_moved_with_the_rule():
    assert H.FMT_VERSION >= 29
