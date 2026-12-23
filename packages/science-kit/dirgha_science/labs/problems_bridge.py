"""Bridge between labs hypotheses and the Science problem registry.

The core registry (:mod:`dirgha_science.problems`) is file-based: a JSON
file (``problems.json`` by default) holding ``ProblemRecord`` entries.
It exposes no add/dedupe function, so this module mints
:class:`ProblemRecord` objects in its exact shape and offers bulk
registration against list, callable, and file adapters (the file adapter
uses the registry's own ``load_registry``/``save_registry``).

Problems API used (``dirgha_science/problems.py``, quoted in full)::

    @dataclass
    class ProblemRecord:
        id: str; title: str; domain: str; task_dir: str; metric: str
        direction: str; status: str = "open"; source: str = "local"
        reward: str | None = None; evidence_ref: str | None = None
        signature: str | None = None; scheme: str | None = None
        @classmethod
        def from_dict(cls, d: dict) -> "ProblemRecord": ...
        def to_dict(self) -> dict: ...
    REGISTRY_PATH = Path(__file__).resolve().parents[1] / "problems.json"
    STATUSES = ("seeded", "open", "solved", "archived")
    def load_registry(path: Path = REGISTRY_PATH) -> list[ProblemRecord]: ...
    def save_registry(records: list[ProblemRecord],
                      path: Path = REGISTRY_PATH) -> None: ...

Field mapping (hypothesis -> problem)
------------------------------------
===================  ========================================================
Hypothesis field     ProblemRecord field / encoding
===================  ========================================================
``id``               ``id = "hyp-" + id`` (prefix marks labs provenance)
``text``             ``title`` (verbatim)
``source_run_id``    ``task_dir = "labs/runs/" + source_run_id`` (prefix
                     strip inverts this unambiguously for any id value)
``novelty_score``    ``reward = "novelty_score=" + repr(float(score))``
                     (carrier encoding; ``repr``/``float`` round-trips
                     exactly; this is *not* a reward offer)
``support_refs``     ``evidence_ref = json.dumps(support_refs)``
                     (``"[]"`` when empty; JSON list framing keeps refs
                     containing commas/quotes/brackets intact)
``status``           ``status`` via the bijection below
===================  ========================================================

ProblemRecord-only fields are set to documented constants / ``None``
(they have no Hypothesis counterpart):

``domain="labs-hypothesis"``, ``metric="novelty_score"``,
``direction="maximize"`` (``HypothesisQueue.rank`` sorts novelty
descending), ``source="local"``, ``signature=None``, ``scheme=None``.
The bridge never signs: callers wanting a signed record sign afterwards
with ``problems.sign_record``. The synthetic ``task_dir`` is a provenance
pointer, *not* a runnable problem pack.

Status mapping is a bijection between the two 4-state vocabularies, so
status survives the round trip exactly::

    hypothesis "open"      <-> problem "seeded"   (not yet testing)
    hypothesis "testing"   <-> problem "open"     (being worked)
    hypothesis "confirmed" <-> problem "solved"
    hypothesis "refuted"   <-> problem "archived"

Inverse lossiness
-----------------
``problem_to_hypothesis`` is lossless for records minted by
:func:`hypothesis_to_problem`: every Hypothesis field is recovered
exactly (including an explicitly supplied hypothesis id, via the
``hyp-`` prefix). For foreign (hand-written) ``ProblemRecord``s it is
best-effort and the following are lossy, by necessity:

* ``domain``, ``metric``, ``direction``, ``source``, ``signature`` and
  ``scheme`` are dropped (no Hypothesis counterpart).
* ``reward`` becomes ``novelty_score`` only when it has the exact
  ``"novelty_score=<float>"`` carrier form; any other reward text is
  dropped and ``novelty_score`` defaults to ``0.0``. A malformed carrier
  value (prefix present, unparsable float) fails closed.
* ``evidence_ref`` becomes ``support_refs`` when it parses as a JSON
  list of strings; otherwise a non-blank value wraps as a single-element
  list and ``None``/``""`` becomes ``[]``.
* ``task_dir`` loses its ``"labs/runs/"`` prefix when present, otherwise
  the whole string becomes ``source_run_id``; ``id`` loses its ``"hyp-"``
  prefix when present, otherwise it is kept verbatim.

Registration
------------
:func:`register_hypotheses` converts the whole batch before registering
anything (a conversion failure registers nothing), dedupes by problem
id (first occurrence wins, mirroring ``HypothesisQueue.add``), and skips
ids already known. ``registry_add_fn`` may be:

* a ``list`` of ``ProblemRecord``/dict -- appended to in place
  (in-memory adapter; existing ids are read from the list);
* a callable ``fn(record) -> bool | None`` -- called once per new
  record; returning ``False`` means "already registered" and the record
  counts as skipped. A callable with an ``existing_ids`` attribute
  (iterable of problem ids) has those seeded as already present;
* omitted when ``path=`` is given -- the file registry at ``path`` is
  loaded with ``load_registry``, deduped, appended to and written back
  with ``save_registry`` (see :func:`register_hypotheses_to_file`).

It returns ``{"added": [ProblemRecord, ...], "skipped_ids": [str, ...]}``
in input order; ``len(added) + len(skipped_ids)`` equals the number of
input hypotheses.
"""
from __future__ import annotations

