"""A Qwen Image 2.1 reference render never samples at seed 0 (COSTU-44).

Measured on the pod: seed 0 with a reference staged comes back deep-fried and
stuck on the reference's framing; seeds 1, 2, 3, 7 and 21 on the identical
graph render clean. Every sheet and panel defaults to `payload.seed or 0`."""
import os

from handlers.images import qwen21_seed

SRC = open(os.path.join(os.path.dirname(__file__), "..", "handlers", "images.py")).read()


def test_a_reference_render_at_seed_0_gets_a_derived_seed():
    s = qwen21_seed(0, "56018751-e52e-433f-994d-36f4f2462271", 1)
    assert s and s != 0
    assert 0 < s <= 0x7FFFFFFF


def test_the_derived_seed_is_deterministic_per_job_and_differs_between_jobs():
    a = qwen21_seed(0, "job-a", 2)
    assert a == qwen21_seed(0, "job-a", 2), "a retry of one row must sample the same seed"
    assert a != qwen21_seed(0, "job-b", 2)


def test_an_explicit_seed_is_honoured():
    assert qwen21_seed(42, "job-a", 3) == 42
    assert qwen21_seed(1, "job-a", 1) == 1


def test_text_to_image_keeps_seed_0():
    """t2i at seed 0 was measured clean; the substitution is scoped to refs."""
    assert qwen21_seed(0, "job-a", 0) == 0


def test_the_qwen21_branch_substitutes_before_it_builds_the_graph():
    branch = SRC[SRC.index('elif fam == "qwen21"'):SRC.index('elif fam == "qwen" and')]
    i_seed = branch.index("qwen21_seed(seed, jid, len(ref_names))")
    i_graph = branch.index("graphs.qwen21_graph(")
    assert i_seed < i_graph
    assert "seed = s21" in branch, "the asset's meta must record the seed actually sampled"
