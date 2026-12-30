"""Placement policy: data class x provider, fail closed.

Product policy, not a legal compliance certification. Unknown provider or
unknown data class is always denied. Cloud placement for de-identified data
requires an explicit contract flag that does not exist yet, so it denies with
a named reason instead of guessing.
"""

from __future__ import annotations

from dataclasses import dataclass

PROVIDERS = frozenset(
    {
        "local-process",
        "local-container",
        "opencode",
        "self-hosted-k8s",
        "runpod",
        "daytona",
        # Test double. Registered explicitly so scheduler tests exercise the
        # real fail-closed gate; unregistered names still deny.
        "fake",
    }
)

CLOUD_PROVIDERS = frozenset({"runpod", "daytona"})

DATA_CLASSES = frozenset({"public", "deidentified", "personal", "clinical"})

# (provider_kind, data_class) -> allowed?
PLACEMENT: dict[tuple[str, str], bool] = {
    ("local", "public"): True,
    ("local", "deidentified"): True,
    ("local", "personal"): True,
    ("local", "clinical"): True,
    ("self-hosted", "public"): True,
    ("self-hosted", "deidentified"): True,
    ("self-hosted", "personal"): True,
    ("self-hosted", "clinical"): True,
    ("cloud", "public"): True,
    ("cloud", "deidentified"): False,
    ("cloud", "personal"): False,
    ("cloud", "clinical"): False,
}

_PROVIDER_KIND = {
    "local-process": "local",
    "local-container": "local",
    "opencode": "local",
    "fake": "local",
    "self-hosted-k8s": "self-hosted",
    "runpod": "cloud",
    "daytona": "cloud",
}


@dataclass(frozen=True)
class Decision:
    allowed: bool
    reason_code: str
    message: str
    provider: str
    data_class: str


def is_cloud(provider: str) -> bool:
    return provider in CLOUD_PROVIDERS


def decide(*, provider: str, data_class: str) -> Decision:
    """The only source of placement `ok`. Unknown inputs deny, always."""

    if provider not in PROVIDERS:
        return Decision(False, "unknown_provider", f"provider {provider!r} is not registered", provider, data_class)
    if data_class not in DATA_CLASSES:
        return Decision(False, "unknown_data_class", f"data class {data_class!r} is not registered", provider, data_class)
    kind = _PROVIDER_KIND[provider]
    if PLACEMENT[(kind, data_class)]:
        return Decision(True, "allowed", f"{data_class} data may run on {provider}", provider, data_class)
    if kind == "cloud" and data_class == "deidentified":
        return Decision(
            False,
            "contract_required",
            "de-identified data on cloud requires a data-processing contract (not yet available)",
            provider,
            data_class,
        )
    return Decision(
        False,
        "placement_prohibited",
        f"{data_class} data must not run on cloud provider {provider}",
        provider,
        data_class,
    )
