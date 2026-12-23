"""Licence extraction and allowlists.

Two different questions, two different answers:

- may this record be analysed locally?  CC0 and every CC BY variant.
- may this text ever be committed?      CC0 or plain CC BY only, with attribution.

Nothing here fetches or stores paper text. A record without an explicit CC
licence is excluded, never assumed open.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

CC0 = "CC0-1.0"
CC_BY = "CC-BY"

# Families are hierarchical strings: "cc-by", "cc-by-nc", "cc-by-nc-nd", ...
ANALYSIS_ALLOWED_FAMILIES = frozenset(
    {
        "cc0",
        "cc-by",
        "cc-by-nc",
        "cc-by-sa",
        "cc-by-nd",
        "cc-by-nc-sa",
        "cc-by-nc-nd",
    }
)
COMMITTED_ALLOWED_FAMILIES = frozenset({"cc0", "cc-by"})

_CC0_PATTERN = re.compile(
    r"\bcc[\s_-]*(?:0|zero)\b|creative\s+commons\s+zero|public\s+domain\s+dedication",
    re.IGNORECASE,
)
_CC_BY_PATTERN = re.compile(r"\bcc[\s_-]*by\b|creative\s+commons\s+attribution", re.IGNORECASE)
_CC_URL_PATTERN = re.compile(
    r"creativecommons\.org/(?:licenses|publicdomain)/([a-z0-9-]+)(?:/(\d+\.\d+))?",
    re.IGNORECASE,
)
_VERSION_PATTERN = re.compile(r"\b(\d+\.\d+)\b")
_MODIFIER_PATTERNS = {
    "nc": re.compile(r"(?<![a-z])(?:nc|noncommercial|non-commercial)(?![a-z])", re.IGNORECASE),
    "sa": re.compile(r"(?<![a-z])(?:sa|share[\s-]?alike)(?![a-z])", re.IGNORECASE),
    "nd": re.compile(r"(?<![a-z])(?:nd|no[\s-]?deriv(?:ative)?s?)(?![a-z])", re.IGNORECASE),
}
_MODIFIER_ORDER = ("nc", "sa", "nd")


@dataclass(frozen=True)
class LicenceDecision:
    """What a licence string permits, and why."""

    family: str
    canonical: str | None
    analysis_allowed: bool
    committed_allowed: bool
    reason: str


def _unknown(reason: str) -> LicenceDecision:
    return LicenceDecision(
        family="unknown",
        canonical=None,
        analysis_allowed=False,
        committed_allowed=False,
        reason=reason,
    )


def classify_licence(raw: str | None) -> LicenceDecision:
    """Classify one licence string. Unknown is a closed door, not a maybe."""

    if raw is None or not str(raw).strip():
        return _unknown("no licence stated")
    text = " ".join(str(raw).split())
    lowered = text.lower()

    # Creative Commons URLs are licences too: "licenses/by-nc-nd/4.0".
    url_match = _CC_URL_PATTERN.search(lowered)
    if url_match:
        slug = url_match.group(1).replace("-", " ")
        version = url_match.group(2) or ""
        lowered = f"cc {slug} {version}"

    if _CC0_PATTERN.search(lowered):
        return LicenceDecision(
            family="cc0",
            canonical=CC0,
            analysis_allowed=True,
            committed_allowed=True,
            reason="CC0 permits analysis and redistribution",
        )

    if _CC_BY_PATTERN.search(lowered):
        modifiers = [name for name in _MODIFIER_ORDER if _MODIFIER_PATTERNS[name].search(lowered)]
        family = "-".join(["cc-by", *modifiers]) if modifiers else "cc-by"
        version_match = _VERSION_PATTERN.search(lowered)
        version = version_match.group(1) if version_match else None
        canonical = "CC-BY" + "".join(f"-{name.upper()}" for name in modifiers)
        if version:
            canonical = f"{canonical}-{version}"
        analysis_allowed = family in ANALYSIS_ALLOWED_FAMILIES
        committed_allowed = family in COMMITTED_ALLOWED_FAMILIES
        if committed_allowed:
            reason = "CC BY permits analysis; committed quotes need attribution"
        else:
            reason = (
                "analysis allowed, but this CC BY variant may not be redistributed "
                "as committed content"
            )
        return LicenceDecision(
            family=family,
            canonical=canonical,
            analysis_allowed=analysis_allowed,
            committed_allowed=committed_allowed,
            reason=reason,
        )

    return _unknown(f"not an explicit CC licence: {text[:80]!r}")


def _restrictiveness(decision: LicenceDecision) -> int:
    if decision.family == "cc0":
        return 0
    if decision.family == "cc-by":
        return 1
    if decision.family.startswith("cc-by-"):
        return 2
    return 3


def classify_licences(texts: object) -> LicenceDecision:
    """Combine every licence statement into the most restrictive one.

    Article-level JATS licences govern over search metadata when they disagree;
    taking the most restrictive statement makes a disagreement fail closed.
    """

    if isinstance(texts, str):
        candidates = [texts]
    else:
        candidates = [str(item) for item in (texts or []) if str(item).strip()]
    if not candidates:
        return _unknown("no licence stated")
    decisions = [classify_licence(text) for text in candidates]
    decisions.sort(key=lambda item: (_restrictiveness(item), item.canonical or "~"))
    return decisions[-1]


def is_analysis_allowed(raw: str | None) -> bool:
    return classify_licence(raw).analysis_allowed


def is_committed_allowed(raw: str | None) -> bool:
    return classify_licence(raw).committed_allowed
