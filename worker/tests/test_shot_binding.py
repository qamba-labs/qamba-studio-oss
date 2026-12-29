"""What a shot's prose is tied to, measured on one anime episode b0/b1.

Those two blocks (2026-12-16, minimax-h3-sol) defined four subjects and then
never mentioned two of them: the shots said "Ichiro" and "a trooper" where the
envelope had defined "Ichiro Mabuchi" and "Trooper", so their pictures were
bound to nothing the shots said. The same prompts cut three sentences mid-word,
told a standing person she was crouched, and closed the cast around four people
under a shot reading "troopers pour up the switchbacks".

Each test below is one of those, on the cast that showed it.
"""
import h3_prompt as H

AIKO = {"name": "Aiko", "identity_line": "a young woman in indigo ninja gear"}
ICHIRO = {"name": "Ichiro Mabuchi", "identity_line": "an old man with a walking stick"}
TROOPER = {"name": "Trooper", "identity_line": "a tall armoured alien soldier"}
CAST = [AIKO, ICHIRO, TROOPER]


def beat(action, roster, i=0, positions=None, camera="a wide shot at eye level"):
    b = {"action": action, "camera": camera, "duration_ms": 3000,
         "start_ms": i * 3000, "dialogue": [], "meta": {"cast": roster}}
    if positions:
        b["positions"] = positions
    return b


def compiled(beats, cast=None, environment=None, **kw):
    cast = cast or CAST
    slots = [{"slot": i + 1, "kind": "character", "name": c["name"], "role": "turnaround"}
             for i, c in enumerate(cast)]
    return H.full_prompt_text(H.compile_block(
        render_ms=sum(b["duration_ms"] for b in beats), warmup_ms=0,
        aspect="16:9", style="Anime (2D)", medium="film", beats=beats,
        cast=cast, environment=environment or {"name": "Shrine Stair"},
        mode="r2v", ref_slots=slots, **kw))


def shot(text, n):
    return next(l for l in text.splitlines() if l.startswith(f"[Shot {n}]"))


# -- a sentence is never cut inside a word ------------------------------------

def test_brief_never_ends_inside_a_word():
    text = ("Troopers pour up the switchbacks in a loose wave while Aiko holds "
            "the top step, and the first of them reaches the gate before the "
            "old man can move, dragging a second trooper down with it")
    out = H.brief(text, 160)
    assert len(out) <= 160
    assert text.startswith(out)
    # The character after the cut is a break in the original, not a letter.
    assert text[len(out)] in " ,;:—"


def test_brief_keeps_whole_sentences_when_they_fit():
    out = H.brief("She draws the blade and steps down. "
                  + "The rain hammers the stone steps and " * 6, 60)
    assert out == "She draws the blade and steps down"


def test_brief_does_not_keep_a_sentence_that_is_a_sliver_of_the_budget():
    """A two-word opener is not a summary of a 160-character action: the cut
    falls on the last clause or word break instead."""
    out = H.brief("She waits. " + "The rain hammers the stone steps and " * 6, 60)
    assert out.startswith("She waits. The rain hammers")
    assert len(out) <= 60 and not out.endswith(" ")


def test_brief_leaves_a_short_text_alone():
    assert H.brief("Aiko stands on the top step.") == "Aiko stands on the top step"


def test_the_summary_and_the_carried_context_are_not_cut_mid_word():
    long_a = ("Troopers pour up the switchbacks in a loose wave and Aiko meets "
              "the first of them at the gate, turning its halberd aside with "
              "the flat of her blade before it can reach the old man behind her")
    text = compiled([beat(long_a, ["Aiko", "Trooper"]),
                     beat("Aiko stands alone.", ["Aiko"], 1)],
                    prev_closing=long_a)
    words = set(long_a.replace(",", " ").split())
    for line in text.splitlines():
        if line.startswith("[Shot"):
            continue                      # the shots carry the action whole
        if "It opens as" in line or "preceding" in line:
            # Every word of the borrowed text is a word of the original.
            borrowed = [w.strip(".,;:—") for w in line.split()]
            assert not [w for w in borrowed
                        if w and w[0].islower() and len(w) > 3
                        and any(o.startswith(w) and o != w for o in words)
                        and w not in words], line


