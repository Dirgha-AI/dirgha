"""Experiment lifecycle state machine for spml-core (fail closed).

States advance only along::

    DRAFT -> POLICY_CHECK -> RUNNING -> VERIFYING -> DONE

``FAILED`` is reachable from ``POLICY_CHECK``, ``RUNNING`` and
``VERIFYING`` only. ``DONE`` and ``FAILED`` are terminal. Every other
transition -- skipping a state, going backwards, a self-transition, or
any move out of a terminal state -- raises :class:`LifecycleError` and
leaves both the current state and the history untouched.

Every successful transition is appended to ``LabRun.history`` as a
:class:`TransitionRecord` (``from_state``, ``to_state``, ``reason``,
``timestamp``). History is append-only through :meth:`LabRun.transition`:
records are frozen and transitions never remove, reorder or rewrite them.

Unknown pipeline kinds, unknown states and unknown transition targets
are denied, never silently coerced or defaulted.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from enum import Enum
from typing import Any

from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    field_validator,
    model_validator,
)

__all__ = [
    "ALLOWED_TRANSITIONS",
    "TERMINAL_STATES",
    "ExperimentState",
    "HistoryEntry",
    "LabRun",
    "LabState",
    "LifecycleError",
    "LifecycleState",
    "Pipeline",
    "PipelineKind",
    "RunState",
    "State",
    "Transition",
    "TransitionRecord",
    "is_allowed",
]


class LifecycleError(ValueError):
    """An illegal or unresolvable lifecycle transition (fail closed)."""


class LabState(str, Enum):
    DRAFT = "draft"
    POLICY_CHECK = "policy_check"
    RUNNING = "running"
    VERIFYING = "verifying"
    DONE = "done"
    FAILED = "failed"

    def __str__(self) -> str:
        return self.value


# Backwards/alternate names for the same state enum.
RunState = LabState
LifecycleState = LabState
ExperimentState = LabState
State = LabState


class PipelineKind(str, Enum):
    EVIDENCE = "evidence"
    MOLECULE = "molecule"
    SYNTHETIC_CLINICAL = "synthetic_clinical"

    # Enum aliases (same values, not iterated as distinct members).
    MOLECULES = "molecule"
    SYNTHETIC_CLINICAL_DATA = "synthetic_clinical"

    def __str__(self) -> str:
        return self.value


Pipeline = PipelineKind

ALLOWED_TRANSITIONS: dict[LabState, frozenset[LabState]] = {
    LabState.DRAFT: frozenset({LabState.POLICY_CHECK}),
    LabState.POLICY_CHECK: frozenset({LabState.RUNNING, LabState.FAILED}),
    LabState.RUNNING: frozenset({LabState.VERIFYING, LabState.FAILED}),
    LabState.VERIFYING: frozenset({LabState.DONE, LabState.FAILED}),
    LabState.DONE: frozenset(),
    LabState.FAILED: frozenset(),
}

TERMINAL_STATES: frozenset[LabState] = frozenset({LabState.DONE, LabState.FAILED})


def _coerce_state(value: Any) -> LabState:
    """Resolve ``value`` to a LabState or raise LifecycleError (fail closed)."""

    if isinstance(value, LabState):
        return value
    if isinstance(value, str):
        cleaned = value.strip().replace("-", "_")
        if cleaned:
            try:
                return LabState[cleaned.upper()]
            except KeyError:
                pass
            try:
                return LabState(cleaned.lower())
            except ValueError:
                pass
    raise LifecycleError(f"unknown lifecycle state: {value!r}")


def _coerce_pipeline_kind(value: Any) -> Any:
    """Best-effort PipelineKind resolution for use inside pydantic validators.

    Returns the enum member on success, otherwise the original value so
    pydantic raises its own ValidationError (unknown kinds deny).
    """

    if isinstance(value, PipelineKind):
        return value
    if isinstance(value, str):
        cleaned = value.strip().replace("-", "_")
        if cleaned:
            try:
                return PipelineKind[cleaned.upper()]
            except KeyError:
                pass
            try:
                return PipelineKind(cleaned.lower())
            except ValueError:
                pass
    return value


def _aware_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def is_allowed(from_state: Any, to_state: Any) -> bool:
    """True only if ``from_state -> to_state`` is a legal transition."""

    try:
        source = _coerce_state(from_state)
        target = _coerce_state(to_state)
    except LifecycleError:
        return False
    return target in ALLOWED_TRANSITIONS[source]


class TransitionRecord(BaseModel):
    """One append-only history entry. Frozen: records cannot be rewritten."""

    model_config = ConfigDict(extra="forbid", frozen=True, populate_by_name=True)

    from_state: LabState
    to_state: LabState
    reason: str = ""
    timestamp: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))

    @field_validator("from_state", "to_state", mode="before")
    @classmethod
    def _normalise_state(cls, value: Any) -> Any:
        if isinstance(value, str):
            try:
                return _coerce_state(value)
            except LifecycleError:
                return value  # let pydantic raise ValidationError
        return value

    @field_validator("timestamp", mode="before")
    @classmethod
    def _normalise_timestamp(cls, value: Any) -> Any:
        if isinstance(value, datetime):
            return _aware_utc(value)
        return value


HistoryEntry = TransitionRecord
Transition = TransitionRecord


class LabRun(BaseModel):
    """One experiment run: pipeline kind, job ids, state and history.

    ``pipeline_kind`` is required (no silent default). ``run_id`` is
    auto-generated when omitted. ``state`` defaults to ``DRAFT`` and
    ``history`` starts empty; use :meth:`transition` to move.
    """

    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        validate_assignment=True,
    )

    run_id: str = Field(
        default_factory=lambda: str(uuid.uuid4()),
        min_length=1,
        validation_alias=AliasChoices("run_id", "id"),
        serialization_alias="run_id",
    )
    pipeline_kind: PipelineKind = Field(
        validation_alias=AliasChoices("pipeline_kind", "kind", "pipeline"),
        serialization_alias="pipeline_kind",
    )
    job_ids: list[str] = Field(default_factory=list)
    state: LabState = Field(
        default=LabState.DRAFT,
        validation_alias=AliasChoices("state", "status"),
        serialization_alias="state",
    )
    history: list[TransitionRecord] = Field(default_factory=list)
    name: str | None = Field(
        default=None,
        validation_alias=AliasChoices("name", "title"),
        serialization_alias="name",
    )

    @field_validator("run_id", mode="after")
    @classmethod
    def _run_id_non_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("run_id must not be blank")
        return value

    @field_validator("pipeline_kind", mode="before")
    @classmethod
    def _normalise_pipeline_kind(cls, value: Any) -> Any:
        return _coerce_pipeline_kind(value)

    @field_validator("state", mode="before")
    @classmethod
    def _normalise_state(cls, value: Any) -> Any:
        if isinstance(value, str):
            try:
                return _coerce_state(value)
            except LifecycleError:
                return value  # let pydantic raise ValidationError
        return value

    @field_validator("job_ids", mode="after")
    @classmethod
    def _job_ids_valid(cls, value: list[str]) -> list[str]:
        for job_id in value:
            if not isinstance(job_id, str) or not job_id.strip():
                raise ValueError("job_ids must be non-blank strings")
        if len(set(value)) != len(value):
            raise ValueError("job_ids must not contain duplicates")
        return value

    @model_validator(mode="after")
    def _history_consistent(self) -> LabRun:
        """If a history is supplied, it must be a legal chain ending here."""

        if not self.history:
            return self
        expected_from = LabState.DRAFT
        for record in self.history:
            if record.from_state is not expected_from:
                raise ValueError(
                    f"history chain breaks at {record.from_state.value!r}: "
                    f"expected {expected_from.value!r}"
                )
            if record.to_state not in ALLOWED_TRANSITIONS[record.from_state]:
                raise ValueError(
                    f"history contains illegal transition "
                    f"{record.from_state.value!r} -> {record.to_state.value!r}"
                )
            expected_from = record.to_state
        if expected_from is not self.state:
            raise ValueError(
                f"history ends at {expected_from.value!r} but state is "
                f"{self.state.value!r}"
            )
        return self

    # -- read-only convenience aliases -------------------------------------

    @property
    def id(self) -> str:
        return self.run_id

    @property
    def status(self) -> LabState:
        return self.state

    @property
    def kind(self) -> PipelineKind:
        return self.pipeline_kind

    @property
    def pipeline(self) -> PipelineKind:
        return self.pipeline_kind

    @property
    def is_terminal(self) -> bool:
        return self.state in TERMINAL_STATES

    @property
    def allowed_next_states(self) -> frozenset[LabState]:
        return ALLOWED_TRANSITIONS[self.state]

    # -- state machine ------------------------------------------------------

    def allowed_transitions(self) -> frozenset[LabState]:
        return ALLOWED_TRANSITIONS[self.state]

    def can_transition(self, to_state: Any) -> bool:
        """True only if the transition is legal from the current state."""

        return is_allowed(self.state, to_state)

    def transition(
        self,
        to_state: Any = None,
        reason: str = "",
        *,
        timestamp: datetime | None = None,
        **kwargs: Any,
    ) -> TransitionRecord:
        """Move to ``to_state``, append a history record, and return it.

        ``to_state`` may be a LabState or a state name/value string
        (case-insensitive). Keyword aliases ``new_state``, ``target``,
        ``target_state``, ``state``, ``status``, ``destination`` and
        ``next_state`` are accepted for ``to_state``; ``why`` aliases
        ``reason``. Conflicting or unknown arguments fail closed.

        Raises LifecycleError on any illegal/unknown transition, leaving
        state and history unchanged.
        """

        # Resolve target (canonical arg + aliases), fail closed on conflict.
        if "why" in kwargs:
            why = kwargs.pop("why")
            if why:
                if reason:
                    raise LifecycleError("conflicting transition reasons: 'reason' and 'why'")
                reason = why
        targets: list[Any] = []
        if to_state is not None:
            targets.append(to_state)
        for alias in (
            "new_state",
            "target",
            "target_state",
            "state",
            "status",
            "destination",
            "next_state",
            "next",
        ):
            if alias in kwargs:
                value = kwargs.pop(alias)
                if value is not None:
                    targets.append(value)
        if kwargs:
            unknown = ", ".join(sorted(kwargs))
            raise LifecycleError(f"unknown transition argument(s): {unknown}")
        if not targets:
            raise LifecycleError("transition target is required")
        coerced = [_coerce_state(t) for t in targets]
        if len(set(coerced)) != 1:
            raise LifecycleError(
                "conflicting transition targets: "
                + ", ".join(sorted(t.value for t in set(coerced)))
            )
        target = coerced[0]

        if reason is None:
            reason = ""
        if not isinstance(reason, str):
            raise LifecycleError(f"transition reason must be a string, got {reason!r}")

        if timestamp is None:
            ts = datetime.now(timezone.utc)
        elif isinstance(timestamp, datetime):
            ts = _aware_utc(timestamp)
        else:
            raise LifecycleError(f"transition timestamp must be a datetime, got {timestamp!r}")

        current = self.state
        if target not in ALLOWED_TRANSITIONS[current]:
            allowed = ", ".join(sorted(s.value for s in ALLOWED_TRANSITIONS[current])) or "none (terminal)"
            raise LifecycleError(
                f"illegal transition {current.value!r} -> {target.value!r}; "
                f"allowed from {current.value!r}: {allowed}"
            )

        record = TransitionRecord(
            from_state=current,
            to_state=target,
            reason=reason,
            timestamp=ts,
        )
        # Append first: validate_assignment re-runs the history-consistency
        # model validator, which requires history to end at the new state.
        self.history.append(record)
        self.state = target
        return record
