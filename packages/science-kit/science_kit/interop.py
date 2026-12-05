"""Interop adapters (M3): import external task formats into science-kit contracts.

Two shapes supported:
1. science-kit-style tasks (evaluate.py prints {"score": ...} for a program dir)
   — copied directly, broken_program generated as an exit(3) negative control.
2. Sakana Agentic Scientist v3 tasks (program_spec.toml entrypoint +
   argparse evaluator returning metrics.json/correct.json) — the original
   evaluator is vendored under `_sakana/` and shimmed into our sealed
   contract; broken_program is a solution() that raises.

Provenance is recorded in spec.json `imported_from`; approximate mappings
are labelled, never silently presented as exact.
"""
from __future__ import annotations

import csv
import json
import re
import shutil
from pathlib import Path

SAKANA_SHIM = '''"""Shim: vendored Sakana evaluator under the science-kit sealed contract."""
import json
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "_sakana"))
ENTRY_REL = __ENTRY_REL__


def main() -> int:
    program_dir = Path(sys.argv[1])
    entry = program_dir / ENTRY_REL
    import evaluate as sakana_evaluate

    with tempfile.TemporaryDirectory() as td:
        sakana_evaluate.main(str(entry), td, False)
        metrics = json.loads((Path(td) / "metrics.json").read_text(encoding="utf-8"))
        correct = json.loads((Path(td) / "correct.json").read_text(encoding="utf-8")).get("correct", False)
    score = float(metrics.get("combined_score", 0.0)) if correct else 0.0
    print(json.dumps({"score": score, "correct": bool(correct)}))
    return 0 if correct else 2


if __name__ == "__main__":
    raise SystemExit(main())
'''


def _find_baseline(src: Path) -> Path:
    for cand in (src / "program_0", src / "baseline", src / "program"):
        if cand.is_dir():
            return cand
    raise FileNotFoundError(f"no baseline program dir (program_0/baseline/program) in {src}")


def _find_evaluator(src: Path) -> Path:
    for name in ("evaluate.py", "evaluator.py", "eval.py"):
        if (src / name).is_file():
            return src / name
    raise FileNotFoundError(f"no evaluator script (evaluate.py) in {src}")


def _sakana_entry_rel(baseline: Path) -> str:
    """Resolve Sakana entrypoint relative path from program_spec.toml or convention."""
    spec_toml = baseline / "program_spec.toml"
    if spec_toml.is_file():
        text = spec_toml.read_text(encoding="utf-8")
        code_root_match = re.search(r'code_root\s*=\s*"([^"]+)"', text)
        path_match = re.search(r'path\s*=\s*"([^"]+)"', text)
        code_root = code_root_match.group(1) if code_root_match else "src"
        entry = path_match.group(1) if path_match else "program.py"
        return f"{code_root}/{entry}"
    for cand in ("src/program.py", "src/main.py", "program.py", "main.py", "train.py"):
        if (baseline / cand).is_file():
            return cand
    raise FileNotFoundError(f"no entrypoint found under {baseline}")


def _copy_baseline(baseline: Path, dest_program: Path) -> None:
    shutil.copytree(baseline, dest_program, dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".venv"))


def import_sakana_task(src_dir: str | Path, dest_dir: str | Path,
                       metric: str = "score", direction: str = "maximize") -> Path:
    src, dest = Path(src_dir), Path(dest_dir)
    if dest.exists():
        raise FileExistsError(f"destination exists: {dest}")
    baseline = _find_baseline(src)
    evaluator = _find_evaluator(src)
    is_sakana = (baseline / "program_spec.toml").is_file()

    dest.mkdir(parents=True)
    (dest / "program_0").mkdir()
    (dest / "broken_program").mkdir()
    if (src / "task.md").is_file():
        shutil.copyfile(src / "task.md", dest / "task.md")
    else:
        (dest / "task.md").write_text(
            f"# {src.name}\n\nImported from external task at {src} (no task.md upstream).\n",
            encoding="utf-8")

    if is_sakana:
        entry_rel = _sakana_entry_rel(baseline)
        sak_dir = dest / "_sakana"
        sak_dir.mkdir()
        shutil.copyfile(evaluator, sak_dir / "evaluate.py")
        for sibling in src.glob("*.py"):
            if sibling.name != evaluator.name:
                shutil.copyfile(sibling, sak_dir / sibling.name)
        shim = SAKANA_SHIM.replace("__ENTRY_REL__", repr(entry_rel))
        (dest / "evaluate.py").write_text(shim, encoding="utf-8")
        fmt = "sakana-agentic-scientist-v3"
    else:
        entry_rel = _sakana_entry_rel(baseline)
        shutil.copyfile(evaluator, dest / "evaluate.py")
        fmt = "science-kit-style"

    _copy_baseline(baseline, dest / "program_0")
    _copy_baseline(baseline, dest / "broken_program")
    broken_entry = dest / "broken_program" / entry_rel
    broken_entry.parent.mkdir(parents=True, exist_ok=True)
    if is_sakana:
        broken_entry.write_text(
            "def solution():\n    raise RuntimeError('generated negative control')\n",
            encoding="utf-8")
    else:
        broken_entry.write_text("import sys\nsys.exit(3)  # generated negative control\n",
                                encoding="utf-8")

    spec = {
        "task_id": dest.name,
        "version": "0.1.0",
        "metric": metric,
        "direction": direction,
        "budgets": {"tokens": 0, "usd": 0.0, "wallclock_s": 600},
        "seeds": [1],
        "policy_ref": None,
        "imported_from": {"format": fmt, "source": str(src), "entrypoint": entry_rel},
    }
    (dest / "spec.json").write_text(json.dumps(spec, indent=2) + "\n", encoding="utf-8")
    return dest