# -- the prose's own spelling binds to the subject ----------------------------

def test_a_short_name_binds_to_its_subject():
    text = compiled([beat("Ichiro grips his walking stick.", ["Ichiro Mabuchi"])])
    assert "<Subject 2> (Ichiro Mabuchi — an old man with a walking stick) grips" in shot(text, 1)


def test_only_the_first_mention_carries_the_label():
    text = compiled([beat("Ichiro grips his stick. Ichiro steps back.", ["Ichiro Mabuchi"])])
    line = shot(text, 1)
    assert line.count("<Subject 2>") == 1
    assert "Ichiro steps back" in line


def test_a_class_noun_binds_its_first_mention():
    text = compiled([beat("A trooper hauls itself over the wall.", ["Trooper"])])
    assert "<Subject 3> (Trooper — a tall armoured alien soldier) hauls itself" in shot(text, 1)


def test_a_second_trooper_is_somebody_else():
    text = compiled([beat("Aiko drags a second trooper down.", ["Aiko", "Trooper"])])
    line = shot(text, 1)
    assert "a second trooper down" in line
    assert "<Subject 3>" not in line


def test_a_fragment_two_people_share_binds_neither():
    rei = {"name": "Rei", "identity_line": "a woman in a black hoodie"}
    guide = {"name": "Guide Rei", "identity_line": "a woman in a brown coat"}
    forms = dict(H.bind_forms([{**rei, "shots": [1]}, {**guide, "shots": [1]}]))
    assert forms["Rei"] == "Rei"
    assert forms["Guide Rei"] == "Guide Rei"
    text = compiled([beat("Guide Rei turns. Rei follows.", ["Rei", "Guide Rei"])],
                    cast=[rei, guide])
    line = shot(text, 1)
    assert "<Subject 2> (Guide Rei — a woman in a brown coat) turns" in line
    assert "<Subject 1> (Rei — a woman in a black hoodie) follows" in line


def test_a_short_name_owned_by_someone_outside_the_block_does_not_bind():
    """`others` is the rest of the bible: "Mabuchi" is also Kenta Mabuchi."""
    present = [{**ICHIRO, "shots": [1]}]
    forms = [f for f, _ in H.bind_forms(present, ["Kenta Mabuchi"])]
    assert "Ichiro" in forms and "Mabuchi" not in forms


# -- a carried pose yields to the shot's own action ---------------------------

def test_position_place_keeps_where_and_facing():
    assert H.position_place("at the top step, facing the stair, crouched low, "
                            "cutting under its arm") == "at the top step, facing the stair"
    # Without a facing clause the place cannot be told from the doing.
    assert H.position_place("crouched by the lantern") == "crouched by the lantern"


def test_a_person_the_action_names_keeps_only_where_they_are():
    pos = {"Aiko": "at the top step, facing the stair, crouched low, cutting under its arm",
           "Ichiro Mabuchi": "behind the gate post, facing Aiko, leaning on his stick"}
    text = compiled([beat("Aiko stands on the top step, blade lowered.",
                          ["Aiko", "Ichiro Mabuchi"], positions=pos)])
    line = shot(text, 1)
    assert "Aiko is at the top step, facing the stair." in line.replace(", and", ".")
    assert "crouched low" not in line
    # Ichiro is not named by the action, so his whole position stands.
    assert "leaning on his stick" in line


# -- a group of one design is not "another person" ----------------------------

def test_a_group_shares_its_subjects_design():
    text = compiled([beat("Troopers pour up the switchbacks.", ["Aiko", "Trooper"]),
                     beat("Aiko waits.", ["Aiko", "Trooper"], 1)])
    assert "Every trooper in the target video has this same design." in text
    close = next(l for l in text.splitlines() if l.startswith("The only people"))
    assert "the other troopers the shots describe, each of <Subject 3>'s design" in close


