"""COSTU-44: a Qwen Image 2.1 GGUF is refused BEFORE submit when the installed
ComfyUI-GGUF cannot identify it, and never refused when we cannot look."""
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from handlers.images import gguf_arch_missing  # noqa: E402


def _root(convert_src):
    d = tempfile.mkdtemp()
    tools = os.path.join(d, "custom_nodes", "ComfyUI-GGUF", "tools")
    os.makedirs(tools)
    if convert_src is not None:
        open(os.path.join(tools, "convert.py"), "w").write(convert_src)
    return d


CITY96 = 'class ModelFlux:\n    arch = "flux"\nclass ModelQwen:\n    arch = "qwen_image"\n'
LEEJET = CITY96 + "class ModelQwen21:\n    arch = 'qwen_image21'\n"


def test_city96_refuses_a_qwen21_gguf_by_name():
    why = gguf_arch_missing("qwen-image-2.1-Q4_K_M.gguf", "qwen_image21", _root(CITY96))
    assert why and "leejet" in why and "qwen_image21" in why


def test_qwen_image_is_not_mistaken_for_qwen_image21():
    # `qwen_image` is a prefix of `qwen_image21`; a substring test would pass it.
    assert gguf_arch_missing("x.gguf", "qwen_image21", _root(CITY96)) is not None


def test_the_fork_passes():
    assert gguf_arch_missing("qwen-image-2.1-Q8_0.gguf", "qwen_image21", _root(LEEJET)) is None


def test_a_safetensors_unet_is_never_asked_about():
    assert gguf_arch_missing("qwen_image_2.1_bf16.safetensors", "qwen_image21",
                             _root(CITY96)) is None


def test_no_checkout_to_read_is_not_a_refusal():
    assert gguf_arch_missing("x.gguf", "qwen_image21", _root(None)) is None
