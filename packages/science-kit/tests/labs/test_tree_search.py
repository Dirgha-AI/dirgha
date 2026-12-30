"""Tests for experiment tree search over hypotheses.

Covers: seeded pending frontier, expansion order (queue rank, ties by id),
budget cap, best-first ranking, scorer-failure recording (never raises),
and kill+resume via to_dict/from_dict roundtrips with scorer call counts
proving already-expanded nodes are never rescored.
"""
from __future__ import annotations

import json

import pytest

from dirgha_science.labs.hypotheses import Hypothesis, HypothesisQueue
from dirgha_science.labs.tree_search import (
    NODE_STATUSES,
    Node,
    TreeSearch,
    TreeSearchError,
)


def make_hyp(hid, novelty=0.5, refs=(), status="open", source="run-1"):
    return Hypothesis(
        id=hid,
        text=f"text for {hid}",
        source_run_id=source,
        novelty_score=novelty,
        support_refs=list(refs),
        status=status,
    )


def make_queue(*hyps):
    return HypothesisQueue(hypotheses=list(hyps))


class CountingScorer:
    """Deterministic scorer recording every call, in order."""

    def __init__(self, scores=None, fail_ids=(), default=0.0):
        self.scores = dict(scores or {})
        self.fail_ids = set(fail_ids)
        self.default = default
        self.calls: list[str] = []

    def __call__(self, hyp: Hypothesis) -> float:
        self.calls.append(hyp.id)
        if hyp.id in self.fail_ids:
            raise RuntimeError(f"boom-{hyp.id}")
        return self.scores.get(hyp.id, self.default)


# --- Node validation / roundtrip ------------------------------------------------


def test_node_defaults_and_roundtrip():
    node = Node(id="node-0001", hypothesis_id="h1")
    assert node.parent_id is None
    assert node.source == ""
    assert node.score is None
    assert node.status == "pending"
    assert node.error is None

    done = Node(id="n9", hypothesis_id="h9", parent_id=None, source="run-7",
                score=2, status=" Done ")
    assert done.status == "done"
    assert done.score == 2.0
    assert done.source_run_id == "run-7"
    restored = Node.from_dict(json.loads(json.dumps(done.to_dict())))
    assert restored == done


@pytest.mark.parametrize("kwargs", [
    {"id": " ", "hypothesis_id": "h1"},
    {"id": "n1", "hypothesis_id": ""},
    {"id": "n1", "hypothesis_id": "h1", "parent_id": " "},
    {"id": "n1", "hypothesis_id": "h1", "score": float("nan")},
    {"id": "n1", "hypothesis_id": "h1", "score": float("inf")},
    {"id": "n1", "hypothesis_id": "h1", "score": True},
    {"id": "n1", "hypothesis_id": "h1", "score": "high"},
    {"id": "n1", "hypothesis_id": "h1", "status": "bogus"},
])
def test_invalid_node_rejected(kwargs):
    with pytest.raises(TreeSearchError):
        Node(**kwargs)


def test_node_status_table_matches_spec():
    assert NODE_STATUSES == ("pending", "running", "done", "failed")


# --- seeding ----------------------------------------------------------------------


def test_construction_seeds_open_hypotheses_pending_in_rank_order():
    queue = make_queue(
        make_hyp("h-low", novelty=0.1, refs=("r1", "r2", "r3")),
        make_hyp("h-top", novelty=0.9),
        make_hyp("h-mid", novelty=0.5, refs=("r1",)),
        make_hyp("h-closed", novelty=1.0, status="confirmed"),
    )
    scorer = CountingScorer()
    ts = TreeSearch(queue, scorer, budget_nodes=10)

    # Only open hypotheses are seeded, in queue.rank() order, all pending.
    assert [n.hypothesis_id for n in ts.nodes] == ["h-top", "h-mid", "h-low"]
    assert [n.id for n in ts.nodes] == ["node-0001", "node-0002", "node-0003"]
    assert all(n.status == "pending" and n.score is None for n in ts.nodes)
    assert all(n.parent_id is None for n in ts.nodes)  # root children
    assert all(n.source == "run-1" for n in ts.nodes)
    assert [n.hypothesis_id for n in ts.children()] == ["h-top", "h-mid", "h-low"]
    assert scorer.calls == []  # seeding never scores
    assert [n.hypothesis_id for n in ts.pending_nodes()] == ["h-top", "h-mid", "h-low"]


