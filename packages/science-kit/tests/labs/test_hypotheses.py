"""Tests for the hypothesis queue (dedupe, ranking, lifecycle, roundtrip)."""
from __future__ import annotations

import hashlib
import json

import pytest

from dirgha_science.labs.hypotheses import (
    ALLOWED_TRANSITIONS,
    STATUSES,
    Hypothesis,
    HypothesisError,
    HypothesisQueue,
    InvalidTransitionError,
    compute_hypothesis_id,
    novelty_vs_corpus,
)


def make_hypothesis(id="h1", text="alpha beta", novelty=0.5, refs=("r1",), status="open"):
    return Hypothesis(
        id=id,
        text=text,
        source_run_id="run-1",
        novelty_score=novelty,
        support_refs=list(refs),
        status=status,
    )


# --- novelty -------------------------------------------------------------------


def test_novelty_identical_token_set_is_zero():
    assert novelty_vs_corpus("alpha beta", {"alpha", "beta"}) == 0.0


def test_novelty_disjoint_is_one():
    assert novelty_vs_corpus("gamma delta", {"alpha", "beta"}) == 1.0


def test_novelty_partial_is_one_minus_jaccard():
    # tokens {alpha, gamma} vs corpus {alpha, beta, gamma, delta}:
    # jaccard = 2/4 = 0.5 -> novelty 0.5
    assert novelty_vs_corpus("alpha gamma", {"alpha", "beta", "gamma", "delta"}) == 0.5
    # tokens {alpha} vs {alpha, beta, gamma}: jaccard 1/3 -> 2/3
    assert novelty_vs_corpus("alpha", {"alpha", "beta", "gamma"}) == pytest.approx(2 / 3)


def test_novelty_case_and_punctuation_insensitive():
    assert novelty_vs_corpus("Alpha, BETA!", {"alpha", "beta"}) == 0.0


def test_novelty_empty_corpus_and_empty_union():
    assert novelty_vs_corpus("alpha beta", set()) == 1.0
    assert novelty_vs_corpus("", set()) == 1.0  # documented: nothing to overlap


def test_novelty_corpus_phrases_are_tokenised():
    assert novelty_vs_corpus("alpha beta", {"alpha beta"}) == 0.0


# --- id / canonicalisation ------------------------------------------------------


def test_id_is_sha256_prefix_of_canonical_text_and_source():
    expected = hashlib.sha256("alpha beta\x00run-1".encode()).hexdigest()[:12]
    assert compute_hypothesis_id("Alpha  beta", "run-1") == expected
    hyp = Hypothesis(text="Alpha  beta", source_run_id="run-1")
    assert hyp.id == expected
    assert len(hyp.id) == 12


def test_id_differs_by_source_and_by_separator_boundary():
    assert compute_hypothesis_id("alpha beta", "run-1") != compute_hypothesis_id(
        "alpha beta", "run-2"
    )
    assert compute_hypothesis_id("ab", "c") != compute_hypothesis_id("a", "bc")


def test_explicit_id_is_preserved():
    assert make_hypothesis(id="custom-1").id == "custom-1"


# --- construction validation ----------------------------------------------------


def test_hypothesis_defaults():
    hyp = Hypothesis(text="x y", source_run_id="run-1")
    assert hyp.status == "open"
    assert hyp.novelty_score == 0.0
    assert hyp.support_refs == []


@pytest.mark.parametrize("kwargs", [
    {"text": "  ", "source_run_id": "run-1"},
    {"text": "x", "source_run_id": " "},
    {"text": "x", "source_run_id": "run-1", "novelty_score": 1.5},
    {"text": "x", "source_run_id": "run-1", "novelty_score": float("nan")},
    {"text": "x", "source_run_id": "run-1", "status": "bogus"},
    {"text": "x", "source_run_id": "run-1", "support_refs": "one-ref"},
    {"text": "x", "source_run_id": "run-1", "support_refs": ["ok", " "]},
])
def test_invalid_hypothesis_rejected(kwargs):
    with pytest.raises(ValueError):
        Hypothesis(**kwargs)


def test_status_is_normalised_lowercase():
    assert make_hypothesis(status=" Testing ").status == "testing"


