"""The dossier fixture must be provably fictional and identifier-free."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from dirgha_science.labs.contextdesk.dossier import (
    DossierError,
    find_identifier_hits,
    load_dossier,
    validate_dossier,
)

REPO_ROOT = Path(__file__).resolve().parent
DOSSIER = REPO_ROOT / "fixtures" / "dossier" / "composite-001.json"
PLANTED = REPO_ROOT / "fixtures" / "planted-conflicts.json"


def load_fixture() -> dict:
    return load_dossier(DOSSIER)


def all_dossier_text(dossier: dict) -> str:
    return json.dumps(dossier)


def test_fixture_is_valid_and_fictional() -> None:
    dossier = load_fixture()
    validate_dossier(dossier)
    assert dossier["fictional"] is True
    assert dossier["composite"] is True
    assert dossier["no_real_person"] is True
    assert "FICTIONAL COMPOSITE" in dossier["_disclaimer"]
    assert len(dossier["documents"]) == 6


def test_fixture_has_no_identifier_hits() -> None:
    assert find_identifier_hits(load_fixture()) == []


def test_missing_fictional_flag_fails() -> None:
    dossier = copy.deepcopy(load_fixture())
    del dossier["fictional"]
    with pytest.raises(DossierError, match="fictional"):
        validate_dossier(dossier)


def test_email_fails() -> None:
    dossier = copy.deepcopy(load_fixture())
    dossier["documents"][0]["text"] += " Contact " + "demo.person" + "@" + "example.org" + "."
    with pytest.raises(DossierError, match="email"):
        validate_dossier(dossier)


def test_phone_fails() -> None:
    dossier = copy.deepcopy(load_fixture())
    dossier["documents"][0]["text"] += " Call " + "98765" + "43210" + " for follow-up."
    with pytest.raises(DossierError, match="phone"):
        validate_dossier(dossier)


def test_aadhaar_like_fails() -> None:
    dossier = copy.deepcopy(load_fixture())
    dossier["documents"][0]["text"] += (
        " Identifier " + "1234 " + "5678 " + "9012" + " on the old card."
    )
    with pytest.raises(DossierError, match="aadhaar"):
        validate_dossier(dossier)


def test_non_null_contact_fails() -> None:
    dossier = copy.deepcopy(load_fixture())
    dossier["demographics"]["contact"] = "clinic desk"
    with pytest.raises(DossierError, match="contact must be null"):
        validate_dossier(dossier)


def test_all_seven_planted_conflicts_are_present_in_the_dossier() -> None:
    dossier = load_fixture()
    planted = json.loads(PLANTED.read_text(encoding="utf-8"))
    conflicts = planted["dossier_conflicts"]
    assert [conflict["id"] for conflict in conflicts] == [f"D{i}" for i in range(1, 8)]
    text = all_dossier_text(dossier)
    for conflict in conflicts:
        for value in conflict["expected_values"]:
            assert value in text, f"{conflict['id']} value missing from dossier: {value}"
    assert dossier["data_quality"]["planted_conflict_ids"] == [f"D{i}" for i in range(1, 8)]
