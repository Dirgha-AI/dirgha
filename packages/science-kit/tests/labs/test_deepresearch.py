"""Deep-research loop v1: offline, injected connector + synthesizer, verified."""

from __future__ import annotations

import hashlib
import json

from dirgha_science.labs.contextdesk.citations import CorpusRecord
from dirgha_science.labs.deepresearch import (
    DeepResearchLoop,
    FakeConnector,
    SourceRecord,
    archive_sources,
    build_corpus_records,
    paper_id_for_url,
)

TEXT_A = (
    "Offline archives preserve source text exactly as retrieved, so a later "
    "quote can be checked verbatim against the archived bytes."
)
QUOTE_A = "Offline archives preserve source text exactly as retrieved"
TEXT_B = (
    "Duplicate retrieval of the same page must not create a second corpus "
    "record, because dedupe is by content hash."
)

SOURCE_A = SourceRecord(
    url="https://example.test/archive",
    title="Archive notes",
    text=TEXT_A,
    retrieved_at="2026-12-15",
)


def citing_synthesizer(prompt, records):
    """Fake synthesizer: cite the first record verbatim, as a real one must."""
    assert records, "synthesizer called with no records"
    assert "offline archive" in prompt
    first = records[0]
    assert isinstance(first, CorpusRecord)
    evidence_map = {
        "explanations": [
            {
                "explanation_id": "exp-1",
                "label": "Archived text can be re-checked",
                "rationale": "The archived bytes are the same bytes a quote is checked against.",
            }
        ],
        "evidence_items": [
            {
                "evidence_id": "ev-1",
                "explanation_id": "exp-1",
                "stance": "supports",
                "paper_id": first.paper_id,
                "record_id": first.record_id,
                "section": first.section,
                "quote": QUOTE_A,
                "claim_supported": "Archived text preserves the retrieved wording exactly.",
            }
        ],
        "cross_document_conflicts": [],
        "gaps": [],
    }
    return json.dumps(evidence_map)


def test_fake_synthesizer_citing_archived_record_verbatim_passes_verify() -> None:
    connector = FakeConnector({"offline archive": [SOURCE_A]})
    loop = DeepResearchLoop(connector, citing_synthesizer)

    result = loop.run("offline archive", subquestions=["offline archive"])

    assert result["question"] == "offline archive"
    assert result["subquestions"] == ["offline archive"]
    assert result["status"] == "synthesized"
    assert result["archived_sources"] == [
        {
            "url": SOURCE_A.url,
            "title": SOURCE_A.title,
            "sha256": hashlib.sha256(TEXT_A.encode("utf-8")).hexdigest(),
            "chars": len(TEXT_A),
        }
    ]
    assert result["verify_report"]["passed"] is True
    assert result["verify_report"]["kept"] == 1
    assert result["verify_report"]["dropped"] == 0
    item = result["evidence_map"]["evidence_items"][0]
    assert item["quote"] == QUOTE_A
    assert item["section"] == "abstract"
    assert item["record_id"] == "rec-0"
    assert QUOTE_A in TEXT_A


def test_dedupe_identical_texts_by_hash() -> None:
    duplicate = SourceRecord(
        url="https://example.test/archive-mirror",
        title="Same text, different page",
        text=TEXT_A,
    )
    archived = archive_sources([SOURCE_A, duplicate])
    assert len(archived) == 1
    assert archived[0].url == SOURCE_A.url  # first occurrence wins
    assert archived[0]["sha256"] == hashlib.sha256(TEXT_A.encode("utf-8")).hexdigest()
    assert archived[0].chars == len(TEXT_A)

    connector = FakeConnector(
        {
            "first query": [SOURCE_A],
            "second query": [duplicate, SourceRecord("https://example.test/b", "B", TEXT_B)],
        }
    )
    result = DeepResearchLoop(connector).run(
        "dedupe?", subquestions=["first query", "second query"]
    )
    assert [s["url"] for s in result["archived_sources"]] == [
        SOURCE_A.url,
        "https://example.test/b",
    ]


