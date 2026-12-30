"""Tests for the simulation-only molecule pipeline interface.

RDKit is optional: this environment has no ``rdkit`` package
(``python3 -c 'import rdkit'`` -> ModuleNotFoundError), so the
RdkitBackend behaviour tests skip cleanly via ``importorskip`` and
every other test must pass with FakeBackend alone.
"""

from __future__ import annotations

import importlib.util
import random
from dataclasses import FrozenInstanceError

import pytest

from dirgha_science.labs.molecules import (
    RDKitBackend,
    FakeBackend,
    MoleculeBackend,
    MoleculeCandidate,
    RdkitBackend,
    rank_candidates,
)

CANDIDATES = [
    MoleculeCandidate(smiles="CCO", name="ethanol"),
    MoleculeCandidate(smiles="CCN", name="ethylamine"),
    MoleculeCandidate(smiles="O=C(O)c1ccccc1", name="benzoic-acid"),
    MoleculeCandidate(smiles="c1ccccc1", name="benzene"),
    MoleculeCandidate(smiles="CC(=O)O", name="acetic-acid"),
]


# --- MoleculeCandidate --------------------------------------------------------


def test_candidate_positional_and_keyword_construction():
    by_position = MoleculeCandidate("CCO", "ethanol")
    by_keyword = MoleculeCandidate(smiles="CCO", name="ethanol")
    reversed_keyword = MoleculeCandidate(name="ethanol", smiles="CCO")
    assert by_position == by_keyword == reversed_keyword
    assert by_position.smiles == "CCO"
    assert by_position.name == "ethanol"
    assert hash(by_position) == hash(by_keyword)


def test_candidate_name_defaults_to_empty():
    candidate = MoleculeCandidate("CCO")
    assert candidate.name == ""


def test_candidate_smiles_is_stripped():
    assert MoleculeCandidate("  CCO  ", "ethanol").smiles == "CCO"


@pytest.mark.parametrize("bad_smiles", ["", "   ", None, 123, b"CCO"])
def test_candidate_blank_or_non_string_smiles_rejected(bad_smiles):
    with pytest.raises(ValueError):
        MoleculeCandidate(smiles=bad_smiles, name="x")


def test_candidate_non_string_name_rejected():
    with pytest.raises(ValueError):
        MoleculeCandidate(smiles="CCO", name=42)  # type: ignore[arg-type]


def test_candidate_is_frozen():
    candidate = MoleculeCandidate("CCO", "ethanol")
    with pytest.raises(FrozenInstanceError):
        candidate.smiles = "CCN"  # type: ignore[misc]


def test_candidate_does_not_judge_smiles_itself():
    # Garbage SMILES can be carried as data; validate() is the backend's job.
    candidate = MoleculeCandidate("not a smiles!!", "junk")
    assert FakeBackend().validate(candidate.smiles) is False


# --- FakeBackend.validate ------------------------------------------------------


@pytest.mark.parametrize(
    "smiles",
    [
        "CCO",
        "C",
        "c1ccccc1",
        "O=C(O)c1ccccc1",
        "CC(=O)O",
        "C1=CC=CC=C1",
        "[Na+].[Cl-]",
        "CC#N",
        "  CCO  ",  # surrounding whitespace is stripped, not fatal
    ],
)
def test_fake_validate_accepts_ordinary_smiles(smiles):
    assert FakeBackend().validate(smiles) is True


@pytest.mark.parametrize(
    "smiles",
    [
        "",
        "   ",
        "C C",  # internal whitespace
        "C\tC",
        "(C",  # unbalanced parens
        "C)",
        "[C",  # unbalanced brackets
        "C]",
        "C!",  # character outside the SMILES-ish set
        "C,C",
        "123",  # no letter at all
        "...",
        ".CCO",  # leading dot: empty component
        "CCO.",  # trailing dot
        "C..C",  # empty dot-separated component
        "()",
        "C()C",  # empty paren pair
        "[]",
    ],
)
def test_fake_validate_rejects_garbage(smiles):
    assert FakeBackend().validate(smiles) is False


