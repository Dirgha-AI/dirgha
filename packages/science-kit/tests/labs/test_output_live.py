"""Live-output path: parse, validate, retry once, persist run metadata."""

from __future__ import annotations

import copy
import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from dirgha_science.labs.contextdesk.citations import load_corpus
from dirgha_science.labs.contextdesk.output import (
    OutputError,
    OutputValidationError,
    parse_json_content,
    persist_run_metadata,
    run_with_validation,
)
from dirgha_science.labs.contextdesk.subq_client import ChatResult, Usage

REPO_ROOT = Path(__file__).resolve().parent
EXAMPLE = REPO_ROOT / "fixtures" / "responses" / "evidence-map.example.json"
CORPUS = REPO_ROOT / "fixtures" / "corpus" / "synthetic-records.jsonl"
FIXED_NOW = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)


def example_text() -> str:
    return EXAMPLE.read_text(encoding="utf-8")


def example_map() -> dict:
    return json.loads(example_text())


class FakeClient:
    def __init__(self, contents: list[str], *, finish_reason: str = "stop") -> None:
        self.contents = list(contents)
        self.finish_reason = finish_reason
        self.calls: list[list[dict]] = []

    def chat_completion(self, messages, **kwargs) -> ChatResult:
        self.calls.append([dict(message) for message in messages])
        content = self.contents.pop(0)
        return ChatResult(
            request_id=f"req-synthetic-{len(self.calls)}",
            model="subq-savant-1.4",
            content=content,
            finish_reason=self.finish_reason,
            usage=Usage(
                prompt_tokens=2_500_000,
                cached_tokens=2_000_000,
                completion_tokens=900,
                reasoning_tokens=600,
                total_tokens=2_500_900,
            ),
        )


def run(client: FakeClient, tmp_path, *, records=None, manifest="abc123"):
    return run_with_validation(
        client,
        [{"role": "system", "content": "synthetic system"}],
        records=records,
        manifest_sha256=manifest,
        metadata_dir=tmp_path,
        now=lambda: FIXED_NOW,
    )


def test_parse_json_content_accepts_plain_and_fenced() -> None:
    assert parse_json_content('{"a": 1}') == {"a": 1}
    assert parse_json_content('```json\n{"a": 1}\n```') == {"a": 1}


def test_parse_json_content_rejects_invalid() -> None:
    for content in ("", "not json", "[1, 2]", '{"a": '):
        with pytest.raises(OutputError):
            parse_json_content(content)


def test_success_persists_metadata(tmp_path) -> None:
    client = FakeClient([example_text()])
    outcome = run(client, tmp_path, records=load_corpus(CORPUS))
    assert outcome.attempts == 1
    metadata = outcome.metadata
    assert metadata.validated
    assert metadata.request_id == "req-synthetic-1"
    assert metadata.model == "subq-savant-1.4"
    assert metadata.manifest_sha256 == "abc123"
    assert metadata.usage.prompt_tokens == 2_500_000
    assert metadata.usage.cached_tokens == 2_000_000
    assert metadata.usage.reasoning_tokens == 600
    saved = json.loads((tmp_path / "run-req-synthetic-1.json").read_text(encoding="utf-8"))
    assert saved["usage"]["prompt_tokens"] == 2_500_000
    assert saved["validated"] is True
    assert saved["started_at"] == saved["finished_at"]


def test_invalid_json_retries_once_then_succeeds(tmp_path) -> None:
    client = FakeClient(["not json", example_text()])
    outcome = run(client, tmp_path, records=load_corpus(CORPUS))
    assert outcome.attempts == 2
    assert len(client.calls) == 2
    retry_messages = client.calls[1]
    assert len(retry_messages) == 3
    assert retry_messages[-2]["role"] == "assistant"
    assert retry_messages[-1]["role"] == "user"
    assert "failed validation" in retry_messages[-1]["content"]


def test_two_invalid_outputs_fail_and_persist(tmp_path) -> None:
    client = FakeClient(["not json", "still not json"])
    with pytest.raises(OutputValidationError) as raised:
        run(client, tmp_path, records=load_corpus(CORPUS))
    metadata = raised.value.metadata
    assert metadata is not None
    assert not metadata.validated
    assert metadata.attempts == 2
    assert len(metadata.validation_errors) == 2
    saved = json.loads((tmp_path / "run-req-synthetic-2.json").read_text(encoding="utf-8"))
    assert saved["validated"] is False


def test_schema_invalid_json_retries(tmp_path) -> None:
    broken = example_map()
    del broken["clinician_questions"]
    client = FakeClient([json.dumps(broken), example_text()])
    outcome = run(client, tmp_path, records=load_corpus(CORPUS))
    assert outcome.attempts == 2


def test_unresolvable_citation_retries(tmp_path) -> None:
    broken = copy.deepcopy(example_map())
    broken["evidence_items"][0]["record_id"] = "rec-9999"
    client = FakeClient([json.dumps(broken), example_text()])
    outcome = run(client, tmp_path, records=load_corpus(CORPUS))
    assert outcome.attempts == 2


def test_truncated_response_retries(tmp_path) -> None:
    client = FakeClient([example_text(), example_text()], finish_reason="length")
    with pytest.raises(OutputValidationError) as raised:
        run(client, tmp_path, records=load_corpus(CORPUS))
    assert any("truncated" in error for error in raised.value.metadata.validation_errors)


def test_persist_metadata_sanitises_request_id(tmp_path) -> None:
    from dirgha_science.labs.contextdesk.output import RunMetadata

    metadata = RunMetadata(
        request_id="req/with spaces",
        model="subq-savant-1.4",
        usage=Usage(prompt_tokens=1),
        manifest_sha256=None,
        attempts=1,
        finish_reason="stop",
        validated=True,
    )
    path = persist_run_metadata(tmp_path, metadata)
    assert path.name == "run-req-with-spaces.json"