import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Iterable

from ..problems import REGISTRY_PATH, ProblemRecord, load_registry, save_registry
from .hypotheses import Hypothesis, HypothesisQueue

__all__ = [
    "DIRECTION",
    "DOMAIN",
    "METRIC",
    "PROBLEM_ID_PREFIX",
    "REWARD_PREFIX",
    "RUN_TASK_DIR_PREFIX",
    "HYPOTHESIS_STATUS_TO_PROBLEM",
    "PROBLEM_STATUS_TO_HYPOTHESIS",
    "BridgeError",
    "hypotheses_to_problems",
    "hypothesis_to_problem",
    "problem_to_hypothesis",
    "register_hypotheses",
    "register_hypotheses_to_file",
]

PROBLEM_ID_PREFIX = "hyp-"
RUN_TASK_DIR_PREFIX = "labs/runs/"
REWARD_PREFIX = "novelty_score="
DOMAIN = "labs-hypothesis"
METRIC = "novelty_score"
DIRECTION = "maximize"

HYPOTHESIS_STATUS_TO_PROBLEM: dict[str, str] = {
    "open": "seeded",
    "testing": "open",
    "confirmed": "solved",
    "refuted": "archived",
}
PROBLEM_STATUS_TO_HYPOTHESIS: dict[str, str] = {
    v: k for k, v in HYPOTHESIS_STATUS_TO_PROBLEM.items()
}


class BridgeError(ValueError):
    """A hypothesis/problem payload cannot be bridged (fail closed)."""


def _as_hypothesis(h: Hypothesis | Mapping[str, Any]) -> Hypothesis:
    if isinstance(h, Hypothesis):
        return h
    if isinstance(h, Mapping):
        return Hypothesis.from_dict(dict(h))
    raise BridgeError(f"expected Hypothesis or dict, got {type(h).__name__}")


def hypothesis_to_problem(h: Hypothesis | Mapping[str, Any]) -> ProblemRecord:
    """Mint a :class:`ProblemRecord` from one hypothesis (see module table).

    Accepts a :class:`Hypothesis` or a hypothesis dict. Never mutates
    the input; the record is unsigned (``signature``/``scheme=None``).
    """
    hyp = _as_hypothesis(h)
    return ProblemRecord(
        id=f"{PROBLEM_ID_PREFIX}{hyp.id}",
        title=hyp.text,
        domain=DOMAIN,
        task_dir=f"{RUN_TASK_DIR_PREFIX}{hyp.source_run_id}",
        metric=METRIC,
        direction=DIRECTION,
        status=HYPOTHESIS_STATUS_TO_PROBLEM[hyp.status],
        source="local",
        reward=f"{REWARD_PREFIX}{hyp.novelty_score!r}",
        evidence_ref=json.dumps(list(hyp.support_refs)),
        signature=None,
        scheme=None,
    )


