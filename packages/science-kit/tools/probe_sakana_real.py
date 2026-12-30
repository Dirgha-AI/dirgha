"""Real Sakana v3 circpack interop proof: import -> conformance -> sealed score."""
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dirgha_science.interop import import_sakana_task
from dirgha_science.task import check_conformance, load_task, run_evaluator

SRC = Path(".tmp-test/sakana/examples/circpack")
DEST = Path(".tmp-test/sakana-imported")
if DEST.exists():
    shutil.rmtree(DEST)
import_sakana_task(SRC, DEST)
task = load_task(DEST)
report = check_conformance(task)
baseline = run_evaluator(task, DEST / "program_0")
print(json.dumps({
    "imported_from": json.loads((DEST / "spec.json").read_text(encoding="utf-8"))["imported_from"],
    "conformance_passed": report.passed,
    "conformance_errors": report.errors,
    "baseline_score": baseline.score,
    "baseline_exit": baseline.exit_code,
}, indent=2))
