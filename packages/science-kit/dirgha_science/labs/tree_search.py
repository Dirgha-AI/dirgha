"""Deterministic best-first tree search over a hypothesis queue (stdlib only).

Model
-----
The tree has an implicit root. At construction every *open* hypothesis in
the queue is seeded, in :meth:`HypothesisQueue.rank` order (novelty desc,
support-ref count desc, id asc), as a pending child node of that root
(``parent_id is None``). Node ids are assigned deterministically in seed
order (``node-0001``, ``node-0002``, ...), so lex order of node ids matches
seed order. Seeding never calls the scorer.

Expansion
---------
:meth:`TreeSearch.expand` sync-seeds any open hypothesis added to the queue
after construction, then takes the top-ranked remaining pending hypothesis
(queue rank order, ties by node id), marks its node ``running``, and scores
the hypothesis with the injected scorer. A finite numeric score records
``done`` with that score; a scorer exception, a missing hypothesis/scorer,
or a non-numeric/non-finite score records ``failed`` with ``score=None`` and
an ``error`` string. Scorer failures never propagate out of ``expand``.

The queue itself is not mutated: hypothesis lifecycle status stays owned by
:meth:`HypothesisQueue.transition`; the tree tracks its own frontier nodes.

Budget
------
``budget_nodes`` caps the number of *expanded* nodes (``done`` + ``failed``,
i.e. scorer calls). ``None`` means unlimited. Once the budget is spent
``expand`` returns ``None``, makes no scorer call, and every node beyond the
budget stays ``pending`` with ``score=None``.

Best-first
----------
:meth:`TreeSearch.best_first` returns only ``done`` nodes, ranked by score
descending with node id ascending as the deterministic tie-break.

Resume
------
:meth:`TreeSearch.to_dict` is JSON-serialisable (versioned; nodes sorted by
id; the queue snapshot included). :meth:`TreeSearch.from_dict` and
:meth:`TreeSearch.resume` rebuild a search from such a state without calling
the scorer: ``done``/``failed`` nodes keep their recorded score/error and are
never rescored, ``pending`` nodes are restored as the remaining frontier,
and a node left ``running`` by a kill mid-score is restored as ``pending``
so it is retried. The scorer is not serialisable, so a restored search that
should keep expanding must be given a (fresh) scorer; the call count on that
scorer then proves expanded nodes were not rescored.
"""
from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Callable, Iterable, Iterator

from .hypotheses import Hypothesis, HypothesisQueue

__all__ = [
    "EXPANDED_STATUSES",
    "NODE_STATUSES",
    "STATUSES",
    "TERMINAL_NODE_STATUSES",
    "Node",
    "TreeSearch",
    "TreeSearchError",
]

NODE_STATUSES = ("pending", "running", "done", "failed")
STATUSES = NODE_STATUSES
TERMINAL_NODE_STATUSES = frozenset({"done", "failed"})
EXPANDED_STATUSES = TERMINAL_NODE_STATUSES

_UNSET = object()
_NODE_NUMBER_RE = re.compile(r"^node-(\d+)$")


class TreeSearchError(ValueError):
    """A node, tree state, or tree-search configuration is invalid."""


def _validate_budget(budget) -> int | None:
    if budget is None:
        return None
    if isinstance(budget, bool) or not isinstance(budget, int):
        raise TreeSearchError(f"budget_nodes must be an int or None, got {budget!r}")
    if budget < 0:
        raise TreeSearchError(f"budget_nodes must be >= 0, got {budget!r}")
    return budget


def _validate_score(score, *, what: str = "score") -> float | None:
    if score is None:
        return None
    if isinstance(score, bool) or not isinstance(score, (int, float)):
        raise TreeSearchError(f"{what} must be a finite number or None, got {score!r}")
    value = float(score)
    if not math.isfinite(value):
        raise TreeSearchError(f"{what} must be finite, got {score!r}")
    return value


def _validate_scorer_score(raw) -> float:
    """A scorer return must be a finite number (``None`` is a failure)."""
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise TreeSearchError(f"scorer score must be a finite number, got {raw!r}")
    value = float(raw)
    if not math.isfinite(value):
        raise TreeSearchError(f"scorer score must be a finite number, got {raw!r}")
    return value