def _as_record(record: ProblemRecord | Mapping[str, Any]) -> ProblemRecord:
    if isinstance(record, ProblemRecord):
        return record
    if isinstance(record, Mapping):
        try:
            return ProblemRecord.from_dict(dict(record))
        except TypeError as exc:
            raise BridgeError(f"invalid problem record: {exc}") from exc
    raise BridgeError(f"expected ProblemRecord or dict, got {type(record).__name__}")


def _novelty_from_reward(reward: str | None) -> float:
    if reward is None or not reward.startswith(REWARD_PREFIX):
        return 0.0  # foreign reward text: dropped (documented lossy)
    raw = reward[len(REWARD_PREFIX):]
    try:
        return float(raw)
    except ValueError as exc:
        raise BridgeError(f"malformed novelty carrier in reward {reward!r}") from exc


def _support_refs_from_evidence(evidence_ref: str | None) -> list[str]:
    if evidence_ref is None or evidence_ref == "":
        return []
    if evidence_ref.lstrip().startswith("["):
        try:
            parsed = json.loads(evidence_ref)
        except ValueError:
            parsed = None
        if isinstance(parsed, list) and all(isinstance(x, str) for x in parsed):
            return list(parsed)
    return [evidence_ref]  # foreign single ref (documented lossy fallback)


def problem_to_hypothesis(record: ProblemRecord | Mapping[str, Any]) -> Hypothesis:
    """Invert :func:`hypothesis_to_problem` (lossless for bridge records).

    For foreign records see the module docstring's lossy-field list.
    Unknown problem statuses fail closed with :class:`BridgeError`;
    Hypothesis validation (blank title/source, out-of-range novelty)
    propagates as ``HypothesisError``.
    """
    rec = _as_record(record)
    try:
        status = PROBLEM_STATUS_TO_HYPOTHESIS[rec.status]
    except KeyError:
        raise BridgeError(
            f"unknown problem status {rec.status!r}; "
            f"expected one of {tuple(PROBLEM_STATUS_TO_HYPOTHESIS)}"
        ) from None
    hyp_id = rec.id[len(PROBLEM_ID_PREFIX):] if rec.id.startswith(PROBLEM_ID_PREFIX) else rec.id
    source_run_id = (
        rec.task_dir[len(RUN_TASK_DIR_PREFIX):]
        if rec.task_dir.startswith(RUN_TASK_DIR_PREFIX)
        else rec.task_dir
    )
    return Hypothesis(
        id=hyp_id,
        text=rec.title,
        source_run_id=source_run_id,
        novelty_score=_novelty_from_reward(rec.reward),
        support_refs=_support_refs_from_evidence(rec.evidence_ref),
        status=status,
    )


def _iter_hypotheses(queue: Any) -> list[Hypothesis]:
    if isinstance(queue, HypothesisQueue):
        return list(queue.hypotheses)  # insertion order, not ranked
    if isinstance(queue, Hypothesis):
        return [queue]
    if isinstance(queue, (str, bytes)) or not isinstance(queue, Iterable):
        raise BridgeError(
            "queue must be a HypothesisQueue, a Hypothesis, or an iterable "
            f"of hypotheses, got {type(queue).__name__}"
        )
    return [_as_hypothesis(item) for item in queue]


def hypotheses_to_problems(queue: Any) -> list[ProblemRecord]:
    """Bulk-convert a queue/iterable to problem records, deduped by id.

    First occurrence wins (input order preserved); records already
    present in some registry are *not* filtered here -- that is
    :func:`register_hypotheses`' job.
    """
    seen: set[str] = set()
    records: list[ProblemRecord] = []
    for hyp in _iter_hypotheses(queue):
        record = hypothesis_to_problem(hyp)
        if record.id not in seen:
            seen.add(record.id)
            records.append(record)
    return records


