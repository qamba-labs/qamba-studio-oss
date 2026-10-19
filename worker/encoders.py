"""Which hardware video encoder THIS machine can actually use (ED-12).

The render's Hardware switch named NVENC and nothing checked it: on a box
whose ffmpeg has no `h264_nvenc` — every desktop, and a pod on a build without
it — a hardware render failed at its LAST step, after every clip and the whole
assembly had been paid for. Being compiled in is not enough either: NVENC in a
build with no GPU or driver refuses at init. So a family counts only when
`ffmpeg -encoders` lists both its H.264 and HEVC encoders AND one tiny encode
through its H.264 encoder succeeds. Asked once per process and remembered.

Preference is NVIDIA (the pod), then Apple VideoToolbox (the desktop on a
Mac), then none — software. `render_output.video_args` builds the arguments
for whichever family this answers, and the render retries a failed hardware
encode in software regardless (handlers/render.py), because a probe that
passed is still not a promise about a 4K ProRes master.
"""
import subprocess

import media

#: family -> the encoder names the family must provide.
FAMILIES = {
    "nvenc": ("h264_nvenc", "hevc_nvenc"),
    "videotoolbox": ("h264_videotoolbox", "hevc_videotoolbox"),
}
ORDER = ("nvenc", "videotoolbox")

_listed = None
_family = ...


def listed():
    """Every encoder name this ffmpeg was built with (cached)."""
    global _listed
    if _listed is None:
        try:
            out = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True,
                                 text=True, timeout=20).stdout
        except Exception:
            out = ""
        names, body = set(), False
        for line in out.splitlines():
            parts = line.split()
            # The legend above the "------" rule has the same shape as a row
            # (" V..... = Video"), so only what follows the rule is read.
            if parts[:1] == ["------"]:
                body = True
                continue
            # " V....D libx264   libx264 H.264 / AVC ..." — flags, then the name
            if body and len(parts) >= 2 and len(parts[0]) == 6 and parts[0][0] in "VAS":
                names.add(parts[1])
        _listed = names
    return _listed


def _works(enc):
    """One frame through `enc`. A compiled-in encoder with no device behind it
    fails here, in a second, instead of at the end of a render."""
    try:
        media.run_ff(["-f", "lavfi", "-i", "color=c=black:s=256x144:r=24:d=0.1",
                      "-frames:v", "1", "-c:v", enc, "-pix_fmt", "yuv420p", "-f", "null", "-"],
                     f"probe-{enc}", timeout=30)
        return True
    except Exception:
        return False


def hardware_family():
    """"nvenc" | "videotoolbox" | None — the first family whose encoders are
    listed and whose H.264 encoder actually encodes (cached)."""
    global _family
    if _family is ...:
        names = listed()
        _family = next((f for f in ORDER
                        if all(e in names for e in FAMILIES[f]) and _works(FAMILIES[f][0])), None)
    return _family


def reset():
    """Forget the probe (tests)."""
    global _listed, _family
    _listed, _family = None, ...