@dataclass
class Node:
    """One node in the search tree.

    ``parent_id=None`` marks a child of the implicit root. ``source`` is the
    originating hypothesis' ``source_run_id`` (see :attr:`source_run_id`).
    ``score`` is ``None`` until expansion succeeds; ``error`` records a
    scorer failure (status ``failed``) and is ``None`` otherwise.
    """

    id: str
    hypothesis_id: str
    parent_id: str | None = None
    source: str = ""
    score: float | None = None
    status: str = "pending"
    error: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.id, str) or not self.id.strip():
            raise TreeSearchError(f"node id must be a non-blank string, got {self.id!r}")
        if not isinstance(self.hypothesis_id, str) or not self.hypothesis_id.strip():
            raise TreeSearchError(
                f"hypothesis_id must be a non-blank string, got {self.hypothesis_id!r}"
            )
        if self.parent_id is not None and (
            not isinstance(self.parent_id, str) or not self.parent_id.strip()
        ):
            raise TreeSearchError(
                f"parent_id must be None or a non-blank string, got {self.parent_id!r}"
            )
        if self.source is None:
            self.source = ""
        if not isinstance(self.source, str):
            raise TreeSearchError(f"source must be a string, got {type(self.source).__name__}")
        self.score = _validate_score(self.score)
        if not isinstance(self.status, str):
            raise TreeSearchError(f"status must be a string, got {self.status!r}")
        normalised = self.status.strip().lower()
        if normalised not in NODE_STATUSES:
            raise TreeSearchError(
                f"unknown node status {self.status!r}; expected one of {NODE_STATUSES}"
            )
        self.status = normalised
        if self.error is not None and not isinstance(self.error, str):
            raise TreeSearchError(f"error must be a string or None, got {self.error!r}")

    @property
    def source_run_id(self) -> str:
        """Alias for ``source`` (the hypothesis' source run id)."""
        return self.source

    @property
    def is_terminal(self) -> bool:
        return self.status in TERMINAL_NODE_STATUSES

    @classmethod
    def from_dict(cls, d: dict) -> "Node":
        if not isinstance(d, dict):
            raise TreeSearchError(f"node must be a dict, got {type(d).__name__}")
        payload = {k: d[k] for k in cls.__dataclass_fields__ if k in d}
        try:
            return cls(**payload)
        except TreeSearchError:
            raise
        except TypeError as exc:
            raise TreeSearchError(f"invalid node record: {exc}") from exc

    def to_dict(self) -> dict:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}


def _parse_restore_args(args: tuple, kwargs: dict):
    """Parse the flexible resume/from_dict call forms.

    Canonical forms: ``(state,)``, ``(state, queue, scorer)``,
    ``(state, queue=..., scorer=..., budget_nodes=...)``. A bare callable
    positional is taken as the scorer and a bare int as the budget, so
    ``(state, scorer)`` also works. Returns
    ``(state, queue_or_None, scorer_or_None, budget_or_UNSET)``.
    """
    kwargs = dict(kwargs)
    queue = kwargs.pop("queue", None)
    scorer = kwargs.pop("scorer", None)
    budget = kwargs.pop("budget_nodes", _UNSET)
    for alias in ("budget", "max_nodes", "node_budget"):
        if alias in kwargs:
            value = kwargs.pop(alias)
            if budget is not _UNSET and value != budget:
                raise TreeSearchError(f"conflicting restore budgets: {budget!r} vs {value!r}")
            budget = value
    state = _UNSET
    if args:
        state, args = args[0], args[1:]
    for alias in ("state", "state_dict", "payload", "data"):
        if alias in kwargs:
            value = kwargs.pop(alias)
            if state is not _UNSET and value is not state:
                raise TreeSearchError("conflicting restore states")
            state = value
    if kwargs:
        unknown = ", ".join(sorted(kwargs))
        raise TreeSearchError(f"unknown restore argument(s): {unknown}")
    if state is _UNSET:
        raise TreeSearchError("restore state is required")
    for arg in args:
        if isinstance(arg, HypothesisQueue):
            if queue is not None and queue is not arg:
                raise TreeSearchError("conflicting queue arguments")
            queue = arg
        elif isinstance(arg, bool):
            raise TreeSearchError(f"unsupported restore argument {arg!r}")
        elif isinstance(arg, int):
            if budget is not _UNSET and arg != budget:
                raise TreeSearchError(f"conflicting restore budgets: {budget!r} vs {arg!r}")
            budget = arg
        elif callable(arg):
            if scorer is not None and scorer is not arg:
                raise TreeSearchError("conflicting scorer arguments")
            scorer = arg
        else:
            raise TreeSearchError(f"unsupported restore argument {arg!r}")
    return state, queue, scorer, budget


