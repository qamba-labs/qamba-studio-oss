"""The vendor's reference envelope, kept where references are staged
(research/maestro2/references-storyboards.md §4.3).

MiniMax's reference-to-video contract says it in as many words: each reference
AUDIO or VIDEO clip runs 2-15 seconds, the audio clips together at most 15
seconds, the video clips together at most 15 seconds, and a set holds at most
9 pictures, 3 videos and 3 audio clips — 12 files in all.

Qamba's staging sat inside that by accident rather than by rule:

* a per-line recording shorter than 2 s was staged as it was — 3 of 10 line
  slots measured in Mechazoid and NIGHT SHIFT (1880 and 1959 ms);
* nothing added the audio clips up;
* 9 pictures, 3 audio clips and the preceding take as <Video 1> is 13 files;
* `resolve._wire_refs` loaded each reference video up to 15 s whatever the
  others took. (A block-length dialogue TRACK past 15 s already falls back to
  per-line references in `handle_master_pass`.)

What each one does now, the fallback the note names for it:

* a short clip is PADDED to 2 s with the room tone the dialogue spine already
  measured (pink noise, the spine bed's level), and its slot keeps the SPEECH
  length, so every onset and finish-by the prompt states is unchanged;
* an audio total past 15 s is REPORTED — the clips are the block's lines, and
  dropping one to fit would lose dialogue, which is worse than a long set;
* videos SHARE the 15 s by water-filling: a short clip keeps its own length and
  the long ones split what is left;
* past 12 files the PICTURES give way from the tail, which `ref_plan_for` fills
  with its lowest claims (props, then scene stills), so the identity sheets,
  the plate and the chain frame at the head are never what goes.

Pure and stdlib-only: the one ffmpeg call is built here (`pad_args`) and run by
the caller.
"""

MIN_MS = 2000
MAX_MS = 15000
COMBINED_MAX_MS = 15000
MAX_PICTURES = 9
MAX_VIDEOS = 3
MAX_AUDIOS = 3
MAX_FILES = 12
FPS = 24

# The dialogue spine's room tone (dialogue_spine.BED_AMPLITUDE / BED_LOWPASS_HZ,
# swept on the pod to about -44.6 LUFS, H3's own generated floor between lines).
# Repeated rather than imported because that module pulls the database client
# in at import; a test pins the two together.
PAD_AMPLITUDE = 0.05
PAD_LOWPASS_HZ = 2000
PAD_RATE = 24000


def fit_counts(n_pictures, n_videos, n_audios):
    """(pictures, videos, audios) that fit the envelope: each kind under its
    own ceiling, and all three within MAX_FILES, the pictures giving way."""
    p = min(max(0, int(n_pictures or 0)), MAX_PICTURES)
    v = min(max(0, int(n_videos or 0)), MAX_VIDEOS)
    a = min(max(0, int(n_audios or 0)), MAX_AUDIOS)
    over = p + v + a - MAX_FILES
    if over > 0:
        p = max(0, p - over)
    return p, v, a


def short_clips(durs_ms):
    """Indexes of clips whose KNOWN length is under MIN_MS. An unknown length
    (0 or None) is left alone: padding a clip nobody measured could only add a
    tail it did not need."""
    return [i for i, d in enumerate(durs_ms or []) if d and 0 < int(d) < MIN_MS]


def combined_ms(durs_ms):
    """What the clips add up to once every short one is padded to MIN_MS."""
    return sum(max(int(d), MIN_MS) for d in (durs_ms or []) if d)


def water_fill(durs_ms, total=COMBINED_MAX_MS, each=MAX_MS):
    """A length budget per clip (ms), summing to at most `total`.

    Shortest first, each clip takes the lesser of its own length and an even
    share of what is left, so 2 s + 10 s + 10 s becomes 2 + 6.5 + 6.5. An
    unknown length counts as `each` — the most a clip may be anyway."""
    durs = [min(int(d), each) if d else each for d in (durs_ms or [])]
    out = [0] * len(durs)
    left, remaining = len(durs), float(total)
    for i in sorted(range(len(durs)), key=lambda k: durs[k]):
        share = remaining / left if left else 0
        out[i] = int(min(durs[i], share))
        remaining -= out[i]
        left -= 1
    return out


def video_frame_caps(durs_ms, render_frames=None):
    """VHS `frame_load_cap` per reference video: the water-filled share of the
    combined 15 s, in frames at the node's 24 fps, and never past the render's
    own count (the node trims a reference to it anyway). One video of unknown
    length gets the whole 15 s — 360 frames, the cap it always had."""
    caps = [max(1, int(ms * FPS / 1000)) for ms in water_fill(durs_ms)]
    if render_frames:
        caps = [min(c, int(render_frames)) for c in caps]
    return caps


def pad_args(src, dst, dur_ms):
    """ffmpeg arguments that write `src` padded to MIN_MS with trailing room
    tone, as 24 kHz mono PCM — the format the block dialogue track already
    stages lines in. Speech first and untouched in time, so the clip's own
    onset is where it was; the pad runs a little long and `-t` cuts it exact."""
    tail = (MIN_MS - int(dur_ms)) / 1000 + 0.05
    return ["-i", src,
            "-f", "lavfi", "-t", f"{tail:.3f}",
            "-i", f"anoisesrc=colour=pink:amplitude={PAD_AMPLITUDE}:sample_rate={PAD_RATE}",
            "-filter_complex",
            f"[0:a]aresample={PAD_RATE},aformat=channel_layouts=mono[l];"
            f"[1:a]lowpass=f={PAD_LOWPASS_HZ},aformat=channel_layouts=mono[t];"
            "[l][t]concat=n=2:v=0:a=1[o]",
            "-map", "[o]", "-t", f"{MIN_MS / 1000:.3f}", "-c:a", "pcm_s16le", dst]
