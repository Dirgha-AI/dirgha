"""Map a science-kit run envelope to Dirgha control-plane record shapes (M4).

Pure read-side export: runs envelope -> {run, artifacts, traces, billing,
approvals}. The control plane (packages/control-plane: runs/artifacts/
approvals/traces/billing surfaces) ingests these dicts at pilot time;
RBAC/audit server behaviour stays on the Dirgha side.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def export_control_plane_records(run_dir: str | Path) -> dict:
    d = Path(run_dir)
    manifest = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
    receipt = json.loads((d / "receipt.json").read_text(encoding="utf-8"))
    events = [json.loads(line) for line in
              (d / "events.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]

    artifacts = []
    for sub in ("evidence", "paper", "attempts"):
        base = d / sub
        if base.is_dir():
            for path in sorted(base.rglob("*")):
                if path.is_file() and "__pycache__" not in path.parts:
                    artifacts.append({
                        "path": str(path.relative_to(d)).replace("\\", "/"),
                        "sha256": _sha256_file(path),
                        "bytes": path.stat().st_size,
                    })

    billing = {}
    approvals = []
    for event in events:
        if event.get("type") == "budget":
            billing = event.get("payload", {})
        if event.get("type") == "paper_blocked":
            approvals.append({"gate": "paper", "blocked": True,
                              "reason": event.get("payload", {}).get("reason")})
    if not approvals:
        approvals.append({"gate": "paper", "blocked": False})

    return {
        "run": {
            "id": d.name,
            "task_id": manifest.get("task_id"),
            "agent": manifest.get("agent"),
            "model": manifest.get("model"),
            "status": "completed",
            "created_at": manifest.get("created_at"),
            "receipt_head": receipt.get("head_hash"),
            "scheme": receipt.get("scheme"),
            "evaluator_sha256": manifest.get("evaluator_sha256"),
        },
        "artifacts": artifacts,
        "traces": [{"seq": e.get("seq"), "ts": e.get("ts"), "type": e.get("type")} for e in events],
        "billing": billing,
        "approvals": approvals,
    }
