"""The project's dialogue mode, resolved at launch (dialogue_mode.py).

What must hold: an explicit launch wins outright, a project's own setting
comes next, the default last — and the default is the locked recording with
its effects bed, the path the dialogue A/B measured exact (eval/dlg)."""
import ast
import pathlib

import dialogue_mode as DM

WORKER = pathlib.Path(__file__).resolve().parents[1]


def test_the_default_is_the_locked_recording_with_an_effects_bed():
    assert DM.DEFAULT == "locked_fx"
    assert DM.params_for(None) == {"dialogue_audio": "locked", "dialogue_bed": "mmaudio"}


def test_every_mode_maps_to_flags_the_master_pass_reads():
    assert DM.params_for("locked") == {"dialogue_audio": "locked"}
    assert DM.params_for("track") == {"dialogue_audio": "track"}
    assert DM.params_for("ref") == {"dialogue_audio": "ref"}
    # an unknown id is a typo in a settings row, never a new path
    assert DM.params_for("native") == DM.params_for(DM.DEFAULT)
    assert DM.normalize(" TRACK ") == "track"


def test_params_for_hands_back_a_fresh_dict():
    p = DM.params_for("locked_fx")
    p["dialogue_bed"] = "off"
    assert DM.MODES["locked_fx"]["dialogue_bed"] == "mmaudio"


def test_an_explicit_launch_wins_and_nothing_is_added():
    """The wizard sends the mode it showed, resolved; a harness or the director
    that pins `dialogue_audio` has decided — adding a bed it never asked for
    would change a render nobody chose to change."""
    add, src = DM.launch_params({"dialogue_audio": "track"}, {"dialogue_mode": "locked_fx"})
    assert (add, src) == ({}, "launch")
    add, src = DM.launch_params({"dialogue_audio": "locked"}, None)
    assert add == {} and src == "launch"


def test_the_project_setting_then_the_default():
    assert DM.launch_params({}, {"dialogue_mode": "ref"}) == ({"dialogue_audio": "ref"}, "project")
    assert DM.launch_params(None, {"video_model": "x"}) == (DM.params_for(DM.DEFAULT), "default")
    assert DM.launch_params({"review": False}, {}) == (DM.params_for(DM.DEFAULT), "default")


def test_launch_resolves_the_mode_BEFORE_the_ref_plan_reads_it():
    """`audio_slots_spoken_for` (whether a block plans voice-timbre refs) reads
    `dialogue_audio` off the launch's params when the ref plan is built — a
    mode stamped after it would plan the wrong audio slots for every block."""
    src = (WORKER / "handlers" / "blocks.py").read_text()
    fn = src.split("\ndef handle_launch_render(")[1].split("\ndef ")[0]
    at_mode = fn.index("DM.launch_params(")
    at_refplan = fn.index("rp_ctx = ref_plan_ctx(")
    at_resume = fn.index("_resume_launch(")
    assert at_resume < at_mode < at_refplan
    # and the stamp goes onto payload.params, which every block copies
    assert '"params": {**(payload.get("params") or {}), **_dm_add}' in fn


def test_the_bed_flag_is_a_block_flag_the_master_pass_lifts():
    src = (WORKER / "handlers" / "blocks.py").read_text()
    tree = ast.parse(src)
    flags = next(n.value for n in tree.body if isinstance(n, ast.Assign)
                 and getattr(n.targets[0], "id", "") == "_BLOCK_FLAGS")
    names = {e.value for e in flags.elts}
    assert {"dialogue_audio", "dialogue_bed"} <= names
