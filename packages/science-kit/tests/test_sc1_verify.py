"""SC1: seal + evidence integrity at verify (offline, fail-closed)."""
import contextlib
import io
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science import cli
from dirgha_science.envelope import RunEnvelope, verify_run
from dirgha_science.loop import run_loop
from dirgha_science.task import load_task

EVALUATOR = '''import sys
from pathlib import Path
print('{"score": %s}' % float((Path(sys.argv[1]) / "main.py").read_text().strip()))
'''
SPEC = {
    "task_id": "mini",
    "version": "0.1.0",
    "metric": "score",
    "direction": "maximize",
    "budgets": {"tokens": 0, "usd": 0.0, "wallclock_s": 60},
    "seeds": [1],
    "policy_ref": None,
    "trusted": True,
}
EVIDENCE = '{"a": 1, "b": 2, "c": 3}\n'


def make_task(base: Path, evidence: bool = True) -> Path:
    task = base / "mini"
    (task / "program_0").mkdir(parents=True)
    (task / "broken_program").mkdir(parents=True)
    (task / "task.md").write_text("# mini task\n", encoding="utf-8")
    (task / "spec.json").write_text(json.dumps(SPEC, indent=2) + "\n", encoding="utf-8")
    (task / "evaluate.py").write_text(EVALUATOR, encoding="utf-8")
    (task / "program_0" / "main.py").write_text("1.0\n", encoding="utf-8")
    (task / "broken_program" / "main.py").write_text("0.0\n", encoding="utf-8")
    if evidence:
        (task / "evidence.json").write_text(EVIDENCE, encoding="utf-8")
    return task


def run_cli(argv: list[str]) -> tuple[int, str]:
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = cli.main(argv)
    return rc, out.getvalue()