# --- add / dedupe -----------------------------------------------------------------


def test_add_returns_open_hypothesis_with_defaults():
    q = HypothesisQueue()
    hyp = q.add("alpha inhibits beta", "run-1", ["ev-1"])
    assert hyp.text == "alpha inhibits beta"
    assert hyp.source_run_id == "run-1"
    assert hyp.support_refs == ["ev-1"]
    assert hyp.status == "open"
    assert hyp.novelty_score == 1.0  # empty corpus: nothing overlaps
    assert len(q) == 1


def test_add_dedupes_by_canonical_id_and_returns_existing_unchanged():
    q = HypothesisQueue()
    first = q.add("Alpha  beta holds", "run-1", ["ev-1"])
    second = q.add("alpha beta holds", "run-1", ["ev-2", "ev-3"])
    assert second.id == first.id
    assert len(q) == 1
    assert q.get(first.id).support_refs == ["ev-1"]  # not merged/overwritten


def test_add_copies_support_refs():
    q = HypothesisQueue()
    refs = ["ev-1"]
    hyp = q.add("alpha beta", "run-1", refs)
    refs.append("ev-2")
    assert hyp.support_refs == ["ev-1"]


def test_queue_corpus_scores_novelty_and_explicit_score_wins():
    q = HypothesisQueue(corpus_terms={"alpha", "beta", "gamma", "delta"})
    scored = q.add("alpha gamma", "run-1", [])
    assert scored.novelty_score == 0.5
    explicit = q.add("alpha gamma rays", "run-1", [], novelty_score=0.25)
    assert explicit.novelty_score == 0.25


def test_add_does_not_mutate_queue_corpus():
    q = HypothesisQueue(corpus_terms={"alpha"})
    q.add("brand new words", "run-1", [])
    assert q.corpus_terms == {"alpha"}


# --- rank determinism -------------------------------------------------------------


def test_rank_sorts_novelty_desc_then_support_count_desc_then_id_asc():
    q = HypothesisQueue(hypotheses=[
        make_hypothesis(id="b-mid", text="t b", novelty=0.5, refs=("r1", "r2")),
        make_hypothesis(id="a-low", text="t a", novelty=0.1, refs=("r1", "r2", "r3")),
        make_hypothesis(id="c-top", text="t c", novelty=0.9, refs=()),
        make_hypothesis(id="a-mid", text="t d", novelty=0.5, refs=("r1", "r2")),
        make_hypothesis(id="z-mid", text="t e", novelty=0.5, refs=("r1",)),
    ])
    ranked = [h.id for h in q.rank()]
    # 0.9 first; the 0.5 group by support count (2 before 1), ties by id asc
    # (a-mid < b-mid); 0.1 last despite having the most support refs.
    assert ranked == ["c-top", "a-mid", "b-mid", "z-mid", "a-low"]


def test_rank_is_deterministic_regardless_of_insertion_order():
    hyps = [
        make_hypothesis(id="h3", text="t3", novelty=0.5, refs=("r1",)),
        make_hypothesis(id="h1", text="t1", novelty=0.5, refs=("r1",)),
        make_hypothesis(id="h2", text="t2", novelty=0.5, refs=("r1",)),
    ]
    forward = HypothesisQueue(hypotheses=hyps)
    backward = HypothesisQueue(hypotheses=list(reversed(hyps)))
    assert [h.id for h in forward.rank()] == ["h1", "h2", "h3"]
    assert [h.id for h in forward.rank()] == [h.id for h in backward.rank()]
    assert [h.id for h in forward.rank()] == [h.id for h in forward.rank()]


def test_rank_does_not_mutate_queue():
    q = HypothesisQueue()
    q.add("one claim", "run-1", [])
    q.add("two claim", "run-1", [])
    before = [h.id for h in q.hypotheses]
    q.rank()
    assert [h.id for h in q.hypotheses] == before


# --- transitions ------------------------------------------------------------------


def test_legal_path_open_testing_confirmed():
    q = HypothesisQueue()
    hyp = q.add("alpha beta", "run-1", ["ev-1"])
    assert q.transition(hyp.id, "testing").status == "testing"
    assert q.transition(hyp.id, "confirmed").status == "confirmed"
    assert q.get(hyp.id).status == "confirmed"