@pytest.mark.parametrize("smiles", [None, 123, b"CCO", ["CCO"]])
def test_fake_validate_rejects_non_strings(smiles):
    assert FakeBackend().validate(smiles) is False


def test_fake_validate_is_documented_as_fake_not_chemistry():
    # Chemically wrong but fake-sane strings pass the fake check;
    # that limitation is the documented contract, not a bug.
    assert FakeBackend().validate("XYZ") is True
    assert "No chemistry" in FakeBackend.__doc__


# --- FakeBackend.fingerprints ---------------------------------------------------


def test_fake_fingerprints_deterministic_and_shaped():
    backend = FakeBackend()
    first = backend.fingerprints("CCO")
    second = FakeBackend().fingerprints("CCO")
    assert first == second
    assert isinstance(first, list)
    assert len(first) == 16
    assert all(isinstance(value, int) and 0 <= value <= 255 for value in first)


def test_fake_fingerprints_differ_for_different_smiles():
    backend = FakeBackend()
    vectors = {tuple(backend.fingerprints(c.smiles)) for c in CANDIDATES}
    assert len(vectors) == len(CANDIDATES)


def test_fake_fingerprints_strip_surrounding_whitespace():
    backend = FakeBackend()
    assert backend.fingerprints("  CCO ") == backend.fingerprints("CCO")


def test_fake_fingerprints_returns_a_fresh_list_each_call():
    backend = FakeBackend()
    mutated = backend.fingerprints("CCO")
    mutated.append(999)
    assert backend.fingerprints("CCO")[-1] != 999
    assert len(backend.fingerprints("CCO")) == 16


@pytest.mark.parametrize("bad", ["", "  ", "(C", "C C", None])
def test_fake_fingerprints_fail_closed_on_invalid(bad):
    with pytest.raises(ValueError):
        FakeBackend().fingerprints(bad)  # type: ignore[arg-type]


def test_fake_fingerprint_size_is_configurable():
    assert len(FakeBackend(fingerprint_size=8).fingerprints("CCO")) == 8
    # Above one SHA-256 block (32 bytes): deterministic counter extension.
    big = FakeBackend(fingerprint_size=40)
    assert len(big.fingerprints("CCO")) == 40
    assert big.fingerprints("CCO") == FakeBackend(fingerprint_size=40).fingerprints("CCO")
    # The first 16 bytes agree with the default-size fingerprint.
    assert big.fingerprints("CCO")[:16] == FakeBackend().fingerprints("CCO")


@pytest.mark.parametrize("size", [0, -1, "16", None, True])
def test_fake_fingerprint_size_must_be_positive_int(size):
    with pytest.raises(ValueError):
        FakeBackend(fingerprint_size=size)  # type: ignore[arg-type]


def test_fake_backend_conforms_to_protocol():
    assert isinstance(FakeBackend(), MoleculeBackend)


# --- rank_candidates --------------------------------------------------------------


def test_rank_returns_all_candidates_without_mutating_input():
    original = list(CANDIDATES)
    ranked = rank_candidates(original, backend=FakeBackend(), seed=0)
    assert original == CANDIDATES  # input untouched
    assert len(ranked) == len(CANDIDATES)
    assert set(ranked) == set(CANDIDATES)
    assert isinstance(ranked, list)


def test_rank_is_deterministic_for_same_seed():
    first = rank_candidates(CANDIDATES, seed=7)
    second = rank_candidates(list(reversed(CANDIDATES)), seed=7)
    assert first == second
    assert rank_candidates(CANDIDATES, FakeBackend(), 7) == first


def test_rank_is_input_order_independent():
    shuffled = list(CANDIDATES)
    random.Random(20261214).shuffle(shuffled)
    assert rank_candidates(shuffled, seed=3) == rank_candidates(CANDIDATES, seed=3)