def test_empty_queue_tree():
    scorer = CountingScorer()
    ts = TreeSearch(HypothesisQueue(), scorer, budget_nodes=5)
    assert ts.nodes == []
    assert ts.expand() is None
    assert ts.best_first() == []
    assert scorer.calls == []
    restored = TreeSearch.from_dict(json.loads(json.dumps(ts.to_dict())), scorer=scorer)
    assert restored.nodes == []
    assert restored.expand() is None


# --- expansion order -------------------------------------------------------------


def test_expand_takes_top_ranked_open_hypothesis_first():
    queue = make_queue(
        make_hyp("h-low", novelty=0.1, refs=("r1", "r2", "r3")),
        make_hyp("h-top", novelty=0.9),
        make_hyp("h-mid", novelty=0.5, refs=("r1",)),
    )
    scorer = CountingScorer({"h-top": 0.3, "h-mid": 0.2, "h-low": 0.1})
    ts = TreeSearch(queue, scorer, budget_nodes=10)

    expanded = [ts.expand(), ts.expand(), ts.expand()]
    assert [n.hypothesis_id for n in expanded] == ["h-top", "h-mid", "h-low"]
    assert [n.score for n in expanded] == [0.3, 0.2, 0.1]
    assert all(n.status == "done" for n in expanded)
    assert scorer.calls == ["h-top", "h-mid", "h-low"]
    assert ts.expanded_count == 3

    # Exhausted frontier: no node, no further scorer calls.
    assert ts.expand() is None
    assert scorer.calls == ["h-top", "h-mid", "h-low"]


def test_expand_order_tie_breaks_by_hypothesis_id():
    # Identical novelty and support counts: queue rank falls back to id asc,
    # regardless of insertion order.
    queue = make_queue(
        make_hyp("h-c", novelty=0.5),
        make_hyp("h-a", novelty=0.5),
        make_hyp("h-b", novelty=0.5),
    )
    scorer = CountingScorer(default=1.0)
    ts = TreeSearch(queue, scorer, budget_nodes=10)
    order = [ts.expand().hypothesis_id for _ in range(3)]
    assert order == ["h-a", "h-b", "h-c"]
    assert scorer.calls == ["h-a", "h-b", "h-c"]


def test_expand_is_deterministic_regardless_of_insertion_order():
    hyps = [
        make_hyp("h3", novelty=0.5),
        make_hyp("h1", novelty=0.5),
        make_hyp("h2", novelty=0.9),
    ]
    results = []
    for ordered in (hyps, list(reversed(hyps))):
        scorer = CountingScorer(default=0.25)
        ts = TreeSearch(make_queue(*ordered), scorer, budget_nodes=10)
        while ts.expand() is not None:
            pass
        results.append(([n.hypothesis_id for n in ts.nodes],
                        [n.hypothesis_id for n in ts.best_first()],
                        list(scorer.calls)))
    assert results[0] == results[1]
    assert results[0][0] == ["h2", "h1", "h3"]


def test_expand_specific_pending_hypothesis():
    queue = make_queue(make_hyp("h1", novelty=0.9), make_hyp("h2", novelty=0.1))
    scorer = CountingScorer(default=1.0)
    ts = TreeSearch(queue, scorer, budget_nodes=10)
    node = ts.expand("h2")
    assert node.hypothesis_id == "h2" and node.status == "done"
    assert ts.expand("h2") is None  # already expanded
    with pytest.raises(KeyError):
        ts.expand("no-such-hypothesis")
    assert scorer.calls == ["h2"]


def test_running_status_observable_during_scoring():
    queue = make_queue(make_hyp("h1"))
    seen = {}

    def scorer(hyp):
        seen["status"] = ts.get("node-0001").status
        return 1.0

    ts = TreeSearch(queue, scorer, budget_nodes=5)
    node = ts.expand()
    assert seen["status"] == "running"
    assert node.status == "done"


# --- best_first --------------------------------------------------------------------


def test_best_first_ranks_score_desc_tie_node_id_asc():
    queue = make_queue(
        make_hyp("h1", novelty=0.9),
        make_hyp("h2", novelty=0.8),
        make_hyp("h3", novelty=0.7),
        make_hyp("h4", novelty=0.6),
    )
    # Scorer ranking deliberately disagrees with queue novelty ranking.
    scorer = CountingScorer({"h1": 0.5, "h2": 0.9, "h3": 0.5, "h4": 0.1})
    ts = TreeSearch(queue, scorer, budget_nodes=10)
    assert ts.best_first() == []

    ts.expand(); ts.expand(); ts.expand(); ts.expand()
    ranked = ts.best_first()
    # 0.9 first; the two 0.5 ties by node id asc (node-0001 h1 before node-0003 h3).
    assert [n.hypothesis_id for n in ranked] == ["h2", "h1", "h3", "h4"]
    assert [n.score for n in ranked] == [0.9, 0.5, 0.5, 0.1]
    assert [n.hypothesis_id for n in ts.best_first(limit=2)] == ["h2", "h1"]