class Sc1VerifyTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))
        self.key = b"sc1-test-key"
        self.key_file = self.tmp / "key.bin"
        self.key_file.write_bytes(self.key)
        self.task = make_task(self.tmp)
        self.runs = self.tmp / "runs"
        rc, _ = run_cli(["run", str(self.task), "--out", str(self.runs),
                         "--agent", "test", "--model", "none",
                         "--key-file", str(self.key_file)])
        self.assertEqual(rc, 0)
        self.run_dir = next(self.runs.glob("mini/*"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_seal_and_evidence_verified_with_task_dir(self):
        report = verify_run(self.run_dir, key=self.key, task_dir=self.task)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(report.trust, "hmac-verified")
        self.assertEqual(report.seal, "verified")
        self.assertEqual(report.evidence, "verified")
        d = report.to_dict()
        self.assertEqual((d["seal"], d["evidence"]), ("verified", "verified"))
        rc, out = run_cli(["verify", str(self.run_dir), "--key-file", str(self.key_file),
                           "--task-dir", str(self.task)])
        self.assertEqual(rc, 0)
        self.assertIn('"seal": "verified"', out)

    def test_seal_unchecked_without_task_dir(self):
        report = verify_run(self.run_dir, key=self.key)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(report.seal, "unchecked")
        self.assertEqual(report.evidence, "verified")

    def test_old_run_reports_unchecked(self):
        old = self.tmp / "old-run"
        env = RunEnvelope(old, load_task(self.task), agent="legacy", model="x")
        (env.dir / "evidence" / "evidence.json").write_text(EVIDENCE, encoding="utf-8")
        env.record("evidence_attached", {"file": "evidence/evidence.json"})  # no sha256/bytes
        env.write_receipt(key=self.key)
        with_task = verify_run(old, key=self.key, task_dir=self.task)
        self.assertTrue(with_task.ok, with_task.errors)
        self.assertEqual(with_task.seal, "verified")
        self.assertEqual(with_task.evidence, "unchecked")
        without_task = verify_run(old, key=self.key)
        self.assertTrue(without_task.ok, without_task.errors)
        self.assertEqual(without_task.seal, "unchecked")
        self.assertEqual(without_task.evidence, "unchecked")

    def test_seal_tamper_matrix(self):
        originals = {name: (self.task / name).read_bytes()
                     for name in ("task.md", "evaluate.py", "spec.json")}

        def restore():
            for name, data in originals.items():
                (self.task / name).write_bytes(data)

        cases = {
            "evaluator modified": lambda: (self.task / "evaluate.py").write_text(
                EVALUATOR + "\n# tamper\n", encoding="utf-8"),
            "task modified": lambda: (self.task / "task.md").write_text(
                "# mini task tampered\n", encoding="utf-8"),
            "spec modified": lambda: (self.task / "spec.json").write_text(
                json.dumps(dict(SPEC, metric="other"), indent=2) + "\n", encoding="utf-8"),
            "evaluator deleted": lambda: (self.task / "evaluate.py").unlink(),
            "task deleted": lambda: (self.task / "task.md").unlink(),
            "spec deleted": lambda: (self.task / "spec.json").unlink(),
        }
        try:
            for label, mutate in cases.items():
                with self.subTest(case=label):
                    restore()
                    mutate()
                    report = verify_run(self.run_dir, key=self.key, task_dir=self.task)
                    self.assertFalse(report.ok, label)
                    self.assertEqual(report.seal, "failed", label)
                    self.assertTrue(report.errors, label)
            # Formatting-only spec change keeps canonical spec hash pinned by load_task.
            restore()
            (self.task / "spec.json").write_text(
                json.dumps(SPEC, indent=4, sort_keys=True) + "\n", encoding="utf-8")
            report = verify_run(self.run_dir, key=self.key, task_dir=self.task)
            self.assertTrue(report.ok, report.errors)
            self.assertEqual(report.seal, "verified")
        finally:
            restore()

    def test_evidence_tamper_matrix(self):
        # Use a loop run so multiple evidence files are attached with digests.
        loop_task = make_task(self.tmp / "loop")
        script = self.tmp / "agent.py"
        script.write_text("from pathlib import Path\nPath('main.py').write_text('1.0\\n')\n",
                          encoding="utf-8")
        result = run_loop(loop_task, "command", self.tmp / "loop-runs", key=self.key,
                          max_steps=1, agent_command=f"{sys.executable} {script}")
        self.assertTrue(result["verified"])
        run_dir = Path(result["run_dir"])
        report = verify_run(run_dir, key=self.key, task_dir=loop_task)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(report.evidence, "verified")

        def mutate_swap(case: Path):
            src = (case / "evidence" / "solver-result.json").read_bytes()
            (case / "evidence" / "posthoc.json").write_bytes(src)

        def mutate_delete(case: Path):
            (case / "evidence" / "solver-result.json").unlink()

        def mutate_truncate(case: Path):
            p = case / "evidence" / "evidence.json"
            p.write_bytes(p.read_bytes()[:-3])

        def mutate_reorder(case: Path):
            p = case / "evidence" / "evidence.json"
            data = json.loads(p.read_text(encoding="utf-8"))
            reordered = {k: data[k] for k in reversed(list(data))}
            p.write_text(json.dumps(reordered) + "\n", encoding="utf-8")

        cases = {
            "evidence swap": mutate_swap,
            "evidence delete": mutate_delete,
            "evidence truncate": mutate_truncate,
            "evidence reorder": mutate_reorder,
        }
        for i, (label, mutate) in enumerate(cases.items()):
            with self.subTest(case=label):
                case = self.tmp / f"tamper-{i}"
                shutil.copytree(run_dir, case)
                mutate(case)
                report = verify_run(case, key=self.key, task_dir=loop_task)
                self.assertFalse(report.ok, label)
                self.assertEqual(report.evidence, "failed", label)
                self.assertTrue(report.errors, label)

        # Reordering event records breaks the hash chain.
        events = run_dir / "events.jsonl"
        lines = events.read_text(encoding="utf-8").splitlines()
        self.assertGreater(len(lines), 2)
        lines[1], lines[2] = lines[2], lines[1]
        events.write_text("\n".join(lines) + "\n", encoding="utf-8")
        tampered = verify_run(run_dir, key=self.key, task_dir=loop_task)
        self.assertFalse(tampered.ok)
        self.assertTrue(any("chain" in e or "seq gap" in e or "hash mismatch" in e
                            for e in tampered.errors))

    def test_forged_unsigned_rejected_by_cli(self):
        forged = self.tmp / "forged"
        env = RunEnvelope(forged, load_task(self.task), agent="attacker", model="x")
        env.record("sealed_evaluation_best", {"score": 999.0})
        env.write_receipt(key=None)
        report = verify_run(forged, task_dir=self.task)
        self.assertTrue(report.ok)
        self.assertEqual(report.trust, "chain-only")
        self.assertEqual(report.seal, "verified")
        rc, _ = run_cli(["verify", str(forged), "--task-dir", str(self.task)])
        self.assertEqual(rc, 1)
        rc, _ = run_cli(["verify", str(forged), "--task-dir", str(self.task),
                         "--allow-untrusted"])
        self.assertEqual(rc, 0)

    def test_verify_is_offline_only(self):
        with mock.patch("socket.socket", side_effect=AssertionError("network used")):
            with mock.patch("socket.create_connection", side_effect=AssertionError("network used")):
                report = verify_run(self.run_dir, key=self.key, task_dir=self.task)
                self.assertTrue(report.ok, report.errors)
                rc, _ = run_cli(["verify", str(self.run_dir), "--key-file", str(self.key_file),
                                 "--task-dir", str(self.task)])
                self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
