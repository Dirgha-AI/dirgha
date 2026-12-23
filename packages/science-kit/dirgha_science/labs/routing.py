"""Cost-aware provider routing under placement policy.

``policy.decide`` is the only authority on whether a provider may run a
given data class. This module never overrides it: candidates are filtered
to ``decide(...).allowed`` first, and only then ordered by estimated cost
(unknown cost sorts as infinity), then latency tier, then provider name.
That ordering is total, so the winner is deterministic regardless of the
order candidates were supplied in. Unknown providers and unknown data
classes deny via ``decide`` and are reported in ``excluded`` /
``denials`` rather than silently dropped.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from .policy import PROVIDERS, decide

__all__ = [
    "DEFAULT_COSTS",
    "ProviderCost",
    "RoutingDecision",
    "RoutingResult",
    "choose_provider",
]


@dataclass(frozen=True)
class ProviderCost:
    """Estimated cost / latency tier for one provider.

    ``est_cost_usd=None`` means unknown; unknown sorts after every known
    cost. ``latency_tier`` is an ordinal preference (lower is preferred
    when costs tie), not a measured latency.
    """

    name: str
    est_cost_usd: float | None = None
    latency_tier: int = 0

    def __post_init__(self) -> None:
        object.__setattr__(self, "name", str(self.name))
        if self.est_cost_usd is not None:
            object.__setattr__(self, "est_cost_usd", float(self.est_cost_usd))
        if self.latency_tier is None:
            object.__setattr__(self, "latency_tier", 0)
        else:
            object.__setattr__(self, "latency_tier", int(self.latency_tier))

    def __getitem__(self, key: str) -> Any:
        if key in ("name", "est_cost_usd", "latency_tier"):
            return getattr(self, key)
        raise KeyError(key)

    def get(self, key: str, default: Any = None) -> Any:
        try:
            return self[key]
        except KeyError:
            return default

    def keys(self) -> tuple[str, ...]:
        return ("name", "est_cost_usd", "latency_tier")

    def __contains__(self, key: object) -> bool:
        return key in self.keys()

    def __iter__(self):  # type: ignore[no-untyped-def]
        return iter(self.keys())


# Registered providers only (mirrors policy.PROVIDERS). Local / free-tier /
# self-hosted / fake providers cost nothing in this build; cloud cost is
# unknown (None -> infinity in ordering). Latency tiers encode preference
# among equal costs: local-process is the default provider and wins the
# default tie-break, then local-container / fake, self-hosted-k8s,
# opencode (model call), and finally the unknown-cost cloud providers.
DEFAULT_COSTS: dict[str, ProviderCost] = {
    "local-process": ProviderCost("local-process", 0.0, 0),
    "local-container": ProviderCost("local-container", 0.0, 1),
    "fake": ProviderCost("fake", 0.0, 1),
    "self-hosted-k8s": ProviderCost("self-hosted-k8s", 0.0, 2),
    "opencode": ProviderCost("opencode", 0.0, 3),
    "runpod": ProviderCost("runpod", None, 4),
    "daytona": ProviderCost("daytona", None, 4),
}


@dataclass(frozen=True, eq=False)
class RoutingDecision:
    """Result of :func:`choose_provider` (Decision-ish).

    Core fields are ``provider`` / ``allowed`` / ``reason``. ``reason``
    starts with ``allowed`` on success (appending any excluded candidates
    and their denial codes so exclusions stay tracked in the headline
    field) and is exactly ``no_allowed_provider:<joined denial codes>``
    on failure. The same values are also reachable mapping-style
    (``result["provider"]``) for callers that treat the result as a dict.
    """

    provider: str | None
    allowed: bool
    reason: str
    data_class: str = ""
    excluded: tuple[tuple[str, str], ...] = ()
    cost: ProviderCost | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "allowed", bool(self.allowed))
        if self.provider is not None:
            object.__setattr__(self, "provider", str(self.provider))
        object.__setattr__(self, "reason", str(self.reason))
        object.__setattr__(self, "data_class", str(self.data_class))
        if isinstance(self.excluded, Mapping):
            pairs = tuple(self.excluded.items())  # type: ignore[arg-type]
        else:
            pairs = tuple(self.excluded or ())
        object.__setattr__(
            self,
            "excluded",
            tuple((str(name), str(code)) for name, code in pairs),
        )

    @property
    def reason_code(self) -> str:
        return "allowed" if self.allowed else "no_allowed_provider"

    @property
    def provider_cost(self) -> ProviderCost | None:
        return self.cost

    @property
    def denials(self) -> dict[str, str]:
        return dict(self.excluded)

    @property
    def message(self) -> str:
        if self.allowed:
            text = f"{self.data_class} data may run on {self.provider}"
            if self.cost is not None:
                text += (
                    f"; selected as cheapest allowed provider "
                    f"(est_cost_usd={self.cost.est_cost_usd}, "
                    f"latency_tier={self.cost.latency_tier})"
                )
        else:
            detail = (
                ", ".join(f"{name}:{code}" for name, code in self.excluded)
                or "no_candidates"
            )
            text = f"no allowed provider for {self.data_class} data: {detail}"
        if self.excluded and self.allowed:
            detail = ", ".join(f"{name}:{code}" for name, code in self.excluded)
            text += f"; excluded: {detail}"
        return text

    # Mapping-style access alongside attribute access.
    def keys(self) -> tuple[str, ...]:
        return (
            "provider",
            "allowed",
            "reason",
            "data_class",
            "reason_code",
            "excluded",
            "denials",
            "cost",
            "message",
        )

    def __getitem__(self, key: str) -> Any:
        if key == "provider":
            return self.provider
        if key == "allowed":
            return self.allowed
        if key == "reason":
            return self.reason
        if key == "data_class":
            return self.data_class
        if key == "reason_code":
            return self.reason_code
        if key == "excluded":
            return self.excluded
        if key == "denials":
            return self.denials
        if key == "cost":
            return self.cost
        if key == "provider_cost":
            return self.cost
        if key == "message":
            return self.message
        raise KeyError(key)

    def get(self, key: str, default: Any = None) -> Any:
        try:
            return self[key]
        except KeyError:
            return default

    def items(self):  # type: ignore[no-untyped-def]
        return [(key, self[key]) for key in self.keys()]

    def values(self):  # type: ignore[no-untyped-def]
        return [self[key] for key in self.keys()]

    def __contains__(self, key: object) -> bool:
        return key in self.keys() or key == "provider_cost"

    def __iter__(self):  # type: ignore[no-untyped-def]
        return iter(self.keys())

    def to_dict(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "allowed": self.allowed,
            "reason": self.reason,
            "data_class": self.data_class,
            "reason_code": self.reason_code,
            "excluded": self.excluded,
            "denials": self.denials,
            "cost": self.cost,
            "message": self.message,
        }

    as_dict = to_dict

    def __eq__(self, other: object) -> bool:
        if isinstance(other, RoutingDecision):
            return (
                self.provider,
                self.allowed,
                self.reason,
                self.data_class,
                self.excluded,
                self.cost,
            ) == (
                other.provider,
                other.allowed,
                other.reason,
                other.data_class,
                other.excluded,
                other.cost,
            )
        if isinstance(other, Mapping):
            return (
                other.get("provider") == self.provider
                and other.get("allowed") == self.allowed
                and other.get("reason") == self.reason
            )
        return NotImplemented

    def __hash__(self) -> int:
        return hash(
            (self.provider, self.allowed, self.reason, self.data_class, self.excluded, self.cost)
        )


# Alias: same Decision-ish result type under the shorter name.
RoutingResult = RoutingDecision


def _default_latency(name: str) -> int:
    entry = DEFAULT_COSTS.get(name)
    return entry.latency_tier if entry is not None else 0


def _coerce_cost(name: str, value: Any) -> ProviderCost:
    if isinstance(value, ProviderCost):
        return ProviderCost(name, value.est_cost_usd, value.latency_tier)
    if value is None:
        return ProviderCost(name, None, _default_latency(name))
    if isinstance(value, bool):
        return ProviderCost(name, float(value), _default_latency(name))
    if isinstance(value, (int, float)):
        return ProviderCost(name, float(value), _default_latency(name))
    if isinstance(value, Mapping):
        cost = value.get("est_cost_usd", value.get("cost"))
        latency = value.get(
            "latency_tier", value.get("latency", _default_latency(name))
        )
        return ProviderCost(name, cost, latency)  # type: ignore[arg-type]
    if isinstance(value, (tuple, list)):
        cost = value[0] if len(value) > 0 else None
        latency = value[1] if len(value) > 1 else _default_latency(name)
        return ProviderCost(name, cost, latency)  # type: ignore[arg-type]
    if hasattr(value, "est_cost_usd") or hasattr(value, "latency_tier"):
        return ProviderCost(
            name,
            getattr(value, "est_cost_usd", None),
            getattr(value, "latency_tier", _default_latency(name)),
        )
    return ProviderCost(name, None, _default_latency(name))


def _normalize_costs(costs: Any) -> dict[str, ProviderCost] | None:
    """None means 'use defaults'; anything else is the explicit table."""
    if costs is None:
        return None
    if isinstance(costs, ProviderCost):
        return {costs.name: costs}
    if isinstance(costs, Mapping):
        return {str(name): _coerce_cost(str(name), value) for name, value in costs.items()}
    if isinstance(costs, Iterable) and not isinstance(costs, (str, bytes)):
        normalized: dict[str, ProviderCost] = {}
        for item in costs:
            if isinstance(item, ProviderCost):
                normalized[item.name] = item
            elif isinstance(item, Mapping) and "name" in item:
                normalized[str(item["name"])] = _coerce_cost(str(item["name"]), item)
            elif hasattr(item, "name"):
                normalized[str(item.name)] = _coerce_cost(str(item.name), item)
        return normalized
    return {}


def _candidate_parts(candidate: Any) -> tuple[str, ProviderCost | None]:
    if isinstance(candidate, ProviderCost):
        return candidate.name, candidate
    if isinstance(candidate, str):
        return candidate, None
    if isinstance(candidate, Mapping) and "name" in candidate:
        name = str(candidate["name"])
        return name, _coerce_cost(name, candidate)
    name = getattr(candidate, "name", None)
    if isinstance(name, str):
        if hasattr(candidate, "est_cost_usd") or hasattr(candidate, "latency_tier"):
            return name, _coerce_cost(name, candidate)
        return name, None
    return str(candidate), None


def _candidate_list(candidates: Any) -> list[Any]:
    if candidates is None:
        return sorted(PROVIDERS)
    if isinstance(candidates, (str, ProviderCost)):
        return [candidates]
    if isinstance(candidates, Iterable):
        return list(candidates)
    return [candidates]


def _sort_key(entry: ProviderCost) -> tuple[float, int, str]:
    cost = entry.est_cost_usd
    if cost is None or (isinstance(cost, float) and math.isnan(cost)):
        cost_key = math.inf
    else:
        cost_key = float(cost)
    return (cost_key, entry.latency_tier, entry.name)


def choose_provider(
    data_class: str,
    candidates: Any = None,
    costs: Any = None,
) -> RoutingDecision:
    """Pick the cheapest policy-allowed provider for ``data_class``.

    ``candidates=None`` means every registered provider
    (``policy.PROVIDERS``); an explicit empty iterable means none.
    ``costs=None`` means :data:`DEFAULT_COSTS`; an explicit mapping /
    iterable of :class:`ProviderCost` replaces the defaults, and a
    candidate missing from an explicit table is treated as unknown cost
    (infinity), never as free. Candidates may be names, ``ProviderCost``
    objects, or objects with a ``name`` attribute; costs embedded in
    ``ProviderCost`` candidates are used unless ``costs`` overrides them.
    Policy is checked first and cannot be overridden by cost.
    """
    dc = str(getattr(data_class, "value", data_class))

    embedded: dict[str, ProviderCost] = {}
    names: list[str] = []
    seen: set[str] = set()
    for candidate in _candidate_list(candidates):
        name, embedded_cost = _candidate_parts(candidate)
        if name in seen:
            continue
        seen.add(name)
        names.append(name)
        if embedded_cost is not None:
            embedded[name] = ProviderCost(name, embedded_cost.est_cost_usd, embedded_cost.latency_tier)

    explicit_costs = _normalize_costs(costs)

    def resolve(name: str) -> ProviderCost:
        if explicit_costs is not None and name in explicit_costs:
            entry = explicit_costs[name]
        elif name in embedded:
            entry = embedded[name]
        elif explicit_costs is None and name in DEFAULT_COSTS:
            entry = DEFAULT_COSTS[name]
        else:
            entry = ProviderCost(name, None, _default_latency(name))
        if entry.name != name:
            entry = ProviderCost(name, entry.est_cost_usd, entry.latency_tier)
        return entry

    allowed_entries: list[ProviderCost] = []
    excluded: list[tuple[str, str]] = []
    for name in names:
        decision = decide(provider=name, data_class=dc)
        if not decision.allowed:
            excluded.append((name, decision.reason_code))
            continue
        allowed_entries.append(resolve(name))

    if not allowed_entries:
        codes = [code for _, code in excluded] or ["no_candidates"]
        return RoutingDecision(
            provider=None,
            allowed=False,
            reason=f"no_allowed_provider:{','.join(codes)}",
            data_class=dc,
            excluded=tuple(excluded),
            cost=None,
        )

    best = min(allowed_entries, key=_sort_key)
    reason = f"allowed:cheapest_allowed:{best.name}"
    if excluded:
        reason += ";excluded:" + ",".join(f"{name}:{code}" for name, code in excluded)
    return RoutingDecision(
        provider=best.name,
        allowed=True,
        reason=reason,
        data_class=dc,
        excluded=tuple(excluded),
        cost=best,
    )
