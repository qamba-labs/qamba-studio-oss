"""A prose panel that stages ONE person says that person, not "the figures".

Measured on the COSTU episode's pilot panels (Qwen Image 2.1, 2026-09-23):
the prose framings "the figures from the waist up" and "framed past one
figure's shoulder onto the other" drew the one staged person TWICE. Replayed
at the original seeds, naming the person removed the duplicate on both shots
while keeping the turnaround sheet's natural pose. The browser twin is pinned
byte for byte by the panel golden; these pin the rule's intent."""
import image_prompt as IP

MIRA = {"name": "Mira Okafor", "identity": "charcoal field jacket with orange piping"}
SATO = {"name": "Director Helene Sato", "identity": "silver bob, navy command coat"}
RUI = {"name": "Rui Moreno", "identity": "navy technician jumpsuit"}
MARKET = {"name": "The Stilts Night Market", "identity": "stalls under striped awnings"}
CONTROL = {"name": "Tideworks Control", "identity": "a curved wall of screens"}


def prose(**over):
    spec = {"kind": "panel", "style": "photorealistic", "cast": [MIRA],
            "location": MARKET, "plate": "alt_angle", "cast_complete": True,
            "camera": "a medium tracking shot at eye level following Mira through the crowd",
            "action": "Mira shoulders past raincoated people toward the noodle stall"}
    spec.update(over)
    return IP._panel_prose(spec)


def test_the_pilot_medium_names_mira_once():
    p = prose()
    assert "Mira Okafor alone from the waist up" in p
    assert "the figures" not in p


def test_the_pilot_over_the_shoulder_behind_sato_puts_her_in_the_foreground():
    p = prose(cast=[SATO], location=CONTROL,
              camera="an over-the-shoulder close-up behind Sato toward the main screen",
              action="Sato touches her headset; a personnel file opens")
    assert ("framed from behind Director Helene Sato, their shoulder and the back of "
            "their head soft in the near foreground, looking past them toward the "
            "main screen") in p
    assert "onto the other" not in p


def test_behind_somebody_else_keeps_the_staged_person_as_the_face():
    """The Rui beat: the camera stands behind Sato, but only Rui is cast."""
    p = prose(cast=[RUI], location=CONTROL,
              camera="an over-the-shoulder close-up behind Sato toward Rui")
    assert "onto Rui Moreno, whose face is the only one visible" in p
    assert "framed from behind" not in p


def test_a_pronoun_behind_the_one_person_is_them():
    f = IP.solo_prose_framing("OVER-THE-SHOULDER", "Mira Okafor",
                              "an over-the-shoulder shot behind her, holding still")
    assert f.startswith("framed from behind Mira Okafor") and f.endswith("into the scene")


def test_an_open_cast_keeps_the_plural():
    """A wide that dropped a face to the slot cap still names the second person
    in its action — "alone" would contradict it."""
    p = prose(cast_complete=False)
    assert "the figures from the waist up" in p


def test_two_people_keep_the_plural():
    p = prose(cast=[MIRA, SATO])
    assert "the figures from the waist up" in p


def test_sizes_without_people_in_their_wording_are_untouched():
    for head in ("CLOSE-UP", "MEDIUM CLOSE-UP", "EXTREME CLOSE-UP", "INSERT", ""):
        assert IP.solo_prose_framing(head, "Mira Okafor", "") is None


def test_every_plural_framing_has_a_solo_form():
    """A new size whose prose names figures must get a solo form too, or the
    duplicate comes back for that size alone."""
    plural = {k for k, v in IP.PROSE_FRAMING.items()
              if "figure" in v or "both" in v or "the other" in v}
    assert plural <= set(IP._SOLO_PROSE), plural - set(IP._SOLO_PROSE)


# --- the framing names the shot's subject, not a face that is not there -----
# Measured on the pilot's SURGE_CLIMAX with nothing staged: "a close-up of the
# Veil's rippling surface" came back as a stranger's FACE, and "a medium shot
# of the Veil flexing" grew people; BRAM b3's "close-up on Bram's gloved hand"
# came back as a portrait.
VEIL = {"name": "The Veil — Sea Wall", "identity": "a glowing energy curtain on a sea wall"}


def test_a_location_only_close_up_frames_its_subject():
    p = prose(cast=[], location=VEIL, camera="a close-up on the Veil’s hexagonal light pattern")
    assert "a close-up where the Veil’s hexagonal light pattern fills most of the frame" in p
    assert "face" not in p and "figure" not in p


def test_nobody_staged_is_never_told_about_faces_or_figures():
    for head in IP._EMPTY_PROSE:
        for cam in ("", "a shot of the sea wall", "a close-up on the rail"):
            f = IP.empty_prose_framing(head, cam) or ""
            assert "face" not in f and "figure" not in f, (head, cam, f)


def test_a_close_up_on_a_hand_frames_the_hand():
    bram = {"name": "Bram Tollan", "identity": "grey beard, mustard oilskin"}
    p = prose(cast=[bram], camera="a close-up on Bram’s gloved hand patting the brass rail")
    assert "a close-up where Bram’s gloved hand patting the brass rail fills most of the frame" in p


def test_a_close_up_on_the_person_keeps_the_face_framing():
    for cam in ("a close-up on Sato at eye level", "a close-up on Sato’s face"):
        p = prose(cast=[SATO], location=CONTROL, camera=cam)
        assert "a close-up where the face fills most of the frame" in p, cam