def _existing_id(item: Any) -> str:
    if isinstance(item, ProblemRecord):
        return item.id
    if isinstance(item, Mapping):
        pid = item.get("id")
        if isinstance(pid, str) and pid:
            return pid
    raise BridgeError(f"existing registry entry has no usable id: {item!r}")


def register_hypotheses(
    queue: Any,
    registry_add_fn: Any = None,
    *,
    existing_ids: Iterable[str] | None = None,
    path: str | Path | None = None,
) -> dict[str, Any]:
    """Register every hypothesis in ``queue`` as a problem record.

    ``queue`` is a :class:`HypothesisQueue` (insertion order; pass
    ``queue.rank()`` yourself for ranked order), a single
    :class:`Hypothesis`, or an iterable of hypotheses/dicts.
    ``registry_add_fn`` is a list (in-memory adapter), a callable
    ``fn(record) -> bool | None`` (``False`` = already present), or
    omitted with ``path=`` for the file registry. ``existing_ids``
    seeds the dedupe set for callable adapters.

    The whole batch is converted before anything is registered, and
    registry contents are pre-validated before a list is mutated, so a
    conversion/validation failure registers nothing. Exceptions raised
    by a callable ``registry_add_fn`` propagate (its earlier successful
    calls are not rolled back).

    Returns ``{"added": [...], "skipped_ids": [...]}``.
    """
    if registry_add_fn is not None and path is not None:
        raise BridgeError("pass registry_add_fn or path, not both")
    if registry_add_fn is None and path is None:
        raise BridgeError("registry_add_fn (list or callable) or path is required")

    records = [hypothesis_to_problem(h) for h in _iter_hypotheses(queue)]

    seen: set[str] = set(existing_ids) if existing_ids else set()
    added: list[ProblemRecord] = []
    skipped_ids: list[str] = []

    if path is not None:
        dest = Path(path)
        existing = load_registry(dest) if dest.exists() else []
        seen.update(r.id for r in existing)
        for record in records:
            if record.id in seen:
                skipped_ids.append(record.id)
            else:
                seen.add(record.id)
                existing.append(record)
                added.append(record)
        if added or dest.exists():
            save_registry(existing, dest)
        return {"added": added, "skipped_ids": skipped_ids}

    if isinstance(registry_add_fn, list):
        seen.update(_existing_id(item) for item in registry_add_fn)  # pre-validate
        for record in records:
            if record.id in seen:
                skipped_ids.append(record.id)
            else:
                seen.add(record.id)
                registry_add_fn.append(record)
                added.append(record)
        return {"added": added, "skipped_ids": skipped_ids}

    if callable(registry_add_fn):
        seeded = getattr(registry_add_fn, "existing_ids", None)
        if seeded:
            seen.update(seeded)
        for record in records:
            if record.id in seen:
                skipped_ids.append(record.id)
                continue
            seen.add(record.id)
            if registry_add_fn(record) is False:
                skipped_ids.append(record.id)
            else:
                added.append(record)
        return {"added": added, "skipped_ids": skipped_ids}

    raise BridgeError(
        "registry_add_fn must be a list or a callable, got "
        f"{type(registry_add_fn).__name__}"
    )


def register_hypotheses_to_file(
    queue: Any,
    path: str | Path = REGISTRY_PATH,
) -> dict[str, Any]:
    """Register hypotheses into the file registry at ``path``.

    Thin wrapper over ``register_hypotheses(queue, path=path)`` using
    the real :func:`load_registry`/:func:`save_registry` API. A missing
    file starts an empty registry; the file is (re)written via
    ``save_registry`` when records were added or it already existed.
    """
    return register_hypotheses(queue, path=Path(path))
