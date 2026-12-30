import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science import cli
from dirgha_science.envelope import RunEnvelope, verify_run
from dirgha_science.loop import run_loop
from dirgha_science.scan import scan_program
from dirgha_science.task import TaskSpec, load_task, validate_spec


class RedTeamTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_forged_unsigned_envelope_rejected_by_cli(self):
        task = load_task(ROOT / "examples" / "quantum-grover")
        env = RunEnvelope(self.tmp / "forged", task, agent="attacker", model="x")
        env.record("sealed_evaluation_best", {"score": 999.0})
        env.write_receipt(key=None)  # unsigned-dev: chain valid, signature absent
        report = verify_run(env.dir)
        self.assertTrue(report.ok)  # chain alone verifies...
        self.assertEqual(report.trust, "chain-only")  # ...but trust is unproven
        self.assertEqual(cli.main(["verify", str(env.dir)]), 1)
        self.assertEqual(cli.main(["verify", str(env.dir), "--allow-untrusted"]), 0)

    def test_task_id_injection_rejected(self):
        spec = TaskSpec(task_id="x;rm -rf /", version="0.1.0", metric="score",
                        direction="maximize")
        self.assertTrue(validate_spec(spec))

    def test_scan_blocks_secret_in_data_file(self):
        prog = self.tmp / "prog"
        prog.mkdir()
        (prog / "data.txt").write_text('token = "sk-1234567890abcdefgh"\n', encoding="utf-8")
        findings = scan_program(prog)
        self.assertTrue(findings)
        self.assertEqual(findings[0]["file"], "data.txt")

    def test_untrusted_task_warns_and_trusted_does_not(self):
        copied = self.tmp / "grover-untrusted"
        shutil.copytree(ROOT / "examples" / "quantum-grover", copied)
        spec = json.loads((copied / "spec.json").read_text(encoding="utf-8"))
        spec.pop("trusted", None)
        (copied / "spec.json").write_text(json.dumps(spec), encoding="utf-8")
        self.assertFalse(load_task(copied).spec.trusted)
        result = run_loop(copied, "grover", self.tmp / "runs-u", key=b"k", max_steps=2)
        events = (Path(result["run_dir"]) / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn("untrusted_task_warning", events)
        # Shipped examples are explicitly trusted: no warning expected.
        self.assertTrue(load_task(ROOT / "examples" / "quantum-grover").spec.trusted)


if __name__ == "__main__":
    unittest.main()