def test_rank_default_seed_and_bare_seed_argument_agree():
    assert rank_candidates(CANDIDATES) == rank_candidates(CANDIDATES, seed=0)
    assert rank_candidates(CANDIDATES, 0) == rank_candidates(CANDIDATES, seed=0)
    with pytest.raises(TypeError):
        rank_candidates(CANDIDATES, 1, seed=2)


def test_rank_seed_changes_key_derivation():
    # Same candidates, different seeds: each ranking is still a full
    # permutation, and at least one of several seeds must reorder
    # (5 candidates -> 120 orders; identical orders for all seeds
    # would mean the seed is being ignored).
    orders = {
        tuple(c.name for c in rank_candidates(CANDIDATES, seed=seed))
        for seed in range(8)
    }
    assert len(orders) > 1
    for order in orders:
        assert set(order) == {c.name for c in CANDIDATES}


def test_rank_tie_breaks_by_smiles_then_name():
    # Identical SMILES -> identical fingerprint -> identical rank hash;
    # the (smiles, name) tie-break must make the order total and
    # input-order independent.
    dupes = [
        MoleculeCandidate("CCO", "zeta"),
        MoleculeCandidate("CCO", "alpha"),
        MoleculeCandidate("CCO", "mu"),
    ]
    ranked = rank_candidates(dupes, seed=0)
    assert [c.name for c in ranked] == ["alpha", "mu", "zeta"]
    assert rank_candidates(list(reversed(dupes)), seed=0) == ranked


def test_rank_empty_and_singleton():
    assert rank_candidates([], seed=0) == []
    only = MoleculeCandidate("CCO", "ethanol")
    assert rank_candidates([only], seed=99) == [only]


def test_rank_uses_the_given_backend():
    class ConstantBackend:
        """Duck-typed backend: every fingerprint identical."""

        def validate(self, smiles: str) -> bool:
            return True

        def fingerprints(self, smiles: str) -> list[int]:
            return [0, 0, 0]

    assert isinstance(ConstantBackend(), MoleculeBackend)
    ranked = rank_candidates(CANDIDATES, backend=ConstantBackend(), seed=0)
    # All rank hashes collide, so order falls back to (smiles, name).
    expected = sorted(CANDIDATES, key=lambda c: (c.smiles, c.name))
    assert ranked == expected


def test_rank_fails_closed_on_invalid_smiles():
    junk = CANDIDATES + [MoleculeCandidate("(((", "junk")]
    with pytest.raises(ValueError):
        rank_candidates(junk, backend=FakeBackend(), seed=0)


# --- RdkitBackend (optional, lazy) ----------------------------------------------


def test_rdkit_backend_class_exists_without_rdkit_installed():
    # The class is defined unconditionally; only instantiation needs RDKit.
    assert RdkitBackend is RDKitBackend


def test_rdkit_backend_without_rdkit_raises_named_import_error():
    if importlib.util.find_spec("rdkit") is not None:
        pytest.skip("rdkit is installed; lazy-import failure path does not apply")
    with pytest.raises(ImportError, match="rdkit"):
        RdkitBackend()


def test_rdkit_backend_real_behaviour():
    pytest.importorskip("rdkit")
    backend = RdkitBackend()
    assert isinstance(backend, MoleculeBackend)
    assert backend.validate("CCO") is True
    assert backend.validate("not-a-smiles") is False
    assert backend.validate("") is False
    vector = backend.fingerprints("CCO")
    assert len(vector) == 128
    assert set(vector) <= {0, 1}
    assert vector == backend.fingerprints("CCO")  # deterministic
    assert vector != backend.fingerprints("CCN")
    with pytest.raises(ValueError):
        backend.fingerprints("not-a-smiles")
    ranked = rank_candidates(CANDIDATES, backend=backend, seed=0)
    assert set(ranked) == set(CANDIDATES)
