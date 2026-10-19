"""Qwen Image 2.1 decodes RGBA on every render: an opaque frame is flattened,
a real cutout is kept (COSTU-44)."""
import os

from PIL import Image

from handlers import images as I


def _png(tmp_path, name, alpha_fn, size=(64, 48)):
    im = Image.new("RGBA", size, (40, 80, 120, 255))
    a = Image.new("L", size)
    a.putdata([alpha_fn(i) for i in range(size[0] * size[1])])
    im.putalpha(a)
    p = os.path.join(tmp_path, name)
    im.save(p)
    return p


def test_a_near_opaque_render_is_flattened(tmp_path):
    # The measured case: alpha wandering 244..255 over the whole frame.
    p = _png(tmp_path, "opaque.png", lambda i: 244 + (i % 12))
    assert I._flatten_near_opaque(p) is True
    with Image.open(p) as im:
        assert im.mode == "RGB"
        assert im.getpixel((3, 3)) == (40, 80, 120)


def test_a_real_cutout_keeps_its_alpha(tmp_path):
    # The transparency prompt's shape: most of the frame fully transparent.
    p = _png(tmp_path, "cutout.png", lambda i: 0 if i % 3 else 255)
    assert I._flatten_near_opaque(p) is False
    with Image.open(p) as im:
        assert im.mode == "RGBA"
        assert im.getchannel("A").getextrema() == (0, 255)


def test_one_stray_speck_does_not_make_a_picture_transparent(tmp_path):
    p = _png(tmp_path, "speck.png", lambda i: 10 if i == 5 else 250, size=(100, 100))
    assert I._flatten_near_opaque(p) is True


def test_an_rgb_file_is_left_alone(tmp_path):
    p = os.path.join(tmp_path, "rgb.png")
    Image.new("RGB", (8, 8), (1, 2, 3)).save(p)
    assert I._flatten_near_opaque(p) is False
    with Image.open(p) as im:
        assert im.mode == "RGB"


def test_the_qwen21_branch_calls_it_after_the_fetch():
    src = open(os.path.join(os.path.dirname(__file__), "..", "handlers", "images.py")).read()
    branch = src[src.index('elif fam == "qwen21"'):src.index('elif fam == "qwen" and')]
    assert branch.index("comfy.fetch_output(") < branch.index("_flatten_near_opaque(png)")
