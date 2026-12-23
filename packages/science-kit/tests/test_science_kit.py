import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science import cli
from dirgha_science.envelope import verify_run
from dirgha_science.evidence import validate_pack
from dirgha_science.task import check_conformance, load_task

EXAMPLE = ROOT / "examples" / "circpack-mini"
FIXTURE = ROOT / "examples" / "quantum-pack" / "evidence-input.json"


class ScienceKitTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))
        self.key = self.tmp / "key.bin"
        self.key.write_bytes(b"test-key-do-not-use-in-prod")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_conformance_passes_on_example(self):
        task = load_task(EXAMPLE)
        report = check_conformance(task)
        self.assertTrue(report.passed, report.errors)
        self.assertIsNotNone(report.baseline_score)
        self.assertLess(report.broken_score, report.baseline_score)

    def test_evaluator_seal_changes_hash(self):
        copied = self.tmp / "task"
        shutil.copytree(EXAMPLE, copied)
        before = load_task(copied).evaluator_hash
        with open(copied / "evaluate.py", "a", encoding="utf-8") as fh:
            fh.write("\n# tamper\n")
        after = load_task(copied).evaluator_hash
        self.assertNotEqual(before, after)

    def test_run_verify_and_tamper_detection(self):
        out = self.tmp / "runs"
        rc = cli.main(["run", str(EXAMPLE), "--out", str(out),
                       "--agent", "test", "--model", "none",
                       "--key-file", str(self.key)])
        self.assertEqual(rc, 0)
        run_dir = next(out.glob("circpack-mini/*"))
        key = self.key.read_bytes()
        report = verify_run(run_dir, key=key)
        self.assertTrue(report.ok, report.errors)

        events = run_dir / "events.jsonl"
        text = events.read_text(encoding="utf-8").replace("sealed_evaluation", "sealed_evaluatioX")
        events.write_text(text, encoding="utf-8")
        tampered = verify_run(run_dir, key=key)
        self.assertFalse(tampered.ok)
        self.assertTrue(any("hash mismatch" in e for e in tampered.errors))

    def test_evidence_pack_validation(self):
        pack = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertEqual(validate_pack(pack), [])
        bad = json.loads(json.dumps(pack))
        bad["limitations"] = []
        bad["claims"][0]["evidence_refs"] = ["vibes"]
        errors = validate_pack(bad)
        self.assertTrue(any("limitations" in e for e in errors))
        self.assertTrue(any("vibes" in e for e in errors))

    def test_pack_and_paper_cli(self):
        out = self.tmp / "runs2"
        self.assertEqual(cli.main(["run", str(EXAMPLE), "--out", str(out),
                                   "--key-file", str(self.key)]), 0)
        run_dir = next(out.glob("circpack-mini/*"))
        self.assertEqual(cli.main(["pack", str(FIXTURE), "--into", str(run_dir)]), 0)
        self.assertEqual(cli.main(["paper", str(run_dir)]), 0)
        paper = (run_dir / "paper" / "paper.md").read_text(encoding="utf-8")
        self.assertIn("Fixture claim", paper)
        self.assertIn("Limitations", paper)


if __name__ == "__main__":
    unittest.main()
