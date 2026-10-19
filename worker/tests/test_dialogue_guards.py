"""A14: the planner protects dialogue in code.

- a rewrite that reads as written prose keeps the old line (relative, so a
  formal character keeps a formal voice);
- a line longer than one render can speak goes back to the dialogue re-ask
  (Undertow's 25-word "Tideworks owes me four…" rendered at 48% coverage);
- a misspelled speaker is the character on screen, not a new person.
"""
import storyplan as S


def _story(lines, cast=("Mira Okafor", "Jonah Okafor"), action="Mira turns to the hatch",
           characters=("Mira Okafor", "Jonah Okafor"), camera=None):
    beat = {"action": action, "dialogue": [{"speaker": sp, "line": ln} for sp, ln in lines]}
    if camera:
        beat["camera"] = camera
    return {"characters": [{"name": n} for n in characters],
            "scenes": [{"slug": "S1", "cast": list(cast), "beats": [beat]}]}


# -------------------------------------------------------------- formality ----
def test_a_rewrite_that_reads_as_prose_keeps_the_old_line():
    story = _story([("Mira Okafor", "It smelled like a gym bag.")])
    stats = {}
    n = S.merge_voice_pass(story, {"scenes": [{"slug": "S1", "beats": [
        {"idx": 0, "dialogue": [{"speaker": "Mira Okafor",
                                 "line": "It possessed an odor that was consequently volatile."}]}]}]},
        stats)
    assert n == 0
    assert story["scenes"][0]["beats"][0]["dialogue"][0]["line"] == "It smelled like a gym bag."
    assert stats == {"formal": 1}


def test_a_formal_character_keeps_a_formal_voice():
    old = "Consequently, we shall commence at dawn."
    new = "Consequently, we shall commence at first light, therefore."
    assert not S.formalizes(old, new)            # +1 marker, not +2
    story = _story([("Mira Okafor", old)])
    n = S.merge_voice_pass(story, {"scenes": [{"slug": "S1", "beats": [
        {"idx": 0, "dialogue": [{"speaker": "Mira Okafor", "line": new}]}]}]})
    assert n == 1 and story["scenes"][0]["beats"][0]["dialogue"][0]["line"] == new


def test_only_the_formalized_line_of_a_beat_is_refused():
    story = _story([("Mira Okafor", "Go."), ("Jonah Okafor", "I'm going.")])
    n = S.merge_voice_pass(story, {"scenes": [{"slug": "S1", "beats": [
        {"idx": 0, "dialogue": [{"speaker": "Mira Okafor", "line": "Go now."},
                                {"speaker": "Jonah Okafor",
                                 "line": "I shall commence forthwith."}]}]}]})
    got = [d["line"] for d in story["scenes"][0]["beats"][0]["dialogue"]]
    assert n == 1 and got == ["Go now.", "I'm going."]


def test_the_character_pass_refuses_prose_too():
    old = "I need to find out where Jonah went."
    story = _story([("Mira Okafor", old)])
    stats = {}
    n = S.merge_character_pass(story, {"scenes": [{"slug": "S1", "beats": [
        {"idx": 0, "dialogue": [{"speaker": "Mira Okafor",
                                 "line": "I must ascertain where Jonah went, in order to proceed."}]}]}]},
        "Mira Okafor", stats)
    assert n == 0 and stats == {"formal": 1}
    assert story["scenes"][0]["beats"][0]["dialogue"][0]["line"] == old


def test_plain_speech_scores_zero():
    for line in ("Behind us!", "Bram hates everyone. He just hates you with details.",
                 "Tunnels caved in. Only way into the Quarter is Bram's line."):
        assert S.formality(line) == 0


# ------------------------------------------------------------- line cap ----
def test_the_line_cap_is_what_one_render_can_speak():
    assert S.LINE_WORDS_MAX == 23          # (14292 ms - 2 x 1200) at 2.0 words/s


