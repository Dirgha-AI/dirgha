"""Prompt assembly: stable order system -> corpus file -> dossier -> task."""

from __future__ import annotations

import json

import pytest

from dirgha_science.labs.contextdesk.prompt import (
    SYSTEM_PROMPT,
    TASK_TEXT,
    CorpusSummary,
    build_messages,
    build_user_content,
    dossier_json,
    prompt_text,
)

DOSSIER = {"fictional": True, "dossier_id": "COMPOSITE-001", "age_band": "55-59"}
SUMMARY = CorpusSummary(n_records=12, estimated_tokens=2_500_000, manifest_sha256="a" * 64)


def test_message_order_is_stable() -> None:
    messages = build_messages(DOSSIER, file_id="file-synthetic-001", corpus=SUMMARY)
    assert [message["role"] for message in messages] == ["system", "user"]
    assert messages[0]["content"] == SYSTEM_PROMPT
    content = messages[1]["content"]
    assert [part["type"] for part in content] == ["text", "file", "text", "text"]
    assert content[0]["text"].startswith("Corpus: 12 records")
    assert content[1]["file"]["file_id"] == "file-synthetic-001"
    assert content[2]["text"].startswith("Dossier (fictional composite")
    assert content[3]["text"] == TASK_TEXT


def test_repeated_calls_are_identical() -> None:
    first = build_messages(DOSSIER, file_id="f", corpus=SUMMARY)
    second = build_messages(DOSSIER, file_id="f", corpus=SUMMARY)
    assert first == second


def test_dossier_json_is_canonical() -> None:
    text = dossier_json(DOSSIER)
    assert json.loads(text) == DOSSIER
    assert text.splitlines()[1].strip().startswith('"age_band"')
    assert dossier_json(dict(reversed(list(DOSSIER.items())))) == text


def test_task_comes_last_and_corpus_line_first() -> None:
    content = build_user_content(DOSSIER, file_id="f", corpus=SUMMARY)
    assert content[0]["type"] == "text"
    assert content[-1]["text"].startswith("Task: build an evidence map.")


def test_file_id_is_required() -> None:
    with pytest.raises(ValueError):
        build_messages(DOSSIER, file_id="", corpus=SUMMARY)


def test_system_prompt_keeps_the_safety_rules() -> None:
    assert "You are Sancho Context Desk" in SYSTEM_PROMPT
    assert "Never invent identifiers." in SYSTEM_PROMPT
    assert "never give doses" in SYSTEM_PROMPT
    assert "Output only JSON" in SYSTEM_PROMPT


def test_prompt_text_flattens_file_parts() -> None:
    text = prompt_text(build_messages(DOSSIER, file_id="f", corpus=SUMMARY))
    assert "[corpus file part]" in text
    assert "Task: build an evidence map." in text
    assert "a" * 64 in text


def test_no_temperature_anywhere() -> None:
    messages = build_messages(DOSSIER, file_id="f", corpus=SUMMARY)
    assert "temperature" not in json.dumps(messages).lower()
