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
            "dirgha_science_version": __version__,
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

    def record_evidence(self, rel_path: str, extra: dict | None = None) -> str:
        """Record an ``evidence_attached`` event pinned by sha256 + byte size."""
        rel = Path(rel_path)
        root = self.dir.resolve()
        target = (self.dir / rel).resolve()
        if rel.is_absolute() or not target.is_relative_to(root):
            raise ValueError(f"evidence path escapes run dir: {rel_path}")
        data = target.read_bytes()
        payload = {"file": rel.as_posix(), "sha256": sha256_bytes(data), "bytes": len(data)}
        if extra:
            payload.update(extra)
        return self.record("evidence_attached", payload)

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
    trust: str = "chain-only"  # chain-only | hmac-verified | ed25519-verified
    key_id: str | None = None
    seal: str = "unchecked"    # unchecked | verified | failed
    evidence: str = "unchecked"  # unchecked | verified | failed

    def to_dict(self) -> dict:
        data = {"ok": self.ok, "errors": self.errors, "head_hash": self.head_hash,
                "trust": self.trust, "seal": self.seal, "evidence": self.evidence}
        if self.key_id is not None:
            data["key_id"] = self.key_id
        return data


def _check_seal(d: Path, manifest: dict, task_dir: str | Path) -> tuple[str, list[str]]:
    """Re-hash task/evaluator/spec exactly as load_task pins and compare to manifest."""
    from .task import load_task

    try:
        task = load_task(task_dir)
    except Exception as exc:  # missing file, bad spec, etc. -> fail closed
        return "failed", [f"seal check failed: {exc}"]
    current = task.hashes()
    errors: list[str] = []
    for field_name in ("task_sha256", "evaluator_sha256", "spec_sha256"):
        pinned = manifest.get(field_name)
        if not isinstance(pinned, str) or not pinned:
            errors.append(f"seal failed: manifest missing {field_name}")
        elif pinned != current[field_name]:
            errors.append(
                f"seal mismatch: {field_name} (manifest {pinned[:12]} != current {current[field_name][:12]})")
    return ("failed" if errors else "verified"), errors


def _check_evidence(d: Path, events: list[dict]) -> tuple[str, list[str]]:
    """Re-hash every evidence_attached entry that pins sha256 + bytes."""
    errors: list[str] = []
    root = d.resolve()
    saw_entry = False
    saw_legacy = False
    for event in events:
        if event.get("type") != "evidence_attached":
            continue
        saw_entry = True
        payload = event.get("payload") or {}
        rel = payload.get("file")
        has_hash = "sha256" in payload
        has_size = "bytes" in payload
        if not has_hash and not has_size:
            saw_legacy = True  # pre-SC1 run: no digest recorded, cannot re-check
            continue
        if not isinstance(rel, str) or not rel:
            errors.append("evidence event missing file path")
            continue
        target = (d / rel).resolve()
        if Path(rel).is_absolute() or not target.is_relative_to(root):
            errors.append(f"evidence path escapes run dir: {rel}")
            continue
        if not has_hash or not has_size:
            errors.append(f"evidence {rel}: malformed digest metadata (need sha256 + bytes)")
            continue
        expected_hash = payload.get("sha256")
        expected_size = payload.get("bytes")
        if (not isinstance(expected_hash, str) or len(expected_hash) != 64
                or not isinstance(expected_size, int) or expected_size < 0):
            errors.append(f"evidence {rel}: malformed digest metadata")
            continue
        if not target.is_file():
            errors.append(f"evidence missing: {rel}")
            continue
        data = target.read_bytes()
        if len(data) != expected_size:
            errors.append(f"evidence size mismatch: {rel} ({expected_size} != {len(data)})")
        if sha256_bytes(data) != expected_hash:
            errors.append(f"evidence hash mismatch: {rel}")
    if errors:
        return "failed", errors
    if not saw_entry or saw_legacy:
        return "unchecked", []
    return "verified", []


def verify_run(run_dir: str | Path, key: bytes | None = None, public_key=None,
               trust_store=None, key_id: str | None = None,
               task_dir: str | Path | None = None) -> VerifyReport:
    errors: list[str] = []
    d = Path(run_dir)
    manifest_path, receipt_path, events_path = d / "manifest.json", d / "receipt.json", d / "events.jsonl"
    for p in (manifest_path, receipt_path, events_path):
        if not p.is_file():
            return VerifyReport(False, [f"missing {p.name}"])
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return VerifyReport(False, [f"unreadable envelope metadata: {exc}"])

    if sha256_bytes(canonical_json(manifest)) != receipt.get("manifest_sha256"):
        errors.append("manifest hash mismatch vs receipt")

    head = sha256_bytes(canonical_json(manifest))
    expected_seq = 0
    events: list[dict] = []
    for line in events_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            errors.append(f"event {expected_seq}: invalid JSON")
            expected_seq += 1
            continue
        events.append(rec)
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

    trust = "chain-only"
    matched_key_id = None
    if public_key is not None or key is not None or trust_store is not None:
        from .receipts import verify_receipt as _verify_receipt_canonical

        result = _verify_receipt_canonical(
            receipt,
            trust_store=trust_store,
            public_key=public_key,
            hmac_key=key,
            key_id=key_id,
        )
        if result.ok:
            trust = result.trust
            matched_key_id = result.key_id
        else:
            scheme = receipt.get("scheme")
            if trust_store is not None and scheme != "ed25519-v1":
                errors.append("receipt is not ed25519-v1 but a trust store was supplied")
            elif (
                public_key is not None
                and trust_store is None
                and scheme != "ed25519-v1"
            ):
                errors.append("receipt is not ed25519-v1 but a public key was supplied")
            elif (
                key is not None
                and trust_store is None
                and public_key is None
                and scheme != SIGN_SCHEME_HMAC
            ):
                errors.append("receipt is unsigned but a key was supplied for verification")
            elif result.reason == "core_signature_invalid":
                if scheme == "ed25519-v1":
                    errors.append("ed25519 signature invalid")
                else:
                    errors.append("receipt signature invalid")
            else:
                errors.append(result.reason)

    if task_dir is not None:
        seal, seal_errors = _check_seal(d, manifest, task_dir)
        errors.extend(seal_errors)
    else:
        seal = "unchecked"
    evidence, evidence_errors = _check_evidence(d, events)
    errors.extend(evidence_errors)
    return VerifyReport(ok=not errors, errors=errors, head_hash=head, trust=trust,
                        key_id=matched_key_id, seal=seal, evidence=evidence)