def _resume_impl(instance, cls, *args, **kwargs):
    """Shared body for ``TreeSearch.resume(state, ...)`` (classmethod form,
    returns a new search) and ``instance.resume(state, ...)`` (restores the
    instance in place from the state, keeping its queue/scorer/budget unless
    overridden)."""
    state, queue, scorer, budget = _parse_restore_args(args, kwargs)
    if instance is None:
        return cls._from_state(state, queue, scorer, budget)
    effective_queue = queue if queue is not None else instance.queue
    effective_scorer = scorer if scorer is not None else instance.scorer
    effective_budget = budget if budget is not _UNSET else instance.budget_nodes
    restored = cls._from_state(state, effective_queue, effective_scorer, effective_budget)
    instance.queue = restored.queue
    instance.scorer = restored.scorer
    instance.budget_nodes = restored.budget_nodes
    instance._nodes_by_id = restored._nodes_by_id
    instance._by_hypothesis = restored._by_hypothesis
    instance._next_node_number = restored._next_node_number
    return instance


class _ResumeDescriptor:
    """Binds ``resume`` as both a classmethod and an instance method."""

    def __init__(self, impl) -> None:
        self._impl = impl

    def __get__(self, obj, objtype=None):
        impl = self._impl
        owner = objtype if objtype is not None else type(obj)

        def resume(*args, **kwargs):
            return impl(obj, owner, *args, **kwargs)

        resume.__name__ = "resume"
        resume.__doc__ = impl.__doc__
        return resume