def test_a_line_no_render_can_hold_goes_back_to_the_writer():
    long = ("Tideworks owes me four. They fished Kessler and her crew out of the Quarter, "
            "by the way. She asked for a lawyer and a towel.")
    assert S.words(long) == 25
    issues = S.dialogue_issues(_story([("Bram Tollan", long)], characters=("Bram Tollan",),
                                      cast=("Bram Tollan",)))
    hit = [i for i in issues if "25 words" in i]
    assert len(hit) == 1 and "at most 23" in hit[0] and "Bram Tollan's line" in hit[0]


def test_a_line_that_fits_is_left_alone():
    fits = " ".join(["word"] * S.LINE_WORDS_MAX)
    issues = S.dialogue_issues(_story([("Mira Okafor", fits)]))
    assert not any("one shot speaks at most" in i for i in issues)


# -------------------------------------------------------- phantom speaker ----
def test_one_edit_counts_a_swap_once():
    assert S._one_edit("Mria", "Mira")          # adjacent swap
    assert S._one_edit("Jonas", "Jonah")        # substitution
    assert S._one_edit("Mra", "Mira")           # deletion
    assert not S._one_edit("Mira", "Mira")
    assert not S._one_edit("Mira", "Mirabel")


def test_a_misspelled_speaker_is_merged_into_the_character_on_screen():
    story = _story([("Mria", "Behind us!")])
    assert S.merge_phantom_speakers(story) == [("Mria", "Mira Okafor")]
    assert story["scenes"][0]["beats"][0]["dialogue"][0]["speaker"] == "Mira Okafor"
    assert S.missing_cast(story) == []


def test_two_candidates_is_ambiguity_not_a_merge():
    story = _story([("Mika", "Hey.")], cast=("Mia", "Mira"), characters=("Mia", "Mira"),
                   action="Mia and Mira wait by the door")
    assert S.phantom_speakers(story) == []


def test_a_real_new_speaker_is_left_for_the_re_ask():
    story = _story([("Bram", "Get in.")])
    assert S.phantom_speakers(story) == []
    assert S.missing_cast(story) == ["Bram"]


def test_a_name_in_a_scene_cast_is_never_merged():
    story = _story([("Mria", "Behind us!")], cast=("Mira Okafor", "Mria"))
    assert S.phantom_speakers(story) == []


def test_a_name_the_action_puts_on_screen_is_a_person():
    story = _story([("Mina", "Thanks.")], cast=("Mira Okafor",), characters=("Mira Okafor",),
                   action="Mira hands Mina the key")
    assert S.phantom_speakers(story) == []


def test_the_scene_s_only_cast_member_needs_no_naming():
    story = _story([("Jonha", "Not here.")], cast=("Jonah Okafor",), action="He looks away.")
    assert S.merge_phantom_speakers(story) == [("Jonha", "Jonah Okafor")]


def test_a_shared_surname_is_ambiguous():
    story = _story([("Okafur", "Two hands.")], action="Mira and Jonah grip the lever")
    assert S.phantom_speakers(story) == []


def test_the_merge_runs_before_cast_completeness():
    src = open("storyplan.py", encoding="utf-8").read()
    fn = src[src.index("def run_pipeline("):]
    assert fn.index("merge_phantom_speakers(story)") < fn.index("missing = missing_cast(story)")


def test_every_rewrite_stage_passes_the_formality_counter():
    src = open("storyplan.py", encoding="utf-8").read()
    fn = src[src.index("def run_pipeline("):]
    calls = [ln for ln in fn.splitlines() if "= merge_voice_pass(" in ln or "= merge_character_pass(" in ln]
    assert len(calls) == 5 and all(ln.rstrip().endswith("formal)") for ln in calls)


def test_the_dp_is_told_the_pace_it_is_held_to():
    # A6's side fix: the contract said ~2.4 words/sec while shot floors are
    # WORDS_PER_SEC (2.0) plus LINE_PAD_MS, so shots were re-asked or stretched.
    assert S.WORDS_PER_SEC == 2.0 and S.LINE_PAD_MS == 1200
    assert "~2 words/sec plus about a second" in S.CINE_CONTRACT
    assert "2.4 words" not in S.CINE_CONTRACT
