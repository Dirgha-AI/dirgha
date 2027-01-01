import json
from pathlib import Path

from . import db, e0_gate


def _cmd_run(args):
    workspace = Path(args.workspace)
    db.migrate(args.state_dir)
    summary = e0_gate.run_all(args.state_dir, workspace)
    evidence = workspace / "e0-evidence.json"
    evidence.write_text(json.dumps(summary, sort_keys=True, indent=2), encoding="utf-8")
    return {"passed": summary["passed"], "gate_count": summary["gate_count"],
            "gates": summary["gates"], "receipt_chain": summary["receipt_chain"],
            "evidence_path": str(evidence)}


def register(subparsers):
    parser = subparsers.add_parser("e0", help="E0 proving gate harness")
    sub = parser.add_subparsers(dest="e0_command", required=True)
    run = sub.add_parser("run", help="run all nine E0 proving gates and record signed evidence")
    run.add_argument("--workspace", required=True, help="directory for per-gate state and evidence output")
    run.set_defaults(handler=_cmd_run)
