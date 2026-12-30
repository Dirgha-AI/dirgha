"""Prompt builder (T09/T12 remainder) against the composite-001 fixture."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import pytest

from dirgha_science.labs.prompt_builder import build_evidence_prompt

FIXTURE_DOSSIER = Path(__file__).resolve().parent / "fixtures/dossier/composite-001.json"
SCHEMA_LINE = "Output only JSON that matches the schema."
TASK_TAIL = "Never put the dossier into a public-literature task."


def _corpus_summary(n_records=2, estimated_tokens=1234, manifest_sha256="abc123"):
    # Same interim sys.path pattern as spml_core.evidence / prompt_builder.
    src = str(Path(__file__).resolve().parent.parent.parent / "dirgha_science" / "labs")
    if src not in sys.path:
        sys.path.insert(0, src)
    from dirgha_science.labs.contextdesk.prompt import CorpusSummary

    return CorpusSummary(
        n_records=n_records,
        estimated_tokens=estimated_tokens,
        manifest_sha256=manifest_sha256,
    )


def _canonical_dossier_json() -> str:
    dossier = json.loads(FIXTURE_DOSSIER.read_text(encoding="utf-8"))
    return json.dumps(dossier, indent=2, sort_keys=True, ensure_ascii=False)


def test_prompt_contains_dossier_json_and_schema_instruction() -> None:
    prompt = build_evidence_prompt(FIXTURE_DOSSIER, _corpus_summary())

    assert prompt.startswith("You are Sancho Context Desk")
    assert SCHEMA_LINE in prompt
    # Golden-ish: canonical dossier_json (sorted keys) embedded verbatim.
    assert _canonical_dossier_json() in prompt
    assert '"dossier_id": "COMPOSITE-001"' in prompt
    assert '"age_band": "55-59"' in prompt
    assert "Dossier (fictional composite, no real person):" in prompt


def test_prompt_corpus_line_ordering_and_task() -> None:
    prompt = build_evidence_prompt(FIXTURE_DOSSIER, _corpus_summary())

    assert (
        "Corpus: 2 records, ~1,234 tokens, manifest sha256 abc123. Attached as a file."
        in prompt
    )
    assert "[corpus file part]" in prompt
    assert "Task: build an evidence map." in prompt
    for marker in ("evidence_items", "clinician_questions", "research_plan"):
        assert marker in prompt
    assert prompt.endswith(TASK_TAIL)

    # Stable upstream order: system -> corpus -> dossier -> task.
    assert prompt.index("You are Sancho Context Desk") < prompt.index("Corpus: 2 records")
    assert prompt.index("Corpus: 2 records") < prompt.index("Dossier (fictional composite")
    assert prompt.index("Dossier (fictional composite") < prompt.index(
        "Task: build an evidence map."
    )
    assert hashlib.sha256(prompt.encode()).hexdigest() == hashlib.sha256(
        build_evidence_prompt(FIXTURE_DOSSIER, _corpus_summary()).encode()
    ).hexdigest()


def test_prompt_accepts_string_corpus_summary() -> None:
    line = "Corpus: 3 records, ~500 tokens, manifest sha256 xyz. Attached as a file."
    prompt = build_evidence_prompt(str(FIXTURE_DOSSIER), line)

    assert line in prompt
    assert _canonical_dossier_json() in prompt
    assert SCHEMA_LINE in prompt


def test_prompt_accepts_mapping_corpus_summary() -> None:
    prompt = build_evidence_prompt(
        FIXTURE_DOSSIER,
        {"n_records": 5, "estimated_tokens": 999, "manifest_sha256": "deadbeef"},
    )

    assert "Corpus: 5 records, ~999 tokens, manifest sha256 deadbeef." in prompt
    assert '"dossier_id": "COMPOSITE-001"' in prompt


def test_prompt_file_id_never_in_flattened_output() -> None:
    # prompt_text renders file parts as "[corpus file part]"; the real or
    # placeholder file_id must not leak into the returned string.
    prompt = build_evidence_prompt(
        FIXTURE_DOSSIER, _corpus_summary(), file_id="file-distinctive-123"
    )
    assert "file-distinctive-123" not in prompt
    assert "[corpus file part]" in prompt


def test_missing_dossier_fails_closed() -> None:
    with pytest.raises((FileNotFoundError, OSError)):
        build_evidence_prompt("/nonexistent/composite-001.json", _corpus_summary())


def test_bad_json_dossier_fails_closed(tmp_path: Path) -> None:
    bad = tmp_path / "bad.json"
    bad.write_text("not json at all", encoding="utf-8")
    with pytest.raises(ValueError):
        build_evidence_prompt(bad, _corpus_summary())


def test_non_fictional_dossier_rejected(tmp_path: Path) -> None:
    dossier = tmp_path / "dossier.json"
    dossier.write_text(
        json.dumps(
            {
                "dossier_id": "X-1",
                "schema_version": "0.1.0",
                "provenance": "invented",
                "_disclaimer": "demo",
                "fictional": False,
                "composite": True,
                "no_real_person": True,
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(ValueError):
        build_evidence_prompt(dossier, _corpus_summary())


def test_invalid_corpus_summary_type_fails_closed() -> None:
    with pytest.raises(TypeError):
        build_evidence_prompt(FIXTURE_DOSSIER, 12345)