# --- budget --------------------------------------------------------------------------


def test_budget_cap_enforced_beyond_budget_stays_pending():
    queue = make_queue(
        make_hyp("h1", novelty=0.9),
        make_hyp("h2", novelty=0.8),
        make_hyp("h3", novelty=0.7),
        make_hyp("h4", novelty=0.6),
    )
    scorer = CountingScorer(default=1.0)
    ts = TreeSearch(queue, scorer, budget_nodes=2)

    first = ts.expand()
    second = ts.expand()
    assert (first.status, second.status) == ("done", "done")
    assert ts.expanded_count == 2

    # Beyond budget: no node returned/scored, frontier stays pending.
    assert ts.expand() is None
    assert ts.expand() is None
    assert scorer.calls == ["h1", "h2"]
    by_hyp = {n.hypothesis_id: n for n in ts.nodes}
    assert by_hyp["h3"].status == "pending" and by_hyp["h3"].score is None
    assert by_hyp["h4"].status == "pending" and by_hyp["h4"].score is None
    assert [n.hypothesis_id for n in ts.pending_nodes()] == ["h3", "h4"]
    assert [n.hypothesis_id for n in ts.best_first()] == ["h1", "h2"]


def test_zero_budget_expands_nothing():
    queue = make_queue(make_hyp("h1"), make_hyp("h2"))
    scorer = CountingScorer(default=1.0)
    ts = TreeSearch(queue, scorer, budget_nodes=0)
    assert ts.expand() is None
    assert scorer.calls == []
    assert all(n.status == "pending" for n in ts.nodes)


@pytest.mark.parametrize("bad_budget", [-1, 1.5, "2", True])
def test_invalid_budget_rejected(bad_budget):
    with pytest.raises(TreeSearchError):
        TreeSearch(make_queue(make_hyp("h1")), CountingScorer(), budget_nodes=bad_budget)


def test_non_callable_scorer_rejected():
    with pytest.raises(TreeSearchError):
        TreeSearch(make_queue(make_hyp("h1")), "not-callable", budget_nodes=1)  # type: ignore[arg-type]


# --- scorer failures ------------------------------------------------------------------


def test_scorer_failure_recorded_failed_never_raises():
    queue = make_queue(
        make_hyp("h-top", novelty=0.9),
        make_hyp("h-next", novelty=0.5),
    )
    scorer = CountingScorer({"h-next": 3.5}, fail_ids={"h-top"})
    ts = TreeSearch(queue, scorer, budget_nodes=10)

    failed = ts.expand()  # must not raise
    assert failed.hypothesis_id == "h-top"
    assert failed.status == "failed"
    assert failed.score is None
    assert "RuntimeError" in failed.error and "boom-h-top" in failed.error

    # Search continues past the failure.
    ok = ts.expand()
    assert ok.hypothesis_id == "h-next" and ok.status == "done" and ok.score == 3.5
    assert scorer.calls == ["h-top", "h-next"]
    assert [n.hypothesis_id for n in ts.best_first()] == ["h-next"]  # failed excluded
    assert ts.expand() is None


@pytest.mark.parametrize("bad_score", [float("nan"), float("inf"), "high", None, True, [1.0]])
def test_invalid_scorer_score_recorded_failed(bad_score):
    queue = make_queue(make_hyp("h1"))
    ts = TreeSearch(queue, lambda hyp: bad_score, budget_nodes=5)
    node = ts.expand()  # never raises
    assert node.status == "failed"
    assert node.score is None
    assert node.error is not None and "finite number" in node.error


def test_failed_expansion_counts_toward_budget():
    queue = make_queue(make_hyp("h1", novelty=0.9), make_hyp("h2", novelty=0.1))
    scorer = CountingScorer(default=1.0, fail_ids={"h1"})
    ts = TreeSearch(queue, scorer, budget_nodes=1)
    assert ts.expand().status == "failed"
    assert ts.expand() is None  # budget spent on the failed expansion
    assert scorer.calls == ["h1"]
    assert ts.get("node-0002").status == "pending"


# --- kill + resume -----------------------------------------------------------------------


