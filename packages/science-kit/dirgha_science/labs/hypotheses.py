"""Hypothesis queue built from evidence gaps (stdlib only).

A hypothesis is a candidate claim arising from a run's evidence gap. It is
identified deterministically by the canonical text plus its source run, so
the same claim surfacing twice (e.g. from two queues merged later) dedupes
to one id instead of two near-identical entries.

Canonical id
------------
``sha256(canonical_text + "\\x00" + source_run_id)[:12]`` (utf-8), where
``canonical_text`` is the text lowercased with all whitespace runs collapsed
to single spaces and ends trimmed, and ``source_run_id`` is stripped. The
NUL separator prevents boundary collisions (``("ab", "c")`` vs ``("a", "bc")``).

Novelty
-------
:func:`novelty_vs_corpus` is ``1 - jaccard(tokens(text), tokens(corpus))``.
Tokens are lowercase ``[a-z0-9]+`` runs; corpus terms are tokenised the same
way and unioned, so a corpus of single-word terms and a corpus of phrases
both work. Identical token sets score ``0.0``, disjoint sets ``1.0``. When
the union is empty (both sides tokenless) novelty is defined as ``1.0``:
there is nothing to overlap. Score is therefore always in ``[0.0, 1.0]``.

Lifecycle (fail closed)
-----------------------
``open -> testing -> confirmed | refuted`` only. ``confirmed`` and
``refuted`` are terminal. Any other transition -- skipping ``testing``,
going backwards, a self-transition, leaving a terminal state, or an unknown
target -- raises :class:`InvalidTransitionError` and leaves the hypothesis
untouched. An unknown hypothesis id raises :class:`KeyError` (mirroring
:mod:`dirgha_science.problems`).

The queue's corpus is fixed at construction (or per-:meth:`add` call): adding
a hypothesis never mutates it, so novelty scores do not depend on insertion
order.
"""
from __future__ import annotations

import hashlib
import math
import re
from dataclasses import dataclass, field
from typing import Iterable, Iterator

__all__ = [
    "ALLOWED_TRANSITIONS",
    "STATUSES",
    "TERMINAL_STATUSES",
    "Hypothesis",
    "HypothesisError",
    "HypothesisQueue",
    "InvalidTransitionError",
    "compute_hypothesis_id",
    "novelty_vs_corpus",
    "tokenize",
]

STATUSES = ("open", "testing", "confirmed", "refuted")
TERMINAL_STATUSES = frozenset({"confirmed", "refuted"})
ALLOWED_TRANSITIONS: dict[str, frozenset[str]] = {
    "open": frozenset({"testing"}),
    "testing": frozenset({"confirmed", "refuted"}),
    "confirmed": frozenset(),
    "refuted": frozenset(),
}

_TOKEN_RE = re.compile(r"[a-z0-9]+")


class HypothesisError(ValueError):
    """A hypothesis or queue payload is invalid (fail closed)."""


class InvalidTransitionError(HypothesisError):
    """An illegal status transition was attempted (fail closed)."""


def tokenize(text: str) -> set[str]:
    """Lowercase alphanumeric tokens of ``text`` (empty for tokenless text)."""
    if not isinstance(text, str):
        raise HypothesisError(f"text must be a string, got {type(text).__name__}")
    return set(_TOKEN_RE.findall(text.lower()))


def _corpus_tokens(corpus_terms: Iterable[str]) -> set[str]:
    tokens: set[str] = set()
    for term in corpus_terms:
        if not isinstance(term, str):
            raise HypothesisError(
                f"corpus terms must be strings, got {type(term).__name__}"
            )
        tokens |= tokenize(term)
    return tokens


def novelty_vs_corpus(text: str, corpus_terms: set[str]) -> float:
    """Novelty of ``text`` against ``corpus_terms``: ``1 - jaccard``.

    ``jaccard = |tokens(text) & tokens(corpus)| / |tokens(text) | tokens(corpus)|``.
    Corpus terms are tokenised with the same rule as ``text`` and unioned.
    If the union is empty the score is ``1.0`` (nothing to overlap).
    """
    if corpus_terms is None:
        raise HypothesisError("corpus_terms is required (pass an empty set for none)")
    tokens = tokenize(text)
    corpus = _corpus_tokens(corpus_terms)
    union = tokens | corpus
    if not union:
        return 1.0
    return 1.0 - len(tokens & corpus) / len(union)


def compute_hypothesis_id(text: str, source_run_id: str) -> str:
    """First 12 hex chars of sha256 of canonical text + NUL + source run."""
    if not isinstance(text, str) or not isinstance(source_run_id, str):
        raise HypothesisError("text and source_run_id must be strings")
    canonical_text = " ".join(text.lower().split())
    canonical = f"{canonical_text}\x00{source_run_id.strip()}"
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:12]


