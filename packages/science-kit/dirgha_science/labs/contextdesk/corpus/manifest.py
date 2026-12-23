"""Corpus manifest: build, verify, hash, and budget selection.

The manifest stores metadata and hashes only. Paper text stays in the
gitignored corpus JSONL and is never copied into the manifest.
"""

from __future__ import annotations

import hashlib
import json
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..citations import VALID_SECTIONS
from ..config import (
    CONTEXT_WINDOW_TOKENS,
    CORPUS_TARGET_TOKENS,
    PROMPT_HARD_GATE_TOKENS,
    TOKENIZER_SAFETY_MARGIN,
)
from .normalise import estimate_tokens

MANIFEST_VERSION = "0.1.0"
TOKEN_ESTIMATOR = "chars/4"

# Verbatim limits block from the entry plan (section 2.6).
LIMITS_TEXT = (
    "This corpus is a relevance-ranked, stratified sample of the Europe PMC "
    "open-access subset for one condition, frozen on 2026-12-10. It is not a "
    "systematic review. It over-represents open-access and English-language "
    "work, mixes abstracts with full texts, relies on an approximate tokenizer, "
    "and includes five deliberately seeded conflict clusters (marked in the "
    "manifest). It is not the whole literature and it is not evidence of "
    "clinical effectiveness."
)

_REQUIRED_RECORD_FIELDS = ("record_id", "paper_id", "section", "licence", "sha256", "est_tokens")


class ManifestError(ValueError):
    """Raised when a corpus manifest is missing, inconsistent or over budget."""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def manifest_hash(manifest: Mapping[str, Any]) -> str:
    payload = {key: value for key, value in manifest.items() if key != "manifest_sha256"}
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()


def manifest_entry(record: Mapping[str, Any]) -> dict[str, Any]:
    """Metadata only: the `text` field never enters the manifest."""

    if "text" not in record:
        raise ManifestError("corpus record has no text field")
    return {key: value for key, value in record.items() if key != "text"}


def _exclusion_list(
    exclusions: Mapping[str, int] | Sequence[Mapping[str, Any]] | None,
) -> list[dict[str, Any]]:
    if exclusions is None:
        return []
    items: list[dict[str, Any]] = []
    if isinstance(exclusions, Mapping):
        for reason, count in exclusions.items():
            if int(count):
                items.append({"reason": str(reason), "count": int(count)})
    else:
        for item in exclusions:
            count = int(item.get("count", 0))
            if count:
                items.append({"reason": str(item.get("reason", "unknown")), "count": count})
    return sorted(items, key=lambda item: item["reason"])