def make_three_hyp_queue():
    return make_queue(
        make_hyp("h1", novelty=0.9),
        make_hyp("h2", novelty=0.8),
        make_hyp("h3", novelty=0.7),
    )


def test_resume_roundtrip_does_not_rescore_done_nodes():
    queue = make_three_hyp_queue()
    scorer1 = CountingScorer({"h1": 0.1, "h2": 0.2, "h3": 0.3})
    ts = TreeSearch(queue, scorer1, budget_nodes=10)
    ts.expand()
    ts.expand()
    assert scorer1.calls == ["h1", "h2"]

    # Simulate kill: only the JSON state survives.
    state = json.loads(json.dumps(ts.to_dict()))

    scorer2 = CountingScorer({"h1": 99.0, "h2": 99.0, "h3": 0.3})
    restored = TreeSearch.from_dict(state, queue, scorer2)
    assert scorer2.calls == []  # restoring scores nothing
    assert scorer1.calls == ["h1", "h2"]

    by_hyp = {n.hypothesis_id: n for n in restored.nodes}
    assert by_hyp["h1"].status == "done" and by_hyp["h1"].score == 0.1  # not rescored to 99
    assert by_hyp["h2"].status == "done" and by_hyp["h2"].score == 0.2
    assert by_hyp["h3"].status == "pending" and by_hyp["h3"].score is None
    assert [n.hypothesis_id for n in restored.pending_nodes()] == ["h3"]
    assert [n.id for n in restored.nodes] == ["node-0001", "node-0002", "node-0003"]

    # Resuming the frontier scores only the remaining pending node.
    node = restored.expand()
    assert node.hypothesis_id == "h3" and node.score == 0.3
    assert scorer2.calls == ["h3"]
    assert restored.expand() is None
    assert scorer2.calls == ["h3"]
    assert [n.hypothesis_id for n in restored.best_first()] == ["h3", "h2", "h1"]


def test_resume_classmethod_and_instance_forms():
    queue = make_three_hyp_queue()
    scorer1 = CountingScorer(default=1.0)
    ts = TreeSearch(queue, scorer1, budget_nodes=10)
    ts.expand()
    state = json.loads(json.dumps(ts.to_dict()))

    # Class form: TreeSearch.resume(state, queue, scorer)
    scorer2 = CountingScorer(default=2.0)
    via_class = TreeSearch.resume(state, queue, scorer2)
    assert scorer2.calls == []
    assert [n.hypothesis_id for n in via_class.pending_nodes()] == ["h2", "h3"]

    # Instance form: fresh.resume(state) keeps its own queue/scorer.
    scorer3 = CountingScorer(default=3.0)
    fresh = TreeSearch(queue, scorer3, budget_nodes=10)
    result = fresh.resume(state)
    assert result is fresh
    assert scorer3.calls == []
    assert fresh.get("node-0001").status == "done"
    assert [n.hypothesis_id for n in fresh.pending_nodes()] == ["h2", "h3"]
    assert fresh.expand().hypothesis_id == "h2"
    assert scorer3.calls == ["h2"]  # done h1 not rescored


def test_resume_restores_queue_from_state_when_not_supplied():
    queue = make_three_hyp_queue()
    ts = TreeSearch(queue, CountingScorer(default=1.0), budget_nodes=10)
    ts.expand()
    state = json.loads(json.dumps(ts.to_dict()))

    restored = TreeSearch.from_dict(state)  # no queue, no scorer
    assert [h.id for h in restored.queue.rank()] == ["h1", "h2", "h3"]
    assert [n.hypothesis_id for n in restored.best_first()] == ["h1"]
    assert [n.hypothesis_id for n in restored.pending_nodes()] == ["h2", "h3"]
    assert restored.budget_nodes == 10

    # Without a scorer, expansion records a failure instead of raising.
    scorerless = TreeSearch.from_dict(state, queue)
    node = scorerless.expand()
    assert node.status == "failed" and node.score is None
    assert "scorer is missing" in node.error


def test_resume_running_node_returns_to_pending_and_is_retried():
    queue = make_three_hyp_queue()
    ts = TreeSearch(queue, CountingScorer(default=1.0), budget_nodes=10)
    ts.expand()
    state = json.loads(json.dumps(ts.to_dict()))
    # Simulate a kill while h2 was running: snapshot captured running.
    state["nodes"][1]["status"] = "running"
    state["nodes"][1]["score"] = None

    scorer2 = CountingScorer(default=7.0)
    restored = TreeSearch.from_dict(state, queue, scorer2)
    assert restored.get("node-0002").status == "pending"
    assert scorer2.calls == []
    node = restored.expand()
    assert node.hypothesis_id == "h2" and node.score == 7.0
    assert scorer2.calls == ["h2"]


