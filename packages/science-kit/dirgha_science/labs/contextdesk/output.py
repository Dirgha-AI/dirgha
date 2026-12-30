"""Parse, validate and replay evidence-map output.

The replay path is the offline acceptance path: it runs the committed example
through exactly the same schema and citation checks as a live response. The live
path adds one retry on invalid output and persists run metadata.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from .citations import CitationError, load_corpus, validate_citations
from .schemas import (
    EVIDENCE_MAP_SCHEMA,
    SchemaValidationError,
    validate_evidence_map,
    validate_safety_literals,
)
from .subq_client import ChatResult, SubQClient, Usage, json_schema_response_format

DEFAULT_MAX_TOKENS = 16_000
RETRY_INSTRUCTION_LIMIT = 2_000

_FENCE = re.compile(r"^```(?:json)?\s*(.*?)\s*```$", re.DOTALL)


class OutputError(ValueError):
    """The model output was not parseable as the expected JSON object."""


class OutputValidationError(ValueError):
    """The model output stayed invalid after the single retry."""

    def __init__(self, message: str, *, metadata: "RunMetadata | None" = None) -> None:
        super().__init__(message)
        self.metadata = metadata


@dataclass(frozen=True)
class ReplaySummary:
    example_path: Path
    corpus_path: Path
    n_explanations: int
    n_evidence: int
    n_conflicts: int
    n_records: int

    def describe(self) -> str:
        return (
            f"{self.example_path} validates against the schema and the citation contract "
            f"({self.n_explanations} explanations, {self.n_evidence} evidence items, "
            f"{self.n_conflicts} cross-document conflicts across {self.n_records} corpus records); "
            "safety literals false/false/false/true."
        )


@dataclass(frozen=True)
class RunMetadata:
    request_id: str | None
    model: str
    usage: Usage
    manifest_sha256: str | None
    attempts: int
    finish_reason: str | None
    validated: bool
    validation_errors: tuple[str, ...] = ()
    started_at: str = ""
    finished_at: str = ""
    content_sha256: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "request_id": self.request_id,
            "model": self.model,
            "usage": self.usage.to_dict(),
            "manifest_sha256": self.manifest_sha256,
            "attempts": self.attempts,
            "finish_reason": self.finish_reason,
            "validated": self.validated,
            "validation_errors": list(self.validation_errors),
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "content_sha256": self.content_sha256,
        }


@dataclass(frozen=True)
class RunOutcome:
    instance: Mapping[str, Any]
    metadata: RunMetadata
    attempts: int


def load_json(path: str | Path) -> Any:
    with Path(path).open(encoding="utf-8") as handle:
        return json.load(handle)


def validate_output(instance: Any, records: Any | None = None) -> None:
    """Schema + safety literals, then the citation contract when a corpus is given."""

    validate_evidence_map(instance)
    validate_safety_literals(instance)
    if records is not None:
        validate_citations(instance, records)


def replay(example_path: str | Path, corpus_path: str | Path) -> ReplaySummary:
    """Validate a committed example exactly as a live response would be validated."""

    example_path = Path(example_path)
    corpus_path = Path(corpus_path)
    instance = load_json(example_path)
    records = load_corpus(corpus_path)
    validate_output(instance, records)
    return ReplaySummary(
        example_path=example_path,
        corpus_path=corpus_path,
        n_explanations=len(instance["explanations"]),
        n_evidence=len(instance["evidence_items"]),
        n_conflicts=len(instance["cross_document_conflicts"]),
        n_records=len(records),
    )


def parse_json_content(content: str) -> dict[str, Any]:
    """Strict JSON, tolerating only a surrounding markdown fence."""

    if not isinstance(content, str) or not content.strip():
        raise OutputError("empty model output")
    text = content.strip()
    fenced = _FENCE.match(text)
    if fenced:
        text = fenced.group(1).strip()
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        raise OutputError(f"model output is not valid JSON: {exc}") from exc
    if not isinstance(payload, dict):
        raise OutputError(f"model output must be a JSON object, got {type(payload).__name__}")
    return payload


def response_format_for_schema(
    schema: Mapping[str, Any] = EVIDENCE_MAP_SCHEMA, *, name: str = "evidence_map"
) -> dict[str, Any]:
    return json_schema_response_format(schema, name=name)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _safe_name(value: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", value).strip("-")
    return cleaned or "unknown"


def persist_run_metadata(directory: str | Path, metadata: RunMetadata) -> Path:
    destination = Path(directory)
    destination.mkdir(parents=True, exist_ok=True)
    stem = metadata.request_id or metadata.started_at or "run"
    path = destination / f"run-{_safe_name(stem)}.json"
    path.write_text(
        json.dumps(metadata.to_dict(), indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return path


def load_run_metadata(path: str | Path) -> dict[str, Any]:
    payload = load_json(path)
    if not isinstance(payload, dict):
        raise OutputError(f"{path}: run metadata must be a JSON object")
    return payload


def _retry_message(error: Exception) -> dict[str, str]:
    detail = str(error)
    if len(detail) > RETRY_INSTRUCTION_LIMIT:
        detail = detail[:RETRY_INSTRUCTION_LIMIT] + "\n[truncated]"
    return {
        "role": "user",
        "content": (
            "Your previous response failed validation:\n"
            f"{detail}\n\n"
            "Return ONLY corrected JSON that matches the required schema. Do not add prose."
        ),
    }


def run_with_validation(
    client: SubQClient,
    messages: Sequence[Mapping[str, Any]],
    *,
    records: Any | None = None,
    manifest_sha256: str | None = None,
    max_tokens: int = DEFAULT_MAX_TOKENS,
    metadata_dir: str | Path | None = None,
    now: Callable[[], datetime] | None = None,
    max_attempts: int = 2,
) -> RunOutcome:
    """One request, one retry on invalid output, then persisted metadata.

    Retries cover invalid/truncated JSON, schema violations, safety literals and
    unresolvable citations. Transport and API errors are not retried here.
    """

    if max_attempts < 1:
        raise ValueError("max_attempts must be at least 1")
    clock = now or _utc_now
    started_at = _iso(clock())
    conversation: list[Mapping[str, Any]] = list(messages)
    errors: list[str] = []
    response_format = response_format_for_schema()

    for attempt in range(1, max_attempts + 1):
        result: ChatResult = client.chat_completion(
            conversation,
            response_format=response_format,
            max_tokens=max_tokens,
        )
        content_sha = hashlib.sha256(result.content.encode("utf-8")).hexdigest()
        try:
            if result.truncated:
                raise OutputError("response was truncated (finish_reason=length)")
            instance = parse_json_content(result.content)
            validate_output(instance, records)
        except (OutputError, SchemaValidationError, CitationError) as exc:
            errors.append(f"attempt {attempt}: {exc}")
            if attempt < max_attempts:
                conversation = [
                    *conversation,
                    {"role": "assistant", "content": result.content},
                    _retry_message(exc),
                ]
                continue
            metadata = RunMetadata(
                request_id=result.request_id,
                model=result.model,
                usage=result.usage,
                manifest_sha256=manifest_sha256,
                attempts=attempt,
                finish_reason=result.finish_reason,
                validated=False,
                validation_errors=tuple(errors),
                started_at=started_at,
                finished_at=_iso(clock()),
                content_sha256=content_sha,
            )
            if metadata_dir is not None:
                persist_run_metadata(metadata_dir, metadata)
            raise OutputValidationError(
                f"model output stayed invalid after {attempt} attempt(s):\n- "
                + "\n- ".join(errors),
                metadata=metadata,
            ) from exc

        metadata = RunMetadata(
            request_id=result.request_id,
            model=result.model,
            usage=result.usage,
            manifest_sha256=manifest_sha256,
            attempts=attempt,
            finish_reason=result.finish_reason,
            validated=True,
            started_at=started_at,
            finished_at=_iso(clock()),
            content_sha256=content_sha,
        )
        if metadata_dir is not None:
            persist_run_metadata(metadata_dir, metadata)
        return RunOutcome(instance=instance, metadata=metadata, attempts=attempt)

    raise AssertionError("unreachable: the retry loop always returns or raises")
