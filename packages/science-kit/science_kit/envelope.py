"""Run envelope: hash-chained event log + signed receipt, offline-verifiable.

Layout under runs/<task_id>/<run_id>/:
  manifest.json   task/evaluator/spec hashes, agent+model, env pins, created_at
  events.jsonl    hash-chained records (each includes prev_hash)
  receipt.json    chain head + signature (HMAC-SHA256 dev scheme; ed25519 later)
  attempts/ evidence/ paper/

`verify_run` recomputes everything from files on disk: no network, no trust
in the runner that produced the run.
"""
from __future__ import annotations

import hashlib
import hmac
import json
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from . import __version__
from .task import Task, canonical_json, sha256_bytes

SIGN_SCHEME_HMAC = "hmac-sha256-dev"
SIGN_SCHEME_UNSIGNED = "unsigned-dev"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _sign(key: bytes | None, head_hash: str) -> tuple[str | None, str]:
    if key:
        return hmac.new(key, head_hash.encode("utf-8"), hashlib.sha256).hexdigest(), SIGN_SCHEME_HMAC
    return None, SIGN_SCHEME_UNSIGNED


class RunEnvelope:
    def __init__(self, run_dir: Path, task: Task, agent: str, model: str):
        self.dir = Path(run_dir)
        (self.dir / "attempts").mkdir(parents=True, exist_ok=True)
        (self.dir / "evidence").mkdir(parents=True, exist_ok=True)
        (self.dir / "paper").mkdir(parents=True, exist_ok=True)
        self.manifest = {
            "task_id": task.spec.task_id,
            "task_version": task.spec.version,
            **task.hashes(),
            "agent": agent,
            "model": model,
            "science_kit_version": __version__,
            "created_at": _now(),
        }
        self._head = sha256_bytes(canonical_json(self.manifest))
        self._seq = 0
        (self.dir / "manifest.json").write_text(
            json.dumps(self.manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    @property
    def head_hash(self) -> str:
        return self._head

    def record(self, event_type: str, payload: dict) -> str:
        rec = {"seq": self._seq, "ts": _now(), "type": event_type,
               "payload": payload, "prev_hash": self._head}
        rec_hash = sha256_bytes(canonical_json(rec))
        rec["hash"] = rec_hash
        with open(self.dir / "events.jsonl", "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, sort_keys=True) + "\n")
        self._head = rec_hash
        self._seq += 1
        return rec_hash

    def write_receipt(self, key: bytes | None = None, ed25519_key=None) -> dict:
        if ed25519_key is not None:
            from . import signing

            signature = signing.sign(ed25519_key, self._head.encode("utf-8")).hex()
            scheme = "ed25519-v1"
        else:
            signature, scheme = _sign(key, self._head)
        receipt = {
            "task_id": self.manifest["task_id"],
            "manifest_sha256": sha256_bytes(canonical_json(self.manifest)),
            "head_hash": self._head,
            "last_seq": self._seq - 1,
            "scheme": scheme,
            "signature": signature,
            "issued_at": _now(),
        }
        (self.dir / "receipt.json").write_text(
            json.dumps(receipt, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return receipt


@dataclass
class VerifyReport:
    ok: bool
    errors: list = field(default_factory=list)
    head_hash: str | None = None

    def to_dict(self) -> dict:
        return {"ok": self.ok, "errors": self.errors, "head_hash": self.head_hash}


def verify_run(run_dir: str | Path, key: bytes | None = None, public_key=None) -> VerifyReport:
    errors: list[str] = []
    d = Path(run_dir)
    manifest_path, receipt_path, events_path = d / "manifest.json", d / "receipt.json", d / "events.jsonl"
    for p in (manifest_path, receipt_path, events_path):
        if not p.is_file():
            return VerifyReport(False, [f"missing {p.name}"])
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))

    if sha256_bytes(canonical_json(manifest)) != receipt.get("manifest_sha256"):
        errors.append("manifest hash mismatch vs receipt")

    head = sha256_bytes(canonical_json(manifest))
    expected_seq = 0
    for line in events_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        rec = json.loads(line)
        rec_hash = rec.pop("hash", None)
        if rec.get("seq") != expected_seq:
            errors.append(f"event seq gap: expected {expected_seq}, got {rec.get('seq')}")
        if rec.get("prev_hash") != head:
            errors.append(f"event {expected_seq}: prev_hash chain broken")
        if sha256_bytes(canonical_json(rec)) != rec_hash:
            errors.append(f"event {expected_seq}: hash mismatch (tampered)")
        head = rec_hash or head
        expected_seq += 1

    if head != receipt.get("head_hash"):
        errors.append("chain head mismatch vs receipt")
    if expected_seq - 1 != receipt.get("last_seq"):
        errors.append("last_seq mismatch vs receipt")

    if public_key is not None:
        from . import signing

        if receipt.get("scheme") != "ed25519-v1":
            errors.append("receipt is not ed25519-v1 but a public key was supplied")
        else:
            try:
                sig_bytes = bytes.fromhex(receipt.get("signature") or "")
            except ValueError:
                sig_bytes = b""
            msg = (receipt.get("head_hash") or "").encode("utf-8")
            if not signing.verify(public_key, msg, sig_bytes):
                errors.append("ed25519 signature invalid")
    elif key is not None:
        expected_sig, _ = _sign(key, receipt.get("head_hash", ""))
        if receipt.get("scheme") != SIGN_SCHEME_HMAC:
            errors.append("receipt is unsigned but a key was supplied for verification")
        elif not hmac.compare_digest(expected_sig or "", receipt.get("signature") or ""):
            errors.append("receipt signature invalid")
    return VerifyReport(ok=not errors, errors=errors, head_hash=head)