def test_resume_preserves_failed_nodes_without_rescoring():
    queue = make_three_hyp_queue()
    scorer1 = CountingScorer(default=1.0, fail_ids={"h1"})
    ts = TreeSearch(queue, scorer1, budget_nodes=10)
    assert ts.expand().status == "failed"
    state = json.loads(json.dumps(ts.to_dict()))

    scorer2 = CountingScorer(default=5.0)
    restored = TreeSearch.from_dict(state, queue, scorer2)
    failed = restored.get("node-0001")
    assert failed.status == "failed" and failed.score is None
    assert "boom-h1" in failed.error
    assert scorer2.calls == []
    assert restored.expand().hypothesis_id == "h2"
    assert scorer2.calls == ["h2"]  # failed h1 not retried/rescored


def test_to_from_dict_roundtrip_preserves_full_state():
    queue = make_three_hyp_queue()
    scorer = CountingScorer({"h1": 0.5}, fail_ids={"h2"})
    ts = TreeSearch(queue, scorer, budget_nodes=2)
    ts.expand()  # done
    ts.expand()  # failed; budget now spent, h3 stays pending
    state = ts.to_dict()
    assert state["version"] == 1
    assert state["budget_nodes"] == 2
    assert [n["id"] for n in state["nodes"]] == ["node-0001", "node-0002", "node-0003"]

    restored = TreeSearch.from_dict(json.loads(json.dumps(state)), scorer=CountingScorer())
    assert restored.to_dict() == state
    assert restored.expand() is None  # budget still spent after resume


def test_resume_budget_override_can_extend_search():
    queue = make_three_hyp_queue()
    scorer1 = CountingScorer(default=1.0)
    ts = TreeSearch(queue, scorer1, budget_nodes=1)
    ts.expand()
    state = json.loads(json.dumps(ts.to_dict()))

    scorer2 = CountingScorer(default=2.0)
    restored = TreeSearch.from_dict(state, queue, scorer2, budget_nodes=10)
    assert restored.expand().hypothesis_id == "h2"
    assert restored.expand().hypothesis_id == "h3"
    assert scorer2.calls == ["h2", "h3"]


def test_hypothesis_added_after_construction_is_seeded_on_expand():
    queue = make_queue(make_hyp("h1", novelty=0.5))
    scorer = CountingScorer(default=1.0)
    ts = TreeSearch(queue, scorer, budget_nodes=10)
    assert len(ts.nodes) == 1
    queue.add("brand new claim", "run-1", [], novelty_score=1.0)
    node = ts.expand()  # newly added hypothesis outranks h1
    assert node.hypothesis_id != "h1"
    assert scorer.calls == [node.hypothesis_id]
    assert ts.expand().hypothesis_id == "h1"


# --- state validation ---------------------------------------------------------------------


def test_from_dict_rejects_invalid_states():
    queue = make_three_hyp_queue()
    ts = TreeSearch(queue, CountingScorer(default=1.0), budget_nodes=10)
    ts.expand()
    good = json.loads(json.dumps(ts.to_dict()))

    with pytest.raises(TreeSearchError):
        TreeSearch.from_dict("not-a-dict")  # type: ignore[arg-type]

    bad_version = json.loads(json.dumps(good))
    bad_version["version"] = 99
    with pytest.raises(TreeSearchError):
        TreeSearch.from_dict(bad_version, queue, CountingScorer())

    dup_ids = json.loads(json.dumps(good))
    dup_ids["nodes"][1]["id"] = dup_ids["nodes"][0]["id"]
    with pytest.raises(TreeSearchError):
        TreeSearch.from_dict(dup_ids, queue, CountingScorer())

    dup_hyp = json.loads(json.dumps(good))
    dup_hyp["nodes"][1]["hypothesis_id"] = dup_hyp["nodes"][0]["hypothesis_id"]
    with pytest.raises(TreeSearchError):
        TreeSearch.from_dict(dup_hyp, queue, CountingScorer())

    bad_status = json.loads(json.dumps(good))
    bad_status["nodes"][0]["status"] = "exploded"
    with pytest.raises(TreeSearchError):
        TreeSearch.from_dict(bad_status, queue, CountingScorer())

    bad_budget = json.loads(json.dumps(good))
    bad_budget["budget_nodes"] = -3
    with pytest.raises(TreeSearchError):
        TreeSearch.from_dict(bad_budget, queue, CountingScorer())