def export_metriq_record(run_dir: str | Path, out_path: str | Path | None = None) -> dict:
    """Export a science-kit run envelope as a Metriq-style benchmark record.

    Subset mapping (documented, not a claim of full Metriq schema parity):
    task/agent/model from manifest, best sealed score from events,
    receipt head as artifact provenance. `verified` reflects a live
    chain verification performed during export — never asserted blindly.
    """
    from .envelope import verify_run

    d = Path(run_dir)
    manifest = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
    receipt = json.loads((d / "receipt.json").read_text(encoding="utf-8"))
    best_score = None
    for line in (d / "events.jsonl").read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        rec = json.loads(line)
        if rec.get("type") == "sealed_evaluation_best":
            best_score = rec.get("payload", {}).get("score")
    report = verify_run(d)
    record = {
        "name": manifest.get("task_id"),
        "task": manifest.get("task_id"),
        "agent": manifest.get("agent"),
        "model": manifest.get("model"),
        "metrics": {"best_score": best_score},
        "artifacts": {"receipt_head": receipt.get("head_hash"), "scheme": receipt.get("scheme")},
        "provenance": {"format": "science-kit-envelope", "chain_verified": report.ok},
    }
    if out_path:
        Path(out_path).write_text(json.dumps(record, indent=2, sort_keys=True) + "\n",
                                  encoding="utf-8")
    return record


def _robin_score(row: dict):
    for key in ("strength_score", "score", "combined_score", "ranking_score"):
        if key in row:
            try:
                return float(row[key])
            except (TypeError, ValueError):
                pass
    for value in row.values():
        try:
            return float(value)
        except (TypeError, ValueError):
            continue
    return None


def ingest_robin_output(src_dir: str | Path, out_dir: str | Path,
                        key: bytes | None = None, ed25519_private=None,
                        ed25519_public=None) -> dict:
    """Ingest a Future-House Robin output dir into a sealed science-kit envelope.

    Parses ranking CSVs + summary texts into evidence/robin-summary.json.
    Subset mapping documented: candidate name + numeric score columns only;
    full Robin hypothesis texts are counted, not re-litigated.
    """
    from types import SimpleNamespace

    from .envelope import RunEnvelope, verify_run
    from .task import sha256_bytes

    src, out = Path(src_dir), Path(out_dir)
    csv_files = sorted(src.rglob("*.csv"))
    txt_files = sorted(src.rglob("*.txt"))
    candidates: list[dict] = []
    per_file: dict[str, int] = {}
    for csv_path in csv_files:
        with open(csv_path, newline="", encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        per_file[csv_path.name] = len(rows)
        for row in rows:
            name = None
            for name_key in ("candidate", "name", "therapeutic_candidate"):
                if row.get(name_key):
                    name = row[name_key]
                    break
            if name is None and row:
                name = next(iter(row.values()))
            candidates.append({"name": name, "score": _robin_score(row), "source": csv_path.name})
    scored = [c for c in candidates if c["score"] is not None]
    top = sorted(scored, key=lambda c: c["score"], reverse=True)[:5]

    stub_task = SimpleNamespace(
        spec=SimpleNamespace(task_id="robin-import", version="0.1.0"),
        hashes=lambda: {"source_sha256": sha256_bytes(str(src).encode("utf-8"))},
    )
    run_dir = out / "robin-import" / "import-001"
    env = RunEnvelope(run_dir, stub_task, agent="robin-ingest", model="n/a")
    env.record("import_started", {"source": str(src), "csv_files": len(csv_files),
                                  "txt_files": len(txt_files)})
    summary = {"source": str(src), "per_file_rows": per_file,
               "total_candidates": len(candidates), "top_candidates": top}
    (env.dir / "evidence").mkdir(exist_ok=True)
    (env.dir / "evidence" / "robin-summary.json").write_text(
        json.dumps(summary, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    env.record("evidence_attached", {"file": "evidence/robin-summary.json",
                                     "total_candidates": len(candidates)})
    receipt = env.write_receipt(key=key, ed25519_key=ed25519_private)
    report = verify_run(env.dir, key=key, public_key=ed25519_public)
    return {"run_dir": str(env.dir), "total_candidates": len(candidates),
            "top_score": top[0]["score"] if top else None,
            "head_hash": receipt["head_hash"], "verified": report.ok}