def test_legal_path_open_testing_refuted_accepts_hypothesis_object():
    q = HypothesisQueue()
    hyp = q.add("alpha beta", "run-1", [])
    q.transition(hyp, "testing")
    assert q.transition(hyp, "refuted").status == "refuted"


@pytest.mark.parametrize("from_status,to_status", [
    ("open", "confirmed"),
    ("open", "refuted"),
    ("open", "open"),
    ("testing", "open"),
    ("testing", "testing"),
    ("confirmed", "open"),
    ("confirmed", "testing"),
    ("confirmed", "confirmed"),
    ("refuted", "testing"),
    ("refuted", "refuted"),
])
def test_illegal_transitions_raise_and_do_not_mutate(from_status, to_status):
    q = HypothesisQueue(hypotheses=[make_hypothesis(status=from_status)])
    with pytest.raises(InvalidTransitionError):
        q.transition("h1", to_status)
    assert q.get("h1").status == from_status


def test_illegal_transition_is_also_a_value_error():
    q = HypothesisQueue()
    hyp = q.add("alpha beta", "run-1", [])
    with pytest.raises(ValueError):
        q.transition(hyp.id, "confirmed")  # must pass through testing


def test_unknown_target_status_raises_and_does_not_mutate():
    q = HypothesisQueue()
    hyp = q.add("alpha beta", "run-1", [])
    with pytest.raises(InvalidTransitionError):
        q.transition(hyp.id, "bogus")
    assert hyp.status == "open"


def test_unknown_hypothesis_id_raises_key_error():
    q = HypothesisQueue()
    with pytest.raises(KeyError):
        q.transition("no-such-id", "testing")
    with pytest.raises(KeyError):
        q.get("no-such-id")


def test_transition_table_matches_spec():
    assert set(STATUSES) == {"open", "testing", "confirmed", "refuted"}
    assert ALLOWED_TRANSITIONS["open"] == {"testing"}
    assert ALLOWED_TRANSITIONS["testing"] == {"confirmed", "refuted"}
    assert ALLOWED_TRANSITIONS["confirmed"] == set()
    assert ALLOWED_TRANSITIONS["refuted"] == set()


# --- serialisation roundtrip -------------------------------------------------------


def test_hypothesis_to_from_dict_roundtrip():
    hyp = make_hypothesis(id="h9", novelty=0.75, refs=("a", "b"), status="testing")
    restored = Hypothesis.from_dict(json.loads(json.dumps(hyp.to_dict())))
    assert restored == hyp


def test_queue_roundtrip_preserves_everything():
    q = HypothesisQueue(corpus_terms={"beta", "alpha"})
    a = q.add("alpha inhibits beta", "run-1", ["ev-1", "ev-2"])
    b = q.add("gamma activates delta", "run-2", ["ev-3"], novelty_score=0.25)
    q.transition(a.id, "testing")

    payload = q.to_dict()
    restored = HypothesisQueue.from_dict(json.loads(json.dumps(payload)))

    assert restored.corpus_terms == {"alpha", "beta"}
    assert len(restored) == 2
    assert restored.get(a.id).status == "testing"
    assert restored.get(a.id).support_refs == ["ev-1", "ev-2"]
    assert restored.get(b.id).novelty_score == 0.25
    assert [h.id for h in restored.rank()] == [h.id for h in q.rank()]
    assert restored.to_dict() == payload


def test_queue_from_dict_duplicate_ids_fail_closed():
    hyp = make_hypothesis(id="dup")
    payload = {"version": 1, "corpus_terms": [], "hypotheses": [hyp.to_dict(), hyp.to_dict()]}
    with pytest.raises(HypothesisError):
        HypothesisQueue.from_dict(payload)


def test_queue_from_dict_unknown_status_fail_closed():
    bad = make_hypothesis(id="bad", status="open").to_dict()
    bad["status"] = "pending"
    with pytest.raises(ValueError):
        HypothesisQueue.from_dict({"hypotheses": [bad]})


def test_empty_queue_roundtrip_and_rank():
    q = HypothesisQueue.from_dict(HypothesisQueue().to_dict())
    assert len(q) == 0
    assert q.rank() == []
