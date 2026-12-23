"""Molecular / computational synthesis pipeline interface (simulation-only).

Pipeline 2 in ``docs/ARCHITECTURE.md``: molecule design/simulation jobs
through the same sandbox contract as the other pipelines, simulation-only
with instrument interfaces (no wet-lab execution, no clinical claim).

Adapter shape follows ``docs/reference-notes/pylabrobot-opentrons.md``:
the core depends only on the vendor-neutral :class:`MoleculeBackend`
protocol; concrete backends sit behind it and vendor types never leak
up. :class:`FakeBackend` is the offline/simulation backend used today
(the ``SimAdapter`` analogue); :class:`RdkitBackend` is the real
chemistry backend, loaded lazily so importing this module never
requires RDKit.

``FakeBackend`` honesty note: its "fingerprints" are NOT chemical
fingerprints. They are the first bytes of a SHA-256 hash of the SMILES
string -- deterministic, but carrying no substructure information.
They exist only so simulation fixtures and ranking can run offline and
reproducibly. Never present them as molecular descriptors.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from typing import Iterable, Protocol, runtime_checkable

__all__ = [
    "FakeBackend",
    "MoleculeBackend",
    "MoleculeCandidate",
    "RDKitBackend",
    "RdkitBackend",
    "rank_candidates",
]


@dataclass(frozen=True, slots=True)
class MoleculeCandidate:
    """One molecule design candidate: a SMILES string and a display name.

    ``smiles`` is required and must be a non-blank string (surrounding
    whitespace is stripped); ``name`` defaults to ``""``. Whether the
    SMILES is chemically/syntactically acceptable is *not* judged here
    -- that is the backend's job (``MoleculeBackend.validate``).
    """

    smiles: str
    name: str = ""

    def __post_init__(self) -> None:
        if not isinstance(self.smiles, str) or not self.smiles.strip():
            raise ValueError(f"smiles must be a non-empty string, got {self.smiles!r}")
        if not isinstance(self.name, str):
            raise ValueError(f"name must be a string, got {self.name!r}")
        object.__setattr__(self, "smiles", self.smiles.strip())


@runtime_checkable
class MoleculeBackend(Protocol):
    """Vendor-neutral molecule backend. Core code imports only this.

    Implementations must be deterministic for a given input: the same
    SMILES always validates the same way and always yields the same
    fingerprint, across calls, processes and input orderings.
    """

    def validate(self, smiles: str) -> bool:
        """True iff ``smiles`` is acceptable to this backend."""
        ...

    def fingerprints(self, smiles: str) -> list[int]:
        """Deterministic fingerprint vector for ``smiles`` as ``list[int]``."""
        ...


# Characters a fake-SMILES string may contain: element letters, digits
# (ring closures / isotopes), and SMILES punctuation. Anything else
# (whitespace, ``!``, ``,``, ``;`` ...) fails the fake sanity check.
_ALLOWED_CHARS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
    "[]()=#-+\\/%.:@~*"
)


def _fake_smiles_sane(smiles: object) -> bool:
    """FakeBackend sanity rules -- deliberately NOT chemistry.

    A string passes iff, after stripping surrounding whitespace:

    1. it is a non-empty ``str``;
    2. it contains no whitespace or control characters;
    3. every character is in the SMILES-ish allowed set above;
    4. parentheses and brackets are balanced and never go negative,
       with no empty ``()`` or ``[]`` pair;
    5. it does not start/end with ``.`` and contains no ``..``
       (no empty dot-separated component);
    6. it contains at least one ASCII letter.

    These rules reject obvious garbage (``""``, ``"C C"``, ``"((C"``,
    ``"123"``) and accept ordinary SMILES spellings (``"CCO"``,
    ``"c1ccccc1"``, ``"[Na+].[Cl-]"``). They do NOT check valence,
    aromaticity, ring-closure pairing-by-digit, or any real chemical
    validity -- use :class:`RdkitBackend` for that where RDKit exists.
    """

    if not isinstance(smiles, str):
        return False
    text = smiles.strip()
    if not text:
        return False
    if any(ch.isspace() or ord(ch) < 0x20 for ch in text):
        return False
    if any(ch not in _ALLOWED_CHARS for ch in text):
        return False
    if text.startswith(".") or text.endswith(".") or ".." in text:
        return False
    if "()" in text or "[]" in text:
        return False
    paren_depth = 0
    bracket_depth = 0
    for ch in text:
        if ch == "(":
            paren_depth += 1
        elif ch == ")":
            paren_depth -= 1
            if paren_depth < 0:
                return False
        elif ch == "[":
            bracket_depth += 1
        elif ch == "]":
            bracket_depth -= 1
            if bracket_depth < 0:
                return False
    if paren_depth != 0 or bracket_depth != 0:
        return False
    return any(ch.isascii() and ch.isalpha() for ch in text)


class FakeBackend:
    """Deterministic simulation-only backend. No chemistry, by design.

    ``validate`` applies only the documented fake sanity rules in
    :func:`_fake_smiles_sane`. ``fingerprints`` returns
    ``fingerprint_size`` ints (each 0-255): the leading bytes of
    ``sha256(smiles)``, extended with ``sha256(f"{smiles}:{counter}")``
    blocks if a size above 32 is requested. Same input -> same output,
    always; different SMILES -> (practically) different vectors.
    """

    # Also reachable as FakeBackend.validate_smiles(...) for callers that
    # do not want to instantiate; keep the protocol methods primary.
    validate_smiles = staticmethod(_fake_smiles_sane)

    def __init__(self, fingerprint_size: int = 16) -> None:
        if (
            isinstance(fingerprint_size, bool)
            or not isinstance(fingerprint_size, int)
            or fingerprint_size < 1
        ):
            raise ValueError(
                f"fingerprint_size must be a positive int, got {fingerprint_size!r}"
            )
        self.fingerprint_size = fingerprint_size

    def validate(self, smiles: str) -> bool:
        return _fake_smiles_sane(smiles)

    def fingerprints(self, smiles: str) -> list[int]:
        """Hash-based fake fingerprint; raises ``ValueError`` if invalid.

        Failing closed here means ``rank_candidates`` refuses to rank
        garbage instead of silently hashing it.
        """

        if not self.validate(smiles):
            raise ValueError(f"invalid SMILES (fake backend sanity check): {smiles!r}")
        normalized = smiles.strip()
        out: list[int] = []
        counter = 0
        while len(out) < self.fingerprint_size:
            material = normalized if counter == 0 else f"{normalized}:{counter}"
            out.extend(hashlib.sha256(material.encode("utf-8")).digest())
            counter += 1
        return out[: self.fingerprint_size]


class RdkitBackend:
    """Real RDKit backend, behind a lazy import.

    This class is always defined (so ``hasattr``/type references work
    without RDKit), but instantiating it raises ``ImportError`` naming
    ``rdkit`` when the package is absent. Importing
    ``spml_core.molecules`` itself never imports RDKit. Where RDKit is
    installed: ``validate`` is "RDKit parses the SMILES" and
    ``fingerprints`` is a 128-bit Morgan bit vector as ``list[int]``
    of 0/1 (radius 2, configurable).
    """

    def __init__(self, n_bits: int = 128, radius: int = 2) -> None:
        try:
            from rdkit import Chem
            from rdkit.Chem import AllChem
        except ImportError as exc:
            raise ImportError(
                "RdkitBackend requires the 'rdkit' package, which is not "
                "installed; use FakeBackend for simulation-only runs "
                "without it (pip install rdkit to enable the real backend)"
            ) from exc
        if isinstance(n_bits, bool) or not isinstance(n_bits, int) or n_bits < 1:
            raise ValueError(f"n_bits must be a positive int, got {n_bits!r}")
        if isinstance(radius, bool) or not isinstance(radius, int) or radius < 0:
            raise ValueError(f"radius must be a non-negative int, got {radius!r}")
        self._chem = Chem
        self._all_chem = AllChem
        self.n_bits = n_bits
        self.radius = radius

    def _parse(self, smiles: str):
        if not isinstance(smiles, str) or not smiles.strip():
            return None
        try:
            return self._chem.MolFromSmiles(smiles.strip())
        except Exception:  # noqa: BLE001 - unparseable is "invalid", not a crash
            return None

    def validate(self, smiles: str) -> bool:
        return self._parse(smiles) is not None

    def fingerprints(self, smiles: str) -> list[int]:
        mol = self._parse(smiles)
        if mol is None:
            raise ValueError(f"invalid SMILES (RDKit cannot parse): {smiles!r}")
        bit_vect = self._all_chem.GetMorganFingerprintAsBitVect(
            mol, self.radius, nBits=self.n_bits
        )
        return [int(bit) for bit in bit_vect.ToBitString()]


# Conventional capitalisation alias.
RDKitBackend = RdkitBackend


def rank_candidates(
    candidates: Iterable[MoleculeCandidate],
    backend: MoleculeBackend | int | str | None = None,
    seed: int | str | None = None,
) -> list[MoleculeCandidate]:
    """Return ``candidates`` in a deterministic ranking order.

    Sort key per candidate: ``sha256(f"{seed}:{fingerprint_hash}")``
    where ``fingerprint_hash`` is itself the SHA-256 hex digest of the
    candidate's backend fingerprint vector. Ties (e.g. identical
    SMILES under different names) break by ``(smiles, name)``, so the
    result is a total order: the same candidate set with the same
    backend and seed always ranks identically, regardless of input
    order, process, or machine. A different ``seed`` deliberately
    reshuffles the order (seeded simulation fan-out, cf. the DAG/seed
    contract in ``docs/ARCHITECTURE.md``).

    ``backend`` defaults to :class:`FakeBackend`; a bare ``int``/``str``
    second positional argument is accepted as ``seed`` shorthand.
    ``seed`` defaults to ``0``. The input is not mutated and no
    candidate is dropped: validation is the caller's separate step
    (``backend.validate``), though a backend that fails closed in
    ``fingerprints`` (as both bundled backends do) makes ranking an
    invalid candidate raise ``ValueError``.
    """

    # Shorthand: rank_candidates(cands, 42) == rank_candidates(cands, seed=42)
    if isinstance(backend, (int, str)) and not isinstance(backend, bool):
        if seed is not None:
            raise TypeError("seed given both positionally and by keyword")
        seed = backend
        backend = None
    if seed is None:
        seed = 0
    active: MoleculeBackend = backend if backend is not None else FakeBackend()

    def sort_key(candidate: MoleculeCandidate) -> tuple[str, str, str]:
        fingerprint = active.fingerprints(candidate.smiles)
        fingerprint_hash = hashlib.sha256(
            ",".join(str(int(value)) for value in fingerprint).encode("utf-8")
        ).hexdigest()
        rank_hash = hashlib.sha256(
            f"{seed}:{fingerprint_hash}".encode("utf-8")
        ).hexdigest()
        return (rank_hash, candidate.smiles, candidate.name)

    return sorted(candidates, key=sort_key)