class TreeSearch:
    """Best-first expansion over the open hypotheses of ``queue``.

    ``scorer`` turns a :class:`Hypothesis` into a finite numeric score.
    ``budget_nodes`` (alias ``budget``) caps scored expansions; ``None``
    (the default) is unlimited.
    """

    def __init__(
        self,
        queue: HypothesisQueue,
        scorer: Callable[[Hypothesis], float] | None,
        budget_nodes: int | None = None,
        **kwargs,
    ) -> None:
        for alias in ("budget", "max_nodes", "node_budget"):
            if alias in kwargs:
                value = kwargs.pop(alias)
                if budget_nodes is not None and value != budget_nodes:
                    raise TreeSearchError(
                        f"conflicting budgets: {budget_nodes!r} vs {value!r}"
                    )
                budget_nodes = value
        if kwargs:
            unknown = ", ".join(sorted(kwargs))
            raise TreeSearchError(f"unknown TreeSearch argument(s): {unknown}")
        if not isinstance(queue, HypothesisQueue):
            raise TreeSearchError(
                f"queue must be a HypothesisQueue, got {type(queue).__name__}"
            )
        if not callable(scorer):
            raise TreeSearchError(f"scorer must be callable, got {scorer!r}")
        self._setup(queue, scorer, _validate_budget(budget_nodes))
        self._seed_missing()

    # -- setup / seeding -----------------------------------------------------

    def _setup(self, queue, scorer, budget_nodes) -> None:
        self.queue: HypothesisQueue = queue if queue is not None else HypothesisQueue()
        self.scorer = scorer
        self.budget_nodes: int | None = budget_nodes
        self._nodes_by_id: dict[str, Node] = {}
        self._by_hypothesis: dict[str, Node] = {}
        self._next_node_number: int = 1

    def _new_node_id(self) -> str:
        while True:
            candidate = f"node-{self._next_node_number:04d}"
            self._next_node_number += 1
            if candidate not in self._nodes_by_id:
                return candidate

    def _seed_missing(self) -> None:
        """Seed a pending root child for each open, unseeded hypothesis,
        in queue rank order. Never calls the scorer."""
        for hyp in self.queue.rank():
            if hyp.status != "open" or hyp.id in self._by_hypothesis:
                continue
            node = Node(
                id=self._new_node_id(),
                hypothesis_id=hyp.id,
                parent_id=None,
                source=hyp.source_run_id,
                score=None,
                status="pending",
            )
            self._nodes_by_id[node.id] = node
            self._by_hypothesis[node.hypothesis_id] = node

    # -- container conveniences ------------------------------------------------

    def __len__(self) -> int:
        return len(self._nodes_by_id)

    def __iter__(self) -> Iterator[Node]:
        return iter(self.nodes)

    def __contains__(self, item: object) -> bool:
        node_id = item.id if isinstance(item, Node) else item
        return node_id in self._nodes_by_id

    @property
    def nodes(self) -> list[Node]:
        """All nodes, sorted by node id (deterministic)."""
        return [self._nodes_by_id[k] for k in sorted(self._nodes_by_id)]

    @property
    def expanded_count(self) -> int:
        """Number of expanded nodes (``done`` + ``failed``) so far."""
        return sum(1 for n in self._nodes_by_id.values() if n.status in EXPANDED_STATUSES)

    def get(self, node_id: str | Node) -> Node:
        nid = node_id.id if isinstance(node_id, Node) else node_id
        try:
            return self._nodes_by_id[nid]  # type: ignore[index]
        except (KeyError, TypeError):
            raise KeyError(f"unknown node {nid!r}") from None

    def children(self, parent_id: str | Node | None = None) -> list[Node]:
        """Nodes whose ``parent_id`` matches, sorted by node id.
        ``children()`` with no argument lists root children."""
        pid = parent_id.id if isinstance(parent_id, Node) else parent_id
        return [n for n in self.nodes if n.parent_id == pid]

    # -- ranking ---------------------------------------------------------------

    def _rank_index(self) -> dict[str, int]:
        return {h.id: i for i, h in enumerate(self.queue.rank())}

    def _pending_sorted(self) -> list[Node]:
        rank_index = self._rank_index()
        pending = [n for n in self._nodes_by_id.values() if n.status == "pending"]
        pending.sort(
            key=lambda n: (rank_index.get(n.hypothesis_id, len(rank_index)), n.id)
        )
        return pending

    def pending_nodes(self) -> list[Node]:
        """Pending frontier in expansion order (queue rank, then node id)."""
        return self._pending_sorted()

    def frontier(self) -> list[Node]:
        """Alias for :meth:`pending_nodes`."""
        return self._pending_sorted()

    def best_first(self, limit: int | None = None) -> list[Node]:
        """Done nodes ranked by score desc, ties by node id asc."""
        if limit is not None and (
            isinstance(limit, bool) or not isinstance(limit, int) or limit < 0
        ):
            raise TreeSearchError(f"limit must be a non-negative int or None, got {limit!r}")
        ranked = [n for n in self._nodes_by_id.values() if n.status == "done"]
        ranked.sort(key=lambda n: (-(n.score if n.score is not None else float("-inf")), n.id))
        return ranked if limit is None else ranked[:limit]

    # -- expansion ---------------------------------------------------------------

    def expand(self, hypothesis_id: str | Hypothesis | None = None) -> Node | None:
        """Expand the top-ranked pending hypothesis and return its node.

        With no argument the top-ranked pending hypothesis (queue rank
        order) is taken; ``hypothesis_id`` may name a specific pending
        hypothesis (unknown id -> ``KeyError``; a non-pending node -> ``None``).
        Returns ``None`` when nothing is pending or the budget is spent.
        Scorer failures are recorded on the node as ``failed``; this method
        never raises for a scorer failure.
        """
        self._seed_missing()
        if self.budget_nodes is not None and self.expanded_count >= self.budget_nodes:
            return None

        if hypothesis_id is not None:
            hid = hypothesis_id.id if isinstance(hypothesis_id, Hypothesis) else hypothesis_id
            node = self._by_hypothesis.get(hid)  # type: ignore[arg-type]
            if node is None:
                raise KeyError(f"unknown hypothesis {hid!r}")
            if node.status != "pending":
                return None
        else:
            pending = self._pending_sorted()
            if not pending:
                return None
            node = pending[0]

        node.status = "running"
        node.score = None
        node.error = None
        try:
            hyp = self.queue.get(node.hypothesis_id)
            if self.scorer is None:
                raise TreeSearchError("scorer is missing; cannot expand pending node")
            raw = self.scorer(hyp)
            node.score = _validate_scorer_score(raw)
        except Exception as exc:  # scorer/lookup failures are data, not control flow
            node.status = "failed"
            node.score = None
            message = str(exc).strip()
            node.error = f"{type(exc).__name__}: {message}" if message else type(exc).__name__
            return node
        node.status = "done"
        node.error = None
        return node

    # -- serialisation / resume ---------------------------------------------------

    def to_dict(self) -> dict:
        """JSON-serialisable snapshot (nodes sorted by id, queue included)."""
        return {
            "version": 1,
            "budget_nodes": self.budget_nodes,
            "next_node_number": self._next_node_number,
            "queue": self.queue.to_dict(),
            "nodes": [n.to_dict() for n in self.nodes],
        }

    @classmethod
    def from_dict(cls, *args, **kwargs) -> "TreeSearch":
        """Rebuild a search from :meth:`to_dict` output without scoring.

        Accepts ``from_dict(state)`` (queue restored from the state; a scorer
        must still be supplied before further expansion scores anything),
        ``from_dict(state, queue, scorer)``, ``from_dict(state, scorer)`` and
        keyword forms ``queue=``/``scorer=``/``budget_nodes=`` (which override
        the state). Restoring never calls the scorer.
        """
        state, queue, scorer, budget = _parse_restore_args(args, kwargs)
        return cls._from_state(state, queue, scorer, budget)

    resume = _ResumeDescriptor(_resume_impl)

    @classmethod
    def _from_state(cls, state, queue, scorer, budget) -> "TreeSearch":
        if not isinstance(state, dict):
            raise TreeSearchError(f"state must be a dict, got {type(state).__name__}")
        version = state.get("version", 1)
        if version != 1:
            raise TreeSearchError(f"unsupported tree-search state version {version!r}")

        if queue is None:
            state_queue = state.get("queue")
            if isinstance(state_queue, HypothesisQueue):
                queue = state_queue
            elif isinstance(state_queue, dict):
                queue = HypothesisQueue.from_dict(state_queue)
            elif state_queue is None:
                queue = HypothesisQueue()
            else:
                raise TreeSearchError(
                    f"state queue must be a dict or HypothesisQueue, got {type(state_queue).__name__}"
                )
        elif not isinstance(queue, HypothesisQueue):
            raise TreeSearchError(
                f"queue must be a HypothesisQueue, got {type(queue).__name__}"
            )

        if scorer is None:
            state_scorer = state.get("scorer")
            if state_scorer is not None and not callable(state_scorer):
                raise TreeSearchError("state scorer is not callable")
            scorer = state_scorer
        elif not callable(scorer):
            raise TreeSearchError(f"scorer must be callable, got {scorer!r}")

        resolved_budget = budget
        if resolved_budget is _UNSET:
            resolved_budget = state.get("budget_nodes")
        resolved_budget = _validate_budget(resolved_budget)

        records = state.get("nodes", [])
        if not isinstance(records, list):
            raise TreeSearchError("state 'nodes' must be a list")

        obj = cls.__new__(cls)
        obj._setup(queue, scorer, resolved_budget)
        max_suffix = 0
        for record in records:
            node = record if isinstance(record, Node) else Node.from_dict(record)
            if node.id in obj._nodes_by_id:
                raise TreeSearchError(f"duplicate node id {node.id!r} in state")
            if node.hypothesis_id in obj._by_hypothesis:
                raise TreeSearchError(
                    f"duplicate node for hypothesis {node.hypothesis_id!r} in state"
                )
            if node.status == "running":
                # Killed mid-score: restore as pending so it is retried.
                node = Node.from_dict(node.to_dict())
                node.status = "pending"
                node.score = None
                node.error = None
            obj._nodes_by_id[node.id] = node
            obj._by_hypothesis[node.hypothesis_id] = node
            match = _NODE_NUMBER_RE.match(node.id)
            if match:
                max_suffix = max(max_suffix, int(match.group(1)))

        stored_next = state.get("next_node_number")
        if stored_next is not None:
            if isinstance(stored_next, bool) or not isinstance(stored_next, int) or stored_next < 1:
                raise TreeSearchError(
                    f"next_node_number must be a positive int, got {stored_next!r}"
                )
            obj._next_node_number = max(stored_next, max_suffix + 1)
        else:
            obj._next_node_number = max_suffix + 1
        return obj
