"""Load and validate the fictional composite dossier.

The dossier is deliberately synthetic. These checks fail closed on anything
that looks like a real identifier or a missing fictional flag; they are a
fixture guard, not a de-identification tool.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Iterator

# Simple, deliberately narrow patterns. They target shapes that must never
# appear in a committed fictional fixture.
IDENTIFIER_PATTERNS: dict[str, re.Pattern[str]] = {
    "email": re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"),
    "phone_in": re.compile(r"(?<!\d)(?:\+91[-\s]?)?[6-9]\d{9}(?!\d)"),
    "phone_us": re.compile(r"(?<!\d)\(?\d{3}\)?[-\s]\d{3}[-\s]\d{4}(?!\d)"),
    "aadhaar_like": re.compile(r"(?<!\d)\d{4}\s\d{4}\s\d{4}(?!\d)"),
    "long_digit_id": re.compile(r"(?<!\d)\d{12,}(?!\d)"),
}

REQUIRED_TRUE_FLAGS = ("fictional", "composite", "no_real_person")


class DossierError(ValueError):
    """Raised when the dossier is not provably fictional or looks identifying."""


def load_dossier(path: str | Path) -> dict[str, Any]:
    with Path(path).open(encoding="utf-8") as handle:
        dossier = json.load(handle)
    if not isinstance(dossier, dict):
        raise DossierError("dossier root must be a JSON object")
    return dossier


def iter_strings(value: Any, path: str = "$") -> Iterator[tuple[str, str]]:
    """Yield (json path, string) for every string in a nested value."""

    if isinstance(value, str):
        yield path, value
    elif isinstance(value, dict):
        for key, child in value.items():
            yield from iter_strings(child, f"{path}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield from iter_strings(child, f"{path}[{index}]")


def find_identifier_hits(dossier: Any) -> list[str]:
    """Return human-readable hits for identifier-shaped strings."""

    hits: list[str] = []
    for path, text in iter_strings(dossier):
        for name, pattern in IDENTIFIER_PATTERNS.items():
            match = pattern.search(text)
            if match:
                hits.append(f"{path}: {name} pattern matched {match.group(0)!r}")
    return hits


def find_non_null_contacts(dossier: Any, path: str = "$") -> list[str]:
    """Every `contact` field must be null in a fictional fixture."""

    problems: list[str] = []
    if isinstance(dossier, dict):
        for key, child in dossier.items():
            child_path = f"{path}.{key}"
            if key == "contact" and child is not None:
                problems.append(f"{child_path}: contact must be null, got {child!r}")
            else:
                problems.extend(find_non_null_contacts(child, child_path))
    elif isinstance(dossier, list):
        for index, child in enumerate(dossier):
            problems.extend(find_non_null_contacts(child, f"{path}[{index}]"))
    return problems


def validate_dossier(dossier: dict[str, Any]) -> None:
    """Raise `DossierError` unless the dossier is fictional and identifier-free."""

    errors: list[str] = []
    for flag in REQUIRED_TRUE_FLAGS:
        if dossier.get(flag) is not True:
            errors.append(f"{flag} must be true, got {dossier.get(flag)!r}")
    for field in ("dossier_id", "schema_version", "provenance", "_disclaimer"):
        value = dossier.get(field)
        if not isinstance(value, str) or not value.strip():
            errors.append(f"{field} must be a non-empty string")
    errors.extend(find_identifier_hits(dossier))
    errors.extend(find_non_null_contacts(dossier))
    if errors:
        raise DossierError("dossier failed the synthetic guard:\n- " + "\n- ".join(errors))