def build_manifest(
    records: Sequence[Mapping[str, Any]],
    *,
    query: str,
    condition: str,
    hits_total: int,
    target_tokens: int = CORPUS_TARGET_TOKENS,
    hard_gate_tokens: int = PROMPT_HARD_GATE_TOKENS,
    context_window_tokens: int = CONTEXT_WINDOW_TOKENS,
    margin: float = TOKENIZER_SAFETY_MARGIN,
    generated_at: str | None = None,
    exclusions: Mapping[str, int] | Sequence[Mapping[str, Any]] | None = None,
    seeded_papers: Sequence[str] = (),
    extra_limits: Sequence[str] = (),
) -> dict[str, Any]:
    """Build a verified-shape manifest for the selected corpus records."""

    if not (0 < target_tokens <= hard_gate_tokens <= context_window_tokens):
        raise ManifestError(
            "budget must satisfy 0 < target <= hard gate <= context window "
            f"(got {target_tokens}, {hard_gate_tokens}, {context_window_tokens})"
        )
    if int(target_tokens * margin) > hard_gate_tokens:
        raise ManifestError(
            f"target {target_tokens} x margin {margin} exceeds the hard gate "
            f"{hard_gate_tokens}; lower the target"
        )

    entries: list[dict[str, Any]] = []
    for record in records:
        for field in ("record_id", "paper_id", "section", "licence", "text"):
            if not isinstance(record.get(field), str) or not record.get(field):
                raise ManifestError(f"corpus record missing non-empty {field!r}")
        if record["section"] not in VALID_SECTIONS:
            raise ManifestError(f"invalid section {record['section']!r}")
        text = str(record["text"])
        entry = manifest_entry(record)
        expected_sha = sha256_text(text)
        if entry.get("sha256") not in (None, expected_sha):
            raise ManifestError(f"{record['record_id']}: sha256 does not match text")
        expected_tokens = estimate_tokens(text)
        if entry.get("est_tokens") not in (None, expected_tokens):
            raise ManifestError(f"{record['record_id']}: est_tokens does not match text")
        entry["sha256"] = expected_sha
        entry["est_tokens"] = expected_tokens
        entry["n_chars"] = len(text)
        entries.append(entry)

    record_ids = [entry["record_id"] for entry in entries]
    if len(record_ids) != len(set(record_ids)):
        raise ManifestError("record_id values are not unique")

    estimated = sum(int(entry["est_tokens"]) for entry in entries)
    by_section = dict(sorted(Counter(entry["section"] for entry in entries).items()))
    by_licence = dict(sorted(Counter(entry["licence"] for entry in entries).items()))
    paper_ids = sorted({entry["paper_id"] for entry in entries})

    limits = [
        LIMITS_TEXT,
        (
            f"Token budget: target {target_tokens:,} estimated tokens ({TOKEN_ESTIMATOR}); "
            f"hard gate {hard_gate_tokens:,} measured prompt tokens; "
            f"context window {context_window_tokens:,}. The estimator is approximate "
            "and the API usage is the authority."
        ),
        (
            "Licence policy: only records with an explicit licence on the analysis "
            "allowlist (CC0 or a CC BY variant) are included. No paper text is committed; "
            "the manifest stores identifiers, hashes and licence metadata only."
        ),
        *extra_limits,
    ]

    manifest: dict[str, Any] = {
        "manifest_version": MANIFEST_VERSION,
        "generated_at": generated_at or utc_now_iso(),
        "query": query,
        "condition": condition,
        "hits_total": int(hits_total),
        "selection": {
            "target_tokens": int(target_tokens),
            "estimated_tokens": estimated,
            "token_estimator": TOKEN_ESTIMATOR,
            "safety_margin": margin,
            "hard_gate_tokens": int(hard_gate_tokens),
            "context_window_tokens": int(context_window_tokens),
            "n_records": len(entries),
            "n_papers": len(paper_ids),
            "by_section": by_section,
            "by_licence": by_licence,
            "seeded_papers": list(seeded_papers),
            "within_target": estimated <= target_tokens,
            "within_hard_gate": int(estimated * margin) <= hard_gate_tokens,
        },
        "exclusions": _exclusion_list(exclusions),
        "records": entries,
        "limits": limits,
    }
    manifest["manifest_sha256"] = manifest_hash(manifest)
    return manifest


@dataclass(frozen=True)
class Selection:
    selected: tuple[Mapping[str, Any], ...]
    estimated_tokens: int
    over_budget: bool

    @property
    def record_ids(self) -> tuple[str, ...]:
        return tuple(str(item["record_id"]) for item in self.selected)


def select_within_budget(
    entries: Sequence[Mapping[str, Any]],
    target_tokens: int,
    *,
    required_ids: Sequence[str] = (),
) -> Selection:
    """Greedy in-order selection that stops before exceeding the target.

    Required records are force-included even when they overshoot; the result
    says so via `over_budget` rather than silently dropping them.
    """

    if target_tokens <= 0:
        raise ManifestError("target_tokens must be positive")
    by_id = {str(entry["record_id"]): entry for entry in entries}
    if len(by_id) != len(entries):
        raise ManifestError("entries have duplicate record_id values")
    missing = [record_id for record_id in required_ids if record_id not in by_id]
    if missing:
        raise ManifestError(f"required record ids not present: {missing}")

    required = set(required_ids)
    selected: list[Mapping[str, Any]] = []
    total = 0
    for entry in entries:
        if str(entry["record_id"]) not in required:
            continue
        selected.append(entry)
        total += int(entry.get("est_tokens", 0))
    for entry in entries:
        if str(entry["record_id"]) in required:
            continue
        cost = int(entry.get("est_tokens", 0))
        if total + cost > target_tokens and total > 0:
            break
        selected.append(entry)
        total += cost
    return Selection(selected=tuple(selected), estimated_tokens=total, over_budget=total > target_tokens)


def _corpus_fields(record: Any) -> tuple[str, str, str, str, str]:
    if isinstance(record, Mapping):
        return (
            str(record.get("record_id")),
            str(record.get("paper_id")),
            str(record.get("licence")),
            str(record.get("section")),
            str(record.get("text", "")),
        )
    return (
        str(record.record_id),
        str(record.paper_id),
        str(record.licence),
        str(record.section),
        str(record.text),
    )