def _validate_support_refs(support_refs) -> list[str]:
    if support_refs is None:
        return []
    if isinstance(support_refs, (str, bytes)):
        raise HypothesisError("support_refs must be a sequence of strings, not one string")
    try:
        refs = list(support_refs)
    except TypeError as exc:
        raise HypothesisError("support_refs must be an iterable of strings") from exc
    for ref in refs:
        if not isinstance(ref, str) or not ref.strip():
            raise HypothesisError(f"support_refs must be non-blank strings, got {ref!r}")
    return refs


@dataclass
class Hypothesis:
    """One candidate claim from an evidence gap.

    ``id`` is derived from canonical text + source when omitted/blank; an
    explicitly supplied id (e.g. restored by :meth:`from_dict`) is preserved.
    ``status`` is one of ``open|testing|confirmed|refuted`` (normalised to
    lowercase) and ``novelty_score`` must be finite and within ``[0, 1]``.
    """

    id: str = ""
    text: str = ""
    source_run_id: str = ""
    novelty_score: float = 0.0
    support_refs: list[str] = field(default_factory=list)
    status: str = "open"

    def __post_init__(self) -> None:
        if not isinstance(self.text, str) or not self.text.strip():
            raise HypothesisError("hypothesis text must be a non-blank string")
        if not isinstance(self.source_run_id, str) or not self.source_run_id.strip():
            raise HypothesisError("source_run_id must be a non-blank string")
        if not isinstance(self.id, str):
            raise HypothesisError(f"id must be a string, got {type(self.id).__name__}")
        if not self.id.strip():
            self.id = compute_hypothesis_id(self.text, self.source_run_id)

        if isinstance(self.novelty_score, bool) or not isinstance(
            self.novelty_score, (int, float)
        ):
            raise HypothesisError(
                f"novelty_score must be a number, got {self.novelty_score!r}"
            )
        self.novelty_score = float(self.novelty_score)
        if not math.isfinite(self.novelty_score) or not 0.0 <= self.novelty_score <= 1.0:
            raise HypothesisError(
                f"novelty_score must be finite and in [0, 1], got {self.novelty_score!r}"
            )

        self.support_refs = _validate_support_refs(self.support_refs)

        if not isinstance(self.status, str):
            raise HypothesisError(f"status must be a string, got {self.status!r}")
        normalised = self.status.strip().lower()
        if normalised not in STATUSES:
            raise HypothesisError(
                f"unknown hypothesis status {self.status!r}; expected one of {STATUSES}"
            )
        self.status = normalised

    @classmethod
    def make_id(cls, text: str, source_run_id: str) -> str:
        """Deterministic id for ``text`` + ``source_run_id`` (see module doc)."""
        return compute_hypothesis_id(text, source_run_id)

    @classmethod
    def from_dict(cls, d: dict) -> "Hypothesis":
        if not isinstance(d, dict):
            raise HypothesisError(f"hypothesis must be a dict, got {type(d).__name__}")
        payload = {k: d[k] for k in cls.__dataclass_fields__ if k in d}
        try:
            return cls(**payload)
        except HypothesisError:
            raise
        except TypeError as exc:  # e.g. missing required text/source
            raise HypothesisError(f"invalid hypothesis record: {exc}") from exc

    def to_dict(self) -> dict:
        data = {k: getattr(self, k) for k in self.__dataclass_fields__}
        data["support_refs"] = list(self.support_refs)
        return data


