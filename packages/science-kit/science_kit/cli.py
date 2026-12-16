"""science-kit CLI: init / conformance / run / verify / pack / paper.

P0 `run` executes the sealed evaluator on the baseline program and records a
signed, hash-chained envelope (agent loop lands in P1). Budget ledger records
honest zeros for model spend in agent-less runs.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from .envelope import RunEnvelope, verify_run
from .evidence import build_pack
from .problems import REGISTRY_PATH, load_registry, render_board
from .task import check_conformance, load_task, run_evaluator

SPEC_TEMPLATE = {
    "task_id": "my-task",
    "version": "0.1.0",
    "metric": "score",
    "direction": "maximize",
    "budgets": {"tokens": 0, "usd": 0.0, "wallclock_s": 600},
    "seeds": [1],
    "policy_ref": None,
}
EVALUATE_TEMPLATE = '''"""Sealed evaluator template: score a program dir, print {"score": x}."""
import json, subprocess, sys
from pathlib import Path

def main() -> int:
    program = Path(sys.argv[1])
    proc = subprocess.run([sys.executable, str(program / "main.py")],
                          capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        print(json.dumps({"score": 0.0, "error": proc.stderr[-200:]}))
        return 2
    print(json.dumps({"score": float(proc.stdout.strip())}))
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
'''


def _load_key(key_file: str | None) -> bytes | None:
    if key_file:
        return Path(key_file).read_bytes()
    env = os.environ.get("SCIENCE_KIT_KEY")
    return env.encode("utf-8") if env else None


def cmd_init(args) -> int:
    root = Path(args.dir)
    (root / "program_0").mkdir(parents=True, exist_ok=True)
    (root / "broken_program").mkdir(parents=True, exist_ok=True)
    (root / "task.md").write_text(
        f"# {args.task_id}\n\nGoal, rubric, and editable files go here. "
        "Agents may read this file and program dirs; evaluate.py is sealed.\n", encoding="utf-8")
    (root / "evaluate.py").write_text(EVALUATE_TEMPLATE, encoding="utf-8")
    spec = dict(SPEC_TEMPLATE, task_id=args.task_id)
    (root / "spec.json").write_text(json.dumps(spec, indent=2) + "\n", encoding="utf-8")
    (root / "program_0" / "main.py").write_text('print("1.0")\n', encoding="utf-8")
    (root / "broken_program" / "main.py").write_text('print("0.0")\n', encoding="utf-8")
    print(f"initialized task at {root}")
    return 0


def cmd_conformance(args) -> int:
    task = load_task(args.task_dir)
    report = check_conformance(task)
    print(json.dumps(report.to_dict(), indent=2))
    return 0 if report.passed else 1


def cmd_run(args) -> int:
    task = load_task(args.task_dir)
    start = time.perf_counter()
    report = check_conformance(task)
    if not report.passed:
        print(json.dumps({"error": "conformance failed", **report.to_dict()}, indent=2))
        return 1
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S") + "-" + task.evaluator_hash[:6]
    run_dir = Path(args.out) / task.spec.task_id / run_id
    env = RunEnvelope(run_dir, task, agent=args.agent, model=args.model)
    env.record("task_loaded", task.hashes())
    env.record("conformance_checked", {"baseline_score": report.baseline_score,
                                       "broken_score": report.broken_score})
    sealed = run_evaluator(task, task.root / "program_0")
    env.record("sealed_evaluation", {"program": "program_0", "score": sealed.score,
                                     "exit_code": sealed.exit_code, "sealed": True})
    evidence_src = task.root / "evidence.json"
    if evidence_src.is_file():
        shutil.copyfile(evidence_src, env.dir / "evidence" / "evidence.json")
        env.record("evidence_attached", {"file": "evidence/evidence.json"})
    env.record("budget", {"tokens": 0, "usd": 0.0,
                          "wallclock_s": round(time.perf_counter() - start, 3),
                          "note": "agent-less P0 run; model spend recorded by agent adapters in P1"})
    receipt = env.write_receipt(_load_key(args.key_file))
    print(json.dumps({"run_dir": str(run_dir), "head_hash": receipt["head_hash"],
                      "scheme": receipt["scheme"]}, indent=2))
    return 0


def cmd_verify(args) -> int:
    pub = None
    if args.pub_key_file:
        from . import signing

        pub = signing.load_public(Path(args.pub_key_file).read_bytes())
    report = verify_run(args.run_dir, key=_load_key(args.key_file), public_key=pub)
    print(json.dumps(report.to_dict(), indent=2))
    return 0 if report.ok else 1


def cmd_pack(args) -> int:
    pack = json.loads(Path(args.input).read_text(encoding="utf-8"))
    validated = build_pack(pack)
    if args.into:
        into = Path(args.into)
        dest = into / "evidence.json" if into.name == "evidence" else into / "evidence" / "evidence.json"
    else:
        dest = Path(args.task_dir) / "evidence.json"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(validated, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"evidence pack written to {dest}")
    return 0


def cmd_paper(args) -> int:
    run_dir = Path(args.run_dir)
    manifest = json.loads((run_dir / "manifest.json").read_text(encoding="utf-8"))
    receipt = json.loads((run_dir / "receipt.json").read_text(encoding="utf-8"))
    ev_path = run_dir / "evidence" / "evidence.json"
    lines = [f"# {manifest['task_id']} — run report", "",
             f"- run: `{run_dir.name}`", f"- evaluator: `{manifest['evaluator_sha256'][:12]}…`",
             f"- receipt head: `{receipt['head_hash'][:12]}…` ({receipt['scheme']})", ""]
    if ev_path.is_file():
        pack = json.loads(ev_path.read_text(encoding="utf-8"))
        lines.append("## Claims (each cites its evidence)")
        for c in pack.get("claims", []):
            lines.append(f"- {c['text']}  · refs: {', '.join(c['evidence_refs'])}")
        lines += ["", "## Limitations"]
        lines += [f"- {x}" for x in pack.get("limitations", [])]
    else:
        lines.append("No evidence pack attached; claims cannot be cited. "
                     "Run `science pack` first.")
    out = run_dir / "paper" / "paper.md"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"paper stub written to {out}")
    return 0


def cmd_import_robin(args) -> int:
    from .interop import ingest_robin_output

    result = ingest_robin_output(args.src, args.out, key=_load_key(args.key_file))
    print(json.dumps(result, indent=2))
    return 0 if result["verified"] else 1


def cmd_problems(args) -> int:
    registry = Path(args.registry) if args.registry else REGISTRY_PATH
    records = load_registry(registry)
    if args.problems_verb == "sign":
        from . import signing
        from .problems import save_registry, sign_record

        priv = signing.load_private(Path(args.key_file).read_bytes())
        for record in records:
            if record.id == args.problem_id:
                sign_record(record, priv)
                save_registry(records, registry)
                print(f"signed {record.id} ({record.scheme})")
                return 0
        print(f"unknown problem {args.problem_id}")
        return 1
    if args.problems_verb == "board":
        out = Path(args.out)
        out.write_text(render_board(records), encoding="utf-8")
        print(f"problems board written to {out}")
    else:
        for r in records:
            print(f"{r.id:24s} {r.status:10s} {r.domain:26s} {r.title}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="science-kit", description="Dirgha Science Kit (P0)")
    sub = parser.add_subparsers(dest="verb", required=True)

    p = sub.add_parser("init"); p.add_argument("dir"); p.add_argument("--task-id", default="my-task")
    p.set_defaults(fn=cmd_init)
    p = sub.add_parser("conformance"); p.add_argument("task_dir"); p.set_defaults(fn=cmd_conformance)
    p = sub.add_parser("run"); p.add_argument("task_dir")
    p.add_argument("--out", default="runs"); p.add_argument("--agent", default="none/baseline")
    p.add_argument("--model", default="none"); p.add_argument("--key-file", default=None)
    p.set_defaults(fn=cmd_run)
    p = sub.add_parser("verify"); p.add_argument("run_dir"); p.add_argument("--key-file", default=None)
    p.add_argument("--pub-key-file", default=None)
    p.set_defaults(fn=cmd_verify)
    p = sub.add_parser("pack"); p.add_argument("input"); p.add_argument("--task-dir", default=".")
    p.add_argument("--into", default=None); p.set_defaults(fn=cmd_pack)
    p = sub.add_parser("paper"); p.add_argument("run_dir"); p.set_defaults(fn=cmd_paper)
    p = sub.add_parser("import-robin"); p.add_argument("src"); p.add_argument("--out", default="runs")
    p.add_argument("--key-file", default=None); p.set_defaults(fn=cmd_import_robin)
    pp = sub.add_parser("problems")
    ppsub = pp.add_subparsers(dest="problems_verb", required=True)
    pb = ppsub.add_parser("board"); pb.add_argument("--out", default="PROBLEMS.md")
    pb.add_argument("--registry", default=None)
    pl = ppsub.add_parser("list"); pl.add_argument("--registry", default=None)
    ps = ppsub.add_parser("sign"); ps.add_argument("problem_id")
    ps.add_argument("--key-file", required=True); ps.add_argument("--registry", default=None)
    pp.set_defaults(fn=cmd_problems)

    args = parser.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