def test_unknown_subquestion_yields_no_records_gracefully() -> None:
    connector = FakeConnector({"known": [SOURCE_A]})
    assert connector.search("never-seen", 5) == []

    result = DeepResearchLoop(connector).run(
        "unknown question", subquestions=["never-seen"]
    )

    assert result["archived_sources"] == []
    assert result["evidence_map"] is None
    assert result["verify_report"] is None
    assert result["status"] == "awaiting_synthesis"


def test_unknown_subquestion_with_synthesizer_returning_empty_map() -> None:
    def empty_synthesizer(prompt, records):
        assert records == []
        return json.dumps(
            {"explanations": [], "evidence_items": [], "cross_document_conflicts": [], "gaps": []}
        )

    connector = FakeConnector({"known": [SOURCE_A]})
    result = DeepResearchLoop(connector, empty_synthesizer).run(
        "unknown question", subquestions=["never-seen"]
    )
    assert result["archived_sources"] == []
    assert result["evidence_map"]["evidence_items"] == []
    assert result["verify_report"]["passed"] is True


def test_missing_synthesizer_awaits_synthesis_and_never_fabricates() -> None:
    connector = FakeConnector({"offline archive": [SOURCE_A]})
    result = DeepResearchLoop(connector).run("offline archive")

    assert result["status"] == "awaiting_synthesis"
    assert result["evidence_map"] is None
    assert result["verify_report"] is None
    assert len(result["archived_sources"]) == 1


def test_decompose_defaults_to_the_question_itself() -> None:
    connector = FakeConnector({"offline archive": [SOURCE_A]})
    result = DeepResearchLoop(connector).run("offline archive")

    assert result["subquestions"] == ["offline archive"]
    assert connector.queries == ["offline archive"]


def test_fake_connector_respects_max_results() -> None:
    records = [
        SourceRecord(f"https://example.test/{i}", f"Title {i}", f"Unique body text {i}.")
        for i in range(3)
    ]
    connector = FakeConnector({"q": records})
    assert len(connector.search("q", 2)) == 2
    assert len(connector.search("q", 5)) == 3
    assert len(connector.search("q")) == 3


def test_corpus_records_built_in_memory_with_unknown_licence() -> None:
    records = build_corpus_records(archive_sources([SOURCE_A]))
    assert len(records) == 1
    record = records[0]
    assert record.record_id == "rec-0"
    assert record.paper_id == paper_id_for_url(SOURCE_A.url)
    assert record.paper_id.startswith("src-")
    assert record.section == "abstract"
    # Honest placeholder: retrieved web text carries no asserted licence.
    # Records are built directly, bypassing load_corpus file validation.
    assert record.licence == "UNKNOWN"
    assert record.text == TEXT_A


def test_unparseable_syntheses_fails_gracefully_without_fabricating() -> None:
    connector = FakeConnector({"offline archive": [SOURCE_A]})
    result = DeepResearchLoop(connector, lambda prompt, records: "not json").run(
        "offline archive"
    )
    assert result["status"] == "synthesis_failed"
    assert result["evidence_map"] is None
    assert result["verify_report"] is None
    assert "error" in result
    assert len(result["archived_sources"]) == 1


def test_invented_quote_is_dropped_by_the_verifier() -> None:
    def inventing_synthesizer(prompt, records):
        first = records[0]
        return json.dumps(
            {
                "explanations": [{"explanation_id": "exp-1", "label": "x", "rationale": "y"}],
                "evidence_items": [
                    {
                        "evidence_id": "ev-1",
                        "explanation_id": "exp-1",
                        "stance": "supports",
                        "paper_id": first.paper_id,
                        "record_id": first.record_id,
                        "section": "abstract",
                        "quote": "This sentence was never in the archived source at all.",
                        "claim_supported": "Invented.",
                    }
                ],
                "cross_document_conflicts": [],
            }
        )

    connector = FakeConnector({"offline archive": [SOURCE_A]})
    result = DeepResearchLoop(connector, inventing_synthesizer).run("offline archive")
    assert result["verify_report"]["dropped"] == 1
    assert result["verify_report"]["kept"] == 0
    assert result["evidence_map"]["evidence_items"] == []
