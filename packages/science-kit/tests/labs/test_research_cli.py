"""The `research` verb: fan-out dedupe, OpenAlex abstracts, honest deferral, verify.

Everything here runs offline. The live connectors are never called: the
OpenAlex parser is exercised against a canned payload, and every loop test
injects a ``FakeConnector`` or a ``MultiConnector`` of fakes.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

from dirgha_science import cli
from dirgha_science.labs import research_cli
from dirgha_science.labs.connectors import (
    ConnectorError,
    OpenAlexConnector,
    reconstruct_abstract,
)
from dirgha_science.labs.contextdesk.schemas import (
    EVIDENCE_MAP_SCHEMA,
    core_evidence_map_schema,
    schema_errors,
    validate_core_evidence_map,
)
from dirgha_science.labs.deepresearch import (
    FakeConnector,
    MultiConnector,
    SourceRecord,
    identity_key,
)

# The clinical schema was split into schemas_core + schemas_clinical. This is
# the canonical fingerprint of the pre-split schema: if a future edit changes
# the clinical contract by one character, this test fails and says so.
PRE_SPLIT_SCHEMA_SHA256 = "589f096e7ade38cd3aa45e893dac9898d73f03f2e566b6d880c7b8728e8cd648"

TEXT_A = (
    "Offline archives preserve source text exactly as retrieved, so a later "
    "quote can be checked verbatim against the archived bytes."
)
TEXT_B = (
    "Duplicate retrieval of the same page must not create a second corpus "
    "record, because dedupe is by content hash."
)
VERBATIM_QUOTE = "Offline archives preserve source text exactly as retrieved"
# A verbatim core plus a tail that is not in the record: the verifier trims the
# tail and keeps the span, which is what "corrected" means.
DRIFTED_QUOTE = TEXT_A + " tail extra text"
INVENTED_QUOTE = "This sentence never appeared in any retrieved source at all, it is invented."

SOURCE_A = SourceRecord(
    url="https://example.test/archive",
    title="Archive notes",
    text=TEXT_A,
    doi="https://doi.org/10.1234/ABC.5678",
    year="2024",
    authors=("Smith AB", "Jones CD"),
)
SOURCE_B = SourceRecord(
    url="https://example.test/duplicate",
    title="Archive notes (duplicate copy)",
    text=TEXT_B,
    doi="10.1234/abc.5678",
    year="2024",
    authors=("Smith A",),
)


class FakeResponse:
    """Minimal ``urlopen`` response: status + read()/close()/getcode()."""

    def __init__(self, body: bytes, status: int = 200) -> None:
        self._body = body
        self.status = status
        self.code = status

    def read(self) -> bytes:
        return self._body

    def getcode(self) -> int:
        return self.status

    def close(self) -> None:
        pass


def install_fake_urlopen(monkeypatch, body, *, status: int = 200) -> None:
    def fake_urlopen(request, timeout=None):
        return FakeResponse(body.encode("utf-8") if isinstance(body, str) else body, status=status)

    monkeypatch.setattr("dirgha_science.labs.connectors.urlopen", fake_urlopen)


class FailingConnector:
    name = "failing"

    def search(self, query, max_results=5):
        raise ConnectorError("upstream is down", status=503)


def citing_synthesizer(prompt, records):
    """Cite the first record three ways: verbatim, drifted, invented."""

    record = records[0]
    return json.dumps(
        {
            "explanations": [
                {
                    "explanation_id": "exp-1",
                    "label": "Archived text can be re-checked",
                    "rationale": "The archived bytes are the bytes a quote is checked against.",
                }
            ],
            "evidence_items": [
                {
                    "evidence_id": "ev-1",
                    "explanation_id": "exp-1",
                    "stance": "supports",
                    "paper_id": record.paper_id,
                    "record_id": record.record_id,
                    "section": "abstract",
                    "quote": VERBATIM_QUOTE,
                    "claim_supported": "The archive preserves wording.",
                },
                {
                    "evidence_id": "ev-2",
                    "explanation_id": "exp-1",
                    "stance": "supports",
                    "paper_id": record.paper_id,
                    "record_id": record.record_id,
                    "section": "abstract",
                    "quote": DRIFTED_QUOTE,
                    "claim_supported": "The archive preserves wording, with a drifted tail.",
                },
                {
                    "evidence_id": "ev-3",
                    "explanation_id": "exp-1",
                    "stance": "supports",
                    "paper_id": record.paper_id,
                    "record_id": record.record_id,
                    "section": "abstract",
                    "quote": INVENTED_QUOTE,
                    "claim_supported": "A claim no retrieved source makes.",
                },
            ],
            "cross_document_conflicts": [],
            "gaps": [],
        }
    )


# --------------------------------------------------------------------------
# Schema split: the clinical contract is unchanged, the core contract is real
# --------------------------------------------------------------------------


def test_clinical_schema_id_and_values_are_unchanged_by_the_split() -> None:
    blob = json.dumps(EVIDENCE_MAP_SCHEMA, sort_keys=True, separators=(",", ":")).encode()
    assert EVIDENCE_MAP_SCHEMA["$id"] == "urn:contextdesk:evidence-map:0.1"
    assert hashlib.sha256(blob).hexdigest() == PRE_SPLIT_SCHEMA_SHA256


def test_core_schema_accepts_a_research_map_the_clinical_schema_rejects() -> None:
    research_map = {
        "explanations": [
            {"explanation_id": "exp-1", "label": "label", "rationale": "why"}
        ],
        "evidence_items": [],
        "cross_document_conflicts": [],
        "gaps": [],
    }
    validate_core_evidence_map(research_map)
    assert schema_errors(research_map, core_evidence_map_schema()) == []
    # The clinical schema demands a dossier, clinician questions and graded
    # explanations; a generic research map has none of them.
    assert schema_errors(research_map) != []


def test_core_schema_still_rejects_a_missing_section() -> None:
    incomplete = {"explanations": [], "evidence_items": [], "gaps": []}
    errors = schema_errors(incomplete, core_evidence_map_schema())
    assert any("cross_document_conflicts" in error for error in errors)


# --------------------------------------------------------------------------
# Fan-out: identity dedupe with provenance
# --------------------------------------------------------------------------


def test_doi_dedupe_collapses_across_connectors_and_keeps_both_provenances() -> None:
    multi = MultiConnector(
        [
            ("europepmc", FakeConnector({"q": [SOURCE_A]})),
            ("openalex", FakeConnector({"q": [SOURCE_B]})),
        ]
    )

    hits = multi.search("q", 5)

    assert len(hits) == 1
    merged = hits[0]
    # The DOI matched across two different resolver spellings, so the records
    # merged; the first connector's record survives verbatim.
    assert merged.url == SOURCE_A.url
    assert merged.text == TEXT_A
    assert merged.sources == ("europepmc", "openalex")
    assert multi.stats["duplicates_collapsed"] == 1
    assert multi.stats["returned"] == 2
    assert multi.stats["unique"] == 1


def test_different_dois_stay_separate() -> None:
    other = SourceRecord(
        url="https://example.test/other",
        title="A different paper",
        text=TEXT_B,
        doi="10.1234/other",
        year="2024",
        authors=("Smith AB",),
    )
    multi = MultiConnector(
        [
            ("one", FakeConnector({"q": [SOURCE_A]})),
            ("two", FakeConnector({"q": [other]})),
        ]
    )

    hits = multi.search("q", 5)

    assert len(hits) == 2
    assert [hit.sources for hit in hits] == [("one",), ("two",)]


def test_without_a_doi_the_bibliographic_tuple_decides() -> None:
    no_doi_a = SourceRecord(url="a", title="Same  Title", text=TEXT_A, year="2023", authors=("Lovelace A",))
    no_doi_b = SourceRecord(url="b", title="same title", text=TEXT_B, year="2023", authors=("lovelace a",))
    later = SourceRecord(url="c", title="same title", text=TEXT_B, year="2024", authors=("lovelace a",))

    assert identity_key(no_doi_a) == identity_key(no_doi_b)
    assert identity_key(no_doi_a) != identity_key(later)

    multi = MultiConnector(
        [
            ("one", FakeConnector({"q": [no_doi_a, later]})),
            ("two", FakeConnector({"q": [no_doi_b]})),
        ]
    )
    hits = multi.search("q", 5)

    assert len(hits) == 2
    assert hits[0].sources == ("one", "two")
    assert hits[1].sources == ("one",)


def test_a_failing_connector_is_recorded_and_does_not_abort_the_fan_out() -> None:
    multi = MultiConnector(
        [("failing", FailingConnector()), ("working", FakeConnector({"q": [SOURCE_A]}))]
    )

    hits = multi.search("q", 5)

    assert [hit.url for hit in hits] == [SOURCE_A.url]
    assert multi.errors == [
        {"connector": "failing", "error": "ConnectorError: upstream is down", "status": 503}
    ]


def test_duplicate_connector_names_are_refused() -> None:
    with pytest.raises(ValueError, match="duplicate connector name"):
        MultiConnector([("same", FakeConnector({})), ("same", FakeConnector({}))])


# --------------------------------------------------------------------------
# OpenAlex: inverted-index abstracts
# --------------------------------------------------------------------------


def test_reconstruct_abstract_orders_words_by_position() -> None:
    index = {
        "world": [3],
        "Hello": [0],
        "brave": [2],
        "new": [1],
    }
    assert reconstruct_abstract(index) == "Hello new brave world"


def test_reconstruct_abstract_rejects_a_malformed_index() -> None:
    with pytest.raises(ConnectorError, match="non-empty object"):
        reconstruct_abstract({})
    with pytest.raises(ConnectorError, match="not a list"):
        reconstruct_abstract({"word": 3})
    with pytest.raises(ConnectorError, match="are empty"):
        reconstruct_abstract({"word": []})
    with pytest.raises(ConnectorError, match="non-negative integer"):
        reconstruct_abstract({"word": ["0"]})
    with pytest.raises(ConnectorError, match="claimed by both"):
        reconstruct_abstract({"one": [0], "two": [0]})
    # A hole in the positions would silently drop a word, so it fails instead.
    with pytest.raises(ConnectorError, match="missing"):
        reconstruct_abstract({"one": [0], "three": [2]})


OPENALEX_BODY = json.dumps(
    {
        "results": [
            {
                "id": "https://openalex.org/W1",
                "doi": "https://doi.org/10.5555/OPENALEX.1",
                "display_name": "An OpenAlex work",
                "publication_year": 2021,
                "authorships": [
                    {"author": {"display_name": "Ada Lovelace"}},
                    {"author": {"display_name": "Alan Turing"}},
                ],
                "primary_location": {"landing_page_url": "https://example.test/openalex-one"},
                "abstract_inverted_index": {
                    "Abstracts": [0],
                    "arrive": [1],
                    "inverted.": [2],
                },
            },
            {
                "id": "https://openalex.org/W2",
                "display_name": "A work with no abstract",
                "abstract_inverted_index": None,
            },
        ]
    }
)


def test_openalex_connector_rebuilds_the_abstract_and_identity_fields(monkeypatch) -> None:
    install_fake_urlopen(monkeypatch, OPENALEX_BODY)

    records = OpenAlexConnector().search("inverted index", max_results=5)

    assert len(records) == 1  # the abstract-less work is skipped, like other connectors
    record = records[0]
    assert record.text == "Abstracts arrive inverted."
    assert "abstract_inverted_index" not in record.text
    assert record.title == "An OpenAlex work"
    assert record.url == "https://example.test/openalex-one"
    assert record.doi == "https://doi.org/10.5555/OPENALEX.1"
    assert record.year == "2021"
    assert record.authors == ("Ada Lovelace", "Alan Turing")


def test_openalex_connector_fails_loudly_on_a_malformed_index(monkeypatch) -> None:
    body = json.dumps(
        {
            "results": [
                {
                    "id": "https://openalex.org/W3",
                    "display_name": "Broken abstract",
                    "abstract_inverted_index": {"one": [0], "three": [2]},
                }
            ]
        }
    )
    install_fake_urlopen(monkeypatch, body)

    with pytest.raises(ConnectorError, match="missing"):
        OpenAlexConnector().search("broken", max_results=5)


def test_openalex_query_asks_for_the_requested_page_size(monkeypatch) -> None:
    captured: list[str] = []

    def fake_urlopen(request, timeout=None):
        captured.append(getattr(request, "full_url", str(request)))
        return FakeResponse(OPENALEX_BODY.encode("utf-8"))

    monkeypatch.setattr("dirgha_science.labs.connectors.urlopen", fake_urlopen)

    OpenAlexConnector(mailto="research@example.test").search("query text", max_results=3)

    assert "/works?" in captured[0]
    assert "per-page=3" in captured[0]
    assert "mailto=research%40example.test" in captured[0]


# --------------------------------------------------------------------------
# The verb: deferral is recorded, verification is reported, exit codes say which
# --------------------------------------------------------------------------


def test_deferred_run_records_awaiting_synthesis_and_writes_the_prompt(tmp_path) -> None:
    multi = MultiConnector([("fake", FakeConnector({"q": [SOURCE_A]}))])

    payload = research_cli.run_research("q", connector=multi, out=tmp_path)

    assert payload["status"] == "awaiting_synthesis"
    assert payload["evidence_map"] is None
    assert payload["verify_report"] is None
    assert payload["summary"]["kept"] == 0
    assert "next_step" in payload
    assert research_cli.exit_code_for(payload) == research_cli.EXIT_AWAITING_SYNTHESIS == 2

    run = json.loads((tmp_path / "run.json").read_text(encoding="utf-8"))
    assert run["status"] == "awaiting_synthesis"
    assert "prompt" not in run  # the prompt lives in prompt.md, not duplicated
    prompt = (tmp_path / "prompt.md").read_text(encoding="utf-8")
    assert TEXT_A in prompt
    assert not (tmp_path / "evidence-map.json").exists()


def test_synthesized_run_reports_kept_corrected_and_dropped(tmp_path) -> None:
    multi = MultiConnector([("fake", FakeConnector({"q": [SOURCE_A]}))])

    payload = research_cli.run_research(
        "q", connector=multi, synthesizer=citing_synthesizer, out=tmp_path
    )

    assert payload["status"] == "synthesized"
    assert payload["summary"] == {
        "sources_retrieved": 1,
        "sources_unique": 1,
        "duplicates_collapsed": 0,
        "connector_errors": 0,
        "evidence_items_in": 3,
        "kept": 1,
        "corrected": 1,
        "dropped": 1,
        "unresolved_after": 0,
    }
    # The invented quote is gone from the map, not merely flagged.
    assert [item["evidence_id"] for item in payload["evidence_map"]["evidence_items"]] == [
        "ev-1",
        "ev-2",
    ]
    dropped = [v for v in payload["verify_report"]["verdicts"] if v["evidence_id"] == "ev-3"]
    assert dropped[0]["action"] == "dropped"
    assert dropped[0]["reason"] == "quote is not a verbatim span and no safe correction exists"
    assert payload["schema_errors"] == []
    assert research_cli.exit_code_for(payload) == research_cli.EXIT_OK == 0
    assert (tmp_path / "evidence-map.json").is_file()
    assert (tmp_path / "verify-report.json").is_file()


def test_run_payload_names_both_connectors_for_a_merged_source() -> None:
    multi = MultiConnector(
        [
            ("europepmc", FakeConnector({"q": [SOURCE_A]})),
            ("openalex", FakeConnector({"q": [SOURCE_B]})),
        ]
    )

    payload = research_cli.run_research("q", connector=multi)

    assert len(payload["archived_sources"]) == 1
    assert payload["archived_sources"][0]["sources"] == ["europepmc", "openalex"]
    assert payload["summary"]["duplicates_collapsed"] == 1


def test_cli_research_verb_defers_instead_of_claiming_success(tmp_path, capsys) -> None:
    # max-results 0 makes the live connector return [] without a request.
    code = cli.main(
        [
            "research",
            "offline question",
            "--connector",
            "europepmc",
            "--max-results",
            "0",
            "--out",
            str(tmp_path),
        ]
    )

    assert code == 2
    printed = json.loads(capsys.readouterr().out)
    assert printed["status"] == "awaiting_synthesis"
    assert printed["exit_code"] == 2
    assert (tmp_path / "prompt.md").is_file()


def test_cli_research_rejects_two_synthesis_sources(tmp_path, capsys) -> None:
    code = research_cli.main(
        [
            "q",
            "--connector",
            "arxiv",
            "--synthesis-json",
            str(tmp_path / "missing.json"),
            "--synth-cmd",
            "cat",
            "--out",
            str(tmp_path),
        ]
    )

    assert code == research_cli.EXIT_INPUT == 1
    assert "only one of" in capsys.readouterr().out


def test_cli_research_rejects_an_unreadable_synthesis_file(tmp_path, capsys) -> None:
    code = research_cli.main(
        [
            "q",
            "--connector",
            "arxiv",
            "--synthesis-json",
            str(tmp_path / "missing.json"),
            "--out",
            str(tmp_path),
        ]
    )

    assert code == research_cli.EXIT_INPUT == 1
    assert "cannot read" in capsys.readouterr().out


def test_unknown_connector_name_is_refused() -> None:
    with pytest.raises(ValueError, match="unknown connector"):
        research_cli.build_connectors(["semantic-scholar"])


def test_default_connector_set_is_the_live_fan_out() -> None:
    assert research_cli.DEFAULT_CONNECTORS == ("europepmc", "arxiv", "openalex")


def test_synth_cmd_receives_the_prompt_on_stdin() -> None:
    import sys

    synth = research_cli._command_synthesizer(
        f'{sys.executable} -c "import sys; print(sys.stdin.read().count(chr(10)))"', 30
    )

    assert synth("a\nb\nc\n", []) == "3\n"


def test_a_failing_connector_shows_up_in_the_run_summary() -> None:
    multi = MultiConnector(
        [("failing", FailingConnector()), ("working", FakeConnector({"q": [SOURCE_A]}))]
    )

    payload = research_cli.run_research("q", connector=multi)

    assert payload["summary"]["connector_errors"] == 1
    assert payload["collection"]["errors"][0]["status"] == 503
    assert payload["summary"]["sources_unique"] == 1


def test_repo_root_fixture_example_still_validates_after_the_split() -> None:
    example = json.loads(
        (Path(__file__).parent / "fixtures" / "responses" / "evidence-map.example.json").read_text(
            encoding="utf-8"
        )
    )
    assert schema_errors(example) == []
