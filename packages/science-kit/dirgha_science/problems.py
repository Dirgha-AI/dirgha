"""Problem registry: Dirgha-published tasks that anyone's agents can solve.

A problem pack = a task directory (see task.py) + a registry record.
Anyone can host packs (git repo, tarball, URL); Dirgha verifies receipts,
it never takes custody of the problem or the solution.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

REGISTRY_PATH = Path(__file__).resolve().parents[1] / "problems.json"
STATUSES = ("seeded", "open", "solved", "archived")


@dataclass
class ProblemRecord:
    id: str
    title: str
    domain: str
    task_dir: str          # path relative to repo root, or URL of a hosted pack
    metric: str
    direction: str
    status: str = "open"   # seeded | open | solved | archived
    source: str = "local"  # local | learntosolve | community:<host>
    reward: str | None = None
    evidence_ref: str | None = None
    signature: str | None = None   # hex Ed25519 signature over canonical record (minus signature)
    scheme: str | None = None      # e.g. "ed25519-v1"

    @classmethod
    def from_dict(cls, d: dict) -> "ProblemRecord":
        return cls(**{k: d[k] for k in cls.__dataclass_fields__ if k in d})

    def to_dict(self) -> dict:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}


def load_registry(path: Path = REGISTRY_PATH) -> list[ProblemRecord]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    records = [ProblemRecord.from_dict(d) for d in data["problems"]]
    for r in records:
        if r.status not in STATUSES:
            raise ValueError(f"problem {r.id}: unknown status {r.status!r}")
    return records


def save_registry(records: list[ProblemRecord], path: Path = REGISTRY_PATH) -> None:
    payload = {"version": 1, "problems": [r.to_dict() for r in records]}
    Path(path).write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def update_status(problem_id: str, status: str, evidence_ref: str | None = None,
                  path: Path = REGISTRY_PATH) -> ProblemRecord:
    if status not in STATUSES:
        raise ValueError(f"unknown status {status!r}")
    records = load_registry(path)
    for r in records:
        if r.id == problem_id:
            r.status = status
            if evidence_ref:
                r.evidence_ref = evidence_ref
            save_registry(records, path)
            return r
    raise KeyError(f"unknown problem {problem_id}")


def render_board(records: list[ProblemRecord], require_signed: bool = False,
                 public_key=None) -> str:
    if require_signed:
        kept = []
        for r in records:
            if public_key is not None:
                if verify_record(r, public_key):
                    kept.append(r)
            elif r.signature and r.scheme == "ed25519-v1":
                kept.append(r)
        records = kept
    lines = ["# Dirgha Science — open problems board", "",
             "Solve any problem with your own agents: run `science-kit run <task_dir>`,",
             "then `science-kit verify <run_dir>` and publish the receipt. Dirgha verifies;",
             "hosts keep custody of problems and solutions.", "",
             "| ID | Problem | Domain | Metric | Status | Source | Reward | Evidence |",
             "|---|---|---|---|---|---|---|---|"]
    for r in records:
        lines.append(f"| {r.id} | {r.title} | {r.domain} | {r.direction} {r.metric} "
                     f"| {r.status} | {r.source} | {r.reward or '—'} | {r.evidence_ref or '—'} |")
    return "\n".join(lines) + "\n"


def sign_record(record: ProblemRecord, private_key) -> ProblemRecord:
    """Ed25519-sign a registry record (registry-signed problem packs)."""
    from . import signing
    from .task import canonical_json

    record.scheme = "ed25519-v1"
    payload = record.to_dict()
    payload.pop("signature", None)
    record.signature = signing.sign(private_key, canonical_json(payload)).hex()
    return record


def verify_record(record: ProblemRecord, public_key) -> bool:
    """Verify a record's Ed25519 signature. Unsigned records verify False."""
    if not record.signature or record.scheme != "ed25519-v1":
        return False
    from . import signing
    from .task import canonical_json

    payload = record.to_dict()
    payload.pop("signature", None)
    try:
        sig = bytes.fromhex(record.signature)
    except ValueError:
        return False
    return signing.verify(public_key, canonical_json(payload), sig)