def test_one_trooper_alone_closes_the_cast_plainly():
    text = compiled([beat("A trooper climbs the stair toward Aiko.", ["Aiko", "Trooper"])])
    assert "has this same design" not in text
    close = next(l for l in text.splitlines() if l.startswith("The only people"))
    assert "other troopers" not in close


def test_declared_background_life_is_part_of_the_cast_close():
    env = {"name": "Shrine Stair",
           "background_life": "troopers climb in ones and twos through the fog"}
    # Trooper is in the bible and not in this block: the fog's troopers are
    # nobody's subject here, so they are named as the environment's.
    text = compiled([beat("Aiko waits on the top step.", ["Aiko"])],
                    cast=[AIKO], environment=env, other_names=["Trooper"])
    close = next(l for l in text.splitlines() if l.startswith("The only people"))
    assert "the background figures the environment describes" in close


def test_a_group_already_named_through_its_subject_is_not_named_twice():
    env = {"name": "Shrine Stair",
           "background_life": "troopers climb in ones and twos through the fog"}
    text = compiled([beat("Aiko waits on the top step.", ["Aiko"])],
                    cast=[AIKO, TROOPER], environment=env)
    close = next(l for l in text.splitlines() if l.startswith("The only people"))
    assert "the other troopers the shots describe" in close
    assert "background figures" not in close


# -- the scene's light outranks the sheet's -----------------------------------

def _with_coverage(**kw):
    slots = [{"slot": 1, "kind": "character", "name": "Aiko", "role": "turnaround"},
             {"slot": 2, "kind": "environment", "name": "Shrine Stair",
              "role": "coverage", "views": 8, "columns": 4}]
    return H.full_prompt_text(H.compile_block(
        render_ms=3000, warmup_ms=0, aspect="16:9", style="Anime (2D)",
        medium="film", beats=[beat("Aiko waits.", ["Aiko"])], cast=[AIKO],
        environment={"name": "Shrine Stair"}, mode="r2v", ref_slots=slots, **kw))


def test_a_night_scene_does_not_take_the_coverage_sheets_light():
    text = _with_coverage(scene_time="Night, heavy rain")
    assert ("the time of day, the weather and the light are the ones this "
            "description states") in text
    assert "lit as this description states" in text
    assert "palette and light from every panel together" not in text


def test_with_no_stated_time_the_sheets_light_is_taken():
    text = _with_coverage()
    assert "palette and light from every panel together" in text
    assert "surfaces, materials and light are taken exactly" in text


# -- the two fields a real recompile still showed cut or malformed ------------

def test_the_soundscape_is_not_cut_mid_word():
    sfx = ("Chitin shatters with a bright glassy crack, shards patter onto stone, "
           "and the body crashes down the stairs with a hollow clatter as two more "
           "slide and thud after it.")
    beats = [beat("Aiko waits.", ["Aiko"], i) for i in range(4)]
    for i, b in enumerate(beats):
        b["sfx"] = f"Take {i}: {sfx}"
    text = compiled(beats)
    field = text.split("overall_soundscape:\n")[1].split("\n\nnon_diegetic_music")[0]
    assert len(field) <= 402
    assert ".;" not in field                       # clauses, not sentences glued by ";"
    last = field.rstrip(".").split()[-1].strip(",;")
    assert last in sfx.replace(".", "").replace(",", "").split() or last.startswith("Take")


def test_the_summary_lowercases_a_leading_article_and_never_a_name():
    text = compiled([beat("The shoulder plate splits under the blade.", ["Aiko"]),
                     beat("Aiko stands alone on the step.", ["Aiko"], 1)])
    summary = text.split("summary:\n")[1].split("\n\n")[0]
    assert "It opens as the shoulder plate splits" in summary
    assert "ends as Aiko stands alone" in summary
