"""MOSS-Image and Ideogram 4.6: the graphs, against the node schema the desktop
fixture carries (transcribed from ComfyUI's own source)."""
import json
import pathlib

import graphs as G

ROOT = pathlib.Path(__file__).resolve().parents[2]
MAP = json.loads((ROOT / "infra/model_map.full.json").read_text())["full"]["image_models"]
OI = json.loads((ROOT / "src/lib/__fixtures__/comfy_object_info.json").read_text())


def check(g):
    for nid, n in g.items():
        spec = OI[n["class_type"]]
        known = {**spec.get("required", {}), **spec.get("optional", {})}
        for k, v in n["inputs"].items():
            decl = known.get(k.split(".")[0] if "." in k else k)
            assert decl is not None, (n["class_type"], k)
            if isinstance(v, list):
                assert v[1] < len(OI[g[v[0]]["class_type"]]["output"]), (nid, k)
            elif isinstance(decl, list) and decl:  # [] = a file list the fixture emptied
                assert v in decl, (n["class_type"], k, v)
        have = {k.split(".")[0] for k in n["inputs"]}
        assert set(spec.get("required", {})) <= have, (n["class_type"], set(spec.get("required", {})) - have)


def test_moss_t2i_and_edit():
    ms = MAP["moss-image"]
    t = G.moss_graph(ms, "a fox", 1, 1024, 1024, loras=[("mine.safetensors", 0.8)])
    check(t)
    assert ms["edit_lora"] not in json.dumps(t)
    k = t["9"]["inputs"]
    assert (k["steps"], k["cfg"], k["sampler_name"], k["scheduler"]) == (25, 2.5, "er_sde", "simple")
    e = G.moss_graph(ms, "night", 1, 1024, 1024, ["a.png", "b.png"], edit=True,
                     loras=[("mine.safetensors", 0.8)])
    check(e)
    k = e["9"]["inputs"]
    assert (k["steps"], k["cfg"], k["sampler_name"], k["scheduler"]) == (30, 4.0, "euler", "normal")
    assert e["6"]["inputs"]["images.image_0"] == e["7"]["inputs"]["images.image_0"]
    assert "b.png" not in json.dumps(e), "one picture is all the adapter reads"
    names = [n["inputs"]["lora_name"] for n in e.values() if n["class_type"] == "LoraLoaderModelOnly"]
    assert names == [ms["edit_lora"], "mine.safetensors"]


def test_ideogram_compose_and_edit():
    ig = MAP["ideogram-4.6"]
    check(G.ideogram46_graph(ig, "a sign", 1, 1000, 700))
    c = G.ideogram46_graph(ig, "x", 1, 1024, 1024, ["a.png", "b.png"])
    check(c)
    assert c["5"]["inputs"]["conditioning"] == ["51", 0]
    assert "13" not in c
    e = G.ideogram46_graph(ig, "x", 1, 1024, 1024, ["a.png"], edit=True)
    check(e)
    assert e["8"]["inputs"]["width"] == e["9"]["inputs"]["width"] == ["12", 0]
    assert e["14"]["inputs"]["images"] == ["13", 0]


def test_every_model_with_the_anime_adapter_names_its_own_build_of_it():
    files = {k: MAP[k]["style_loras"]["animeclassic"]
             for k in ("minimax-h3-image", "moss-image", "ideogram-4.6")}
    assert len({json.dumps(f) for f in files.values()}) == 3
