"""(Sx) is the target video's speaker order on every path (FMT 24).

The vendor's reference-mode doc numbers speakers by the order they are first
heard, and Maestro gives the reason: numbering by subject let "a later character
who spoke first ... inherit or repeat another character's line". Qamba did that
only on the locked spine; everywhere else it used cast order. On Undertow EP01,
25 of 32 two-speaker blocks came out reversed, averaging 0.40 dialogue issues
per block against 0.14 in order."""
import h3_prompt as H

CAST = [{"name": "Jonah Okafor", "identity_line": "a tall man in a slicker"},
        {"name": "Mira Okafor", "identity_line": "a woman with short grey hair"}]


def _compile(dialogue, **kw):
    beats = [{"start_ms": 0, "duration_ms": 4000, "camera": "a two-shot",
              "action": "Jonah and Mira stand at the rail.",
              "cast_names": ["Jonah Okafor", "Mira Okafor"],
              "dialogue": dialogue[:1]},
             {"start_ms": 4000, "duration_ms": 4000, "camera": "a close-up",
              "action": "Jonah looks back at her.",
              "cast_names": ["Jonah Okafor", "Mira Okafor"],
              "dialogue": dialogue[1:]}]
    return H.compile_block(
        render_ms=8000, warmup_ms=0, aspect="16:9", style="cinematic", medium="film",
        beats=beats, cast=CAST, environment=None, mode="r2v",
        ref_slots=[{"kind": "character", "name": c["name"], "slot": i + 1}
                   for i, c in enumerate(CAST)], **kw)


def test_the_first_voice_heard_is_s1_even_when_listed_second():
    out = str(_compile([{"speaker": "Mira Okafor", "line": "Hold the rope."},
                        {"speaker": "Jonah Okafor", "line": "I have it."}]))
    assert "Mira Okafor) (S1) says" in out and "Jonah Okafor) (S2) says" in out


def test_a_variant_spelling_of_a_subject_shares_its_id():
    out = str(_compile([{"speaker": "Mira Okafor — rain gear", "line": "Hold the rope."},
                        {"speaker": "Jonah Okafor", "line": "I have it."}]))
    assert "(S1) says" in out and "(S2) says" in out
    assert "(S3)" not in out          # no fresh id for the variant spelling


def test_a_block_where_only_the_second_listed_speaks_gives_them_s1():
    out = str(_compile([{"speaker": "Mira Okafor", "line": "Hold the rope."}]))
    assert "Mira Okafor) (S1) says" in out and "(S2) says" not in out