class HypothesisQueue:
    """Deterministic, deduping queue of hypotheses.

    ``corpus_terms`` (fixed for the queue's lifetime) is the evidence/problem
    vocabulary novelty is scored against when :meth:`add` is not given an
    explicit score or corpus.
    """

    def __init__(
        self,
        corpus_terms: Iterable[str] | None = None,
        hypotheses: Iterable[Hypothesis | dict] | None = None,
    ) -> None:
        self.corpus_terms: set[str] = set(corpus_terms) if corpus_terms else set()
        for term in self.corpus_terms:
            if not isinstance(term, str):
                raise HypothesisError(
                    f"corpus terms must be strings, got {type(term).__name__}"
                )
        self._by_id: dict[str, Hypothesis] = {}
        for item in hypotheses or ():
            hyp = item if isinstance(item, Hypothesis) else Hypothesis.from_dict(item)
            if hyp.id in self._by_id:
                raise HypothesisError(f"duplicate hypothesis id {hyp.id!r}")
            self._by_id[hyp.id] = hyp

    # -- container conveniences ------------------------------------------------

    def __len__(self) -> int:
        return len(self._by_id)

    def __contains__(self, hypothesis_id: object) -> bool:
        hid = hypothesis_id.id if isinstance(hypothesis_id, Hypothesis) else hypothesis_id
        return hid in self._by_id

    def __iter__(self) -> Iterator[Hypothesis]:
        """Hypotheses in insertion order (see :meth:`rank` for ranked order)."""
        return iter(self._by_id.values())

    @property
    def hypotheses(self) -> list[Hypothesis]:
        """All queued hypotheses, in insertion order."""
        return list(self._by_id.values())

    def get(self, hypothesis_id: str | Hypothesis) -> Hypothesis:
        hid = hypothesis_id.id if isinstance(hypothesis_id, Hypothesis) else hypothesis_id
        try:
            return self._by_id[hid]  # type: ignore[index]
        except (KeyError, TypeError):
            raise KeyError(f"unknown hypothesis {hid!r}") from None

    # -- adding / ranking -------------------------------------------------------

    def add(
        self,
        text: str,
        source_run_id: str,
        support_refs: Iterable[str] | None = None,
        *,
        corpus_terms: Iterable[str] | None = None,
        novelty_score: float | None = None,
    ) -> Hypothesis:
        """Add a hypothesis, deduping by canonical id.

        If the id already exists the existing hypothesis is returned
        unchanged (status, novelty and support refs are not merged or
        overwritten). Novelty is ``novelty_score`` if given, else scored
        against ``corpus_terms`` if given, else against the queue corpus
        (empty corpus scores tokenful text ``1.0``).
        """
        refs = _validate_support_refs(support_refs)
        existing_id = compute_hypothesis_id(text, source_run_id)
        existing = self._by_id.get(existing_id)
        if existing is not None:
            return existing
        if novelty_score is None:
            corpus = corpus_terms if corpus_terms is not None else self.corpus_terms
            novelty_score = novelty_vs_corpus(text, set(corpus))
        hyp = Hypothesis(
            id=existing_id,
            text=text,
            source_run_id=source_run_id,
            novelty_score=novelty_score,
            support_refs=refs,
            status="open",
        )
        self._by_id[hyp.id] = hyp
        return hyp

    def rank(self) -> list[Hypothesis]:
        """Deterministic ranking: novelty desc, support count desc, id asc."""
        return sorted(
            self._by_id.values(),
            key=lambda h: (-h.novelty_score, -len(h.support_refs), h.id),
        )

    # -- lifecycle --------------------------------------------------------------

    def transition(
        self,
        hypothesis_id: str | Hypothesis | None = None,
        to_status: str | None = None,
        **kwargs,
    ) -> Hypothesis:
        """Move a hypothesis along ``open->testing->confirmed|refuted``.

        ``hypothesis_id`` may be an id string or a :class:`Hypothesis`;
        ``id=``/``hypothesis_id=`` and ``status=``/``new_status=`` keyword
        aliases are accepted. Fail-closed: unknown id -> ``KeyError``,
        unknown/illegal target -> :class:`InvalidTransitionError`, and a
        failed call never mutates the hypothesis.
        """
        # Resolve aliases, fail closed on conflicting/unknown arguments.
        if "id" in kwargs:
            alias = kwargs.pop("id")
            if hypothesis_id is not None and alias != hypothesis_id:
                raise InvalidTransitionError("conflicting hypothesis ids")
            hypothesis_id = alias
        for alias_name in ("status", "new_status", "target", "target_status"):
            if alias_name in kwargs:
                alias_val = kwargs.pop(alias_name)
                if to_status is not None and alias_val != to_status:
                    raise InvalidTransitionError("conflicting transition targets")
                to_status = alias_val
        if kwargs:
            unknown = ", ".join(sorted(kwargs))
            raise InvalidTransitionError(f"unknown transition argument(s): {unknown}")
        if hypothesis_id is None:
            raise InvalidTransitionError("hypothesis id is required")
        if to_status is None:
            raise InvalidTransitionError("to_status is required")

        hyp = self.get(hypothesis_id)  # KeyError on unknown id, before any check

        if not isinstance(to_status, str) or not to_status.strip():
            raise InvalidTransitionError(f"unknown target status {to_status!r}")
        target = to_status.strip().lower()
        if target not in STATUSES:
            raise InvalidTransitionError(
                f"unknown target status {to_status!r}; expected one of {STATUSES}"
            )
        allowed = ALLOWED_TRANSITIONS[hyp.status]
        if target not in allowed:
            allowed_text = ", ".join(sorted(allowed)) or "none (terminal)"
            raise InvalidTransitionError(
                f"illegal transition {hyp.status!r} -> {target!r}; "
                f"allowed from {hyp.status!r}: {allowed_text}"
            )
        hyp.status = target
        return hyp

    # -- serialisation ------------------------------------------------------------

    def to_dict(self) -> dict:
        """JSON-serialisable snapshot: version, sorted corpus, hypotheses."""
        return {
            "version": 1,
            "corpus_terms": sorted(self.corpus_terms),
            "hypotheses": [h.to_dict() for h in self._by_id.values()],
        }

    @classmethod
    def from_dict(cls, d: dict) -> "HypothesisQueue":
        """Rebuild a queue from :meth:`to_dict`; duplicate ids fail closed."""
        if not isinstance(d, dict):
            raise HypothesisError(f"queue must be a dict, got {type(d).__name__}")
        corpus = d.get("corpus_terms") or []
        records = d.get("hypotheses") or []
        if not isinstance(records, list):
            raise HypothesisError("queue 'hypotheses' must be a list")
        return cls(corpus_terms=corpus, hypotheses=[Hypothesis.from_dict(r) for r in records])