def verify_manifest(
    manifest: Mapping[str, Any],
    records: Sequence[Any] | None = None,
) -> None:
    """Raise `ManifestError` unless the manifest is internally consistent.

    When corpus records are supplied, every hash, token estimate, section and
    licence is recomputed from the text.
    """

    if not isinstance(manifest, Mapping):
        raise ManifestError("manifest must be an object")
    required = (
        "manifest_version",
        "generated_at",
        "query",
        "condition",
        "hits_total",
        "selection",
        "exclusions",
        "records",
        "limits",
        "manifest_sha256",
    )
    missing = [key for key in required if key not in manifest]
    if missing:
        raise ManifestError(f"manifest missing fields: {missing}")
    if manifest["manifest_version"] != MANIFEST_VERSION:
        raise ManifestError(f"unsupported manifest version {manifest['manifest_version']!r}")
    if manifest["manifest_sha256"] != manifest_hash(manifest):
        raise ManifestError("manifest_sha256 does not match the manifest content")

    entries = manifest["records"]
    if not isinstance(entries, list):
        raise ManifestError("manifest records must be a list")
    seen_ids: set[str] = set()
    seen_keys: set[tuple[str, str]] = set()
    for position, entry in enumerate(entries):
        if not isinstance(entry, Mapping):
            raise ManifestError(f"records[{position}] is not an object")
        for field in _REQUIRED_RECORD_FIELDS:
            if field not in entry:
                raise ManifestError(f"records[{position}] missing {field!r}")
        if "text" in entry:
            raise ManifestError(f"records[{position}] contains paper text; manifests are metadata only")
        record_id = str(entry["record_id"])
        key = (str(entry["paper_id"]), record_id)
        if record_id in seen_ids:
            raise ManifestError(f"duplicate record_id {record_id}")
        if key in seen_keys:
            raise ManifestError(f"duplicate paper_id/record_id {key}")
        seen_ids.add(record_id)
        seen_keys.add(key)
        if entry["section"] not in VALID_SECTIONS:
            raise ManifestError(f"{record_id}: invalid section {entry['section']!r}")
        digest = str(entry["sha256"])
        if len(digest) != 64 or any(char not in "0123456789abcdef" for char in digest):
            raise ManifestError(f"{record_id}: sha256 is not 64 lowercase hex characters")
        n_chars = entry.get("n_chars")
        if not isinstance(n_chars, int) or n_chars < 0:
            raise ManifestError(f"{record_id}: n_chars must be a non-negative integer")
        if int(entry["est_tokens"]) != estimate_tokens("x" * n_chars):
            raise ManifestError(f"{record_id}: est_tokens does not match n_chars")

    selection = manifest["selection"]
    if not isinstance(selection, Mapping):
        raise ManifestError("selection must be an object")
    estimated = sum(int(entry["est_tokens"]) for entry in entries)
    if int(selection.get("estimated_tokens", -1)) != estimated:
        raise ManifestError("selection.estimated_tokens does not match the records")
    if int(selection.get("n_records", -1)) != len(entries):
        raise ManifestError("selection.n_records does not match the records")
    if int(selection.get("estimated_tokens", 0)) > int(selection.get("hard_gate_tokens", 0)):
        raise ManifestError("estimated corpus tokens exceed the hard gate")
    if int(selection.get("hard_gate_tokens", 0)) > int(selection.get("context_window_tokens", 0)):
        raise ManifestError("hard gate exceeds the context window")

    limits = manifest["limits"]
    if not isinstance(limits, list) or not limits or not all(isinstance(item, str) and item for item in limits):
        raise ManifestError("limits must be a non-empty list of strings")

    if records is not None:
        corpus = {_corpus_fields(record)[0]: record for record in records}
        if len(corpus) != len(records):
            raise ManifestError("corpus has duplicate record_id values")
        if set(corpus) != seen_ids:
            missing_records = sorted(seen_ids - set(corpus))[:5]
            extra_records = sorted(set(corpus) - seen_ids)[:5]
            raise ManifestError(
                f"manifest/corpus record sets differ (missing {missing_records}, extra {extra_records})"
            )
        for entry in entries:
            record_id, paper_id, licence, section, text = _corpus_fields(corpus[entry["record_id"]])
            if paper_id != entry["paper_id"]:
                raise ManifestError(f"{record_id}: paper_id differs from the manifest")
            if licence != entry["licence"]:
                raise ManifestError(f"{record_id}: licence differs from the manifest")
            if section != entry["section"]:
                raise ManifestError(f"{record_id}: section differs from the manifest")
            if sha256_text(text) != entry["sha256"]:
                raise ManifestError(f"{record_id}: sha256 does not match the corpus text")
            if estimate_tokens(text) != int(entry["est_tokens"]):
                raise ManifestError(f"{record_id}: est_tokens does not match the corpus text")


def write_manifest(path: str | Path, manifest: Mapping[str, Any]) -> Path:
    destination = Path(path)
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(
        json.dumps(manifest, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return destination


def load_manifest(path: str | Path) -> dict[str, Any]:
    try:
        payload = json.loads(Path(path).read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ManifestError(f"{path}: not valid JSON: {exc}") from exc
    if not isinstance(payload, dict):
        raise ManifestError(f"{path}: manifest root must be an object")
    return payload
