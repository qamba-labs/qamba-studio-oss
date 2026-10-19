"""How a project's DIALOGUE reaches the picture — one setting, chosen in Project
Settings and in the one-shot wizard, resolved into the block flags
`handle_master_pass` already reads.

Four modes, measured head to head on six speaking blocks of Undertow EP01
(eval/dlg, 2026-09-26: 8 scripted lines, the reviewer's own ASR):

  locked_fx  THE DEFAULT. The recorded lines are written into the take 1:1
             (`dialogue_audio: locked`: 8/8 lines right, 0 invented words, the
             character's own designed voice), and an effects bed is laid under
             them (`dialogue_bed: mmaudio` — dialogue_bed.py): MMAudio watches the
             finished take, Demucs strips the voices it invents, the rest sits
             10 LU under the speech. The lock alone leaves a -44 LUFS room tone
             between the lines; this puts the room back without touching a word.
  locked     The lock without the bed — exact words over a quiet room.
  track      The recording as ONE block-length reference; H3 generates the audio
             around it, room and effects included (4/8 lines right, 25 invented
             words — EP01 was rendered this way).
  ref        One reference clip per recorded line (3/8, 18 invented words). The
             product's default before this setting existed, which is why
             `handle_master_pass` still falls back to it for a block that names
             no mode: every episode launched before this renders as it did.

A block with no dialogue is not touched by any of them: it is never locked, so it
renders H3's own sound and soundscape whatever is chosen here.

The mode is resolved ONCE, at launch (`launch_params`), and stamped onto every
block's params like the video model is — so two takes of one block cannot
disagree about how its lines were made, and a per-block override stays
possible. Twinned in src/lib/dialogueMode.ts, pinned by dialogueMode.test.ts.

Pure.
"""

# mode -> the block flags it stamps. Order is the order the pickers list them.
MODES = {
    "locked_fx": {"dialogue_audio": "locked", "dialogue_bed": "mmaudio"},
    "locked": {"dialogue_audio": "locked"},
    "track": {"dialogue_audio": "track"},
    "ref": {"dialogue_audio": "ref"},
}
DEFAULT = "locked_fx"


def normalize(mode):
    """A known mode id, or the default. An unknown id is a typo in a settings
    row, and a typo must not change how dialogue renders. Pure."""
    m = str(mode or "").strip().lower()
    return m if m in MODES else DEFAULT


def params_for(mode):
    """The block flags a mode stamps — a fresh dict. Pure."""
    return dict(MODES[normalize(mode)])


def launch_params(params, settings):
    """-> (flags to ADD to the launch's params, where they came from).

    An EXPLICIT `dialogue_audio` in the launch wins outright and nothing is
    added: the wizard sends the mode it showed, already resolved, and a caller
    that pins the path (an A/B harness, the director) has decided it — adding a
    bed that caller never asked for would change a render nobody chose to
    change. Otherwise the project's `settings.dialogue_mode`, else the default.
    Pure."""
    params = params or {}
    if params.get("dialogue_audio"):
        return {}, "launch"
    stored = (settings or {}).get("dialogue_mode")
    if stored:
        return params_for(stored), "project"
    return params_for(DEFAULT), "default"
