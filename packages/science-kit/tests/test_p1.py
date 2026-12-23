import importlib.util
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science.envelope import verify_run
from dirgha_science.loop import run_loop

EXAMPLES = ROOT / "examples"
HAS_CRYPTO = importlib.util.find_spec("cryptography") is not None


class LoopTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))
        self.key = b"test-key"

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_grover_loop_finds_peak(self):
        result = run_loop(EXAMPLES / "quantum-grover", "grover", self.tmp / "runs",
                          key=self.key, max_steps=12)
        self.assertTrue(result["verified"])
        self.assertGreaterEqual(result["best_score"], 0.96)
        self.assertEqual(result["steps"], 12)

    def test_circpack_loop_never_worse_than_baseline(self):
        result = run_loop(EXAMPLES / "circpack5", "circpack5", self.tmp / "runs2",
                          key=self.key, max_steps=6)
        self.assertTrue(result["verified"])
        self.assertGreaterEqual(result["best_score"], result["baseline_score"])

    def test_wallclock_budget_enforced(self):
        task_copy = self.tmp / "grover-tight"
        shutil.copytree(EXAMPLES / "quantum-grover", task_copy)
        spec = json.loads((task_copy / "spec.json").read_text(encoding="utf-8"))
        spec["budgets"]["wallclock_s"] = 0.001
        (task_copy / "spec.json").write_text(json.dumps(spec), encoding="utf-8")
        result = run_loop(task_copy, "grover", self.tmp / "runs3", key=self.key, max_steps=50)
        self.assertLessEqual(result["steps"], 2)
        events = (Path(result["run_dir"]) / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn("budget_exceeded", events)

    def test_ablations_and_posthoc_phases(self):
        result = run_loop(EXAMPLES / "quantum-grover", "grover", self.tmp / "runs7",
                          key=self.key, max_steps=6)
        self.assertTrue(result["verified"])
        run_dir = Path(result["run_dir"])
        events = (run_dir / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn("ablation_scored", events)
        self.assertIn("posthoc_analysis", events)
        ablations = json.loads((run_dir / "evidence" / "ablations.json").read_text(encoding="utf-8"))
        self.assertEqual(ablations[0]["label"], "k0_no_iterations")
        posthoc = json.loads((run_dir / "evidence" / "posthoc.json").read_text(encoding="utf-8"))
        self.assertEqual(posthoc["attempts"], 6)
        self.assertGreaterEqual(posthoc["delta_vs_baseline"], 0)

    def test_require_evidence_paper_gate(self):
        # Worker with ablations passes the gate.
        ok = run_loop(EXAMPLES / "quantum-grover", "grover", self.tmp / "runs8",
                      key=self.key, max_steps=4, require_evidence=True)
        self.assertFalse(ok["paper_blocked"])
        # Command worker (no ablate) without evidence pack is blocked.
        agent_script = self.tmp / "fake_agent2.py"
        agent_script.write_text(
            "import json, pathlib\n"
            "pathlib.Path('main.py').write_text('import json\\nprint(json.dumps({\"k\": 3}))\\n')\n",
            encoding="utf-8")
        blocked = run_loop(EXAMPLES / "quantum-grover", "command", self.tmp / "runs9",
                           key=self.key, max_steps=2, require_evidence=True,
                           agent_command=f"{sys.executable} {agent_script}")
        self.assertTrue(blocked["paper_blocked"])
        self.assertTrue(blocked["verified"])  # chain still verifies; paper is blocked, not the run
        events = (Path(blocked["run_dir"]) / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn("paper_blocked", events)
        paper = (Path(blocked["run_dir"]) / "paper" / "paper.md").read_text(encoding="utf-8")
        self.assertIn("BLOCKED", paper)

    def test_scan_blocks_credential_candidates(self):
        agent_script = self.tmp / "leaky_agent.py"
        agent_script.write_text(
            "import json, pathlib\n"
            "pathlib.Path('main.py').write_text("
            "'api_key = \"sk-1234567890abcdefgh\"\\nimport json\\nprint(json.dumps({\"k\": 3}))\\n')\n",
            encoding="utf-8")
        result = run_loop(EXAMPLES / "quantum-grover", "command", self.tmp / "runs10",
                          key=self.key, max_steps=1, require_evidence=False,
                          agent_command=f"{sys.executable} {agent_script}")
        self.assertTrue(result["verified"])
        # Blocked candidate must not become best; baseline (k=1) stands.
        self.assertEqual(result["best_score"], result["baseline_score"])
        events = (Path(result["run_dir"]) / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn("scan_blocked", events)

    def test_h2o_evidence_loop_sealed(self):
        result = run_loop(EXAMPLES / "h2o-evidence", "h2o-evidence", self.tmp / "runs6",
                          key=self.key, max_steps=5)
        self.assertTrue(result["verified"])
        self.assertGreaterEqual(result["best_score"], 0.99)

    def test_command_worker_loop_ledgers_tokens(self):
        agent_script = self.tmp / "fake_agent.py"
        agent_script.write_text(
            "import json, pathlib\n"
            "pathlib.Path('main.py').write_text('import json\\nprint(json.dumps({\"k\": 3}))\\n')\n"
            "print(json.dumps({'tokens': 123, 'usd': 0.01}))\n",
            encoding="utf-8")
        result = run_loop(EXAMPLES / "quantum-grover", "command", self.tmp / "runs5",
                          key=self.key, max_steps=3,
                          agent_command=f"{sys.executable} {agent_script}")
        self.assertTrue(result["verified"])
        self.assertGreaterEqual(result["best_score"], 0.96)
        events = (Path(result["run_dir"]) / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn('"tokens": 123', events)

    @unittest.skipUnless(HAS_CRYPTO, "cryptography not installed")
    def test_ed25519_receipt_roundtrip_and_wrong_key_fails(self):
        from dirgha_science import signing

        priv_pem, pub_pem = signing.generate_keypair()
        priv, pub = signing.load_private(priv_pem), signing.load_public(pub_pem)
        result = run_loop(EXAMPLES / "quantum-grover", "grover", self.tmp / "runs4",
                          ed25519_private=priv, ed25519_public=pub, max_steps=4)
        self.assertTrue(result["verified"])
        self.assertEqual(result["scheme"], "ed25519-v1")
        _, other_pub_pem = signing.generate_keypair()
        wrong = verify_run(result["run_dir"], public_key=signing.load_public(other_pub_pem))
        self.assertFalse(wrong.ok)


class ControlPlaneTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_export_control_plane_records(self):
        from dirgha_science.controlplane import export_control_plane_records

        result = run_loop(EXAMPLES / "quantum-grover", "grover", self.tmp / "runs11",
                          key=b"test-key", max_steps=4)
        records = export_control_plane_records(result["run_dir"])
        self.assertEqual(records["run"]["task_id"], "quantum-grover")
        paths = [a["path"] for a in records["artifacts"]]
        self.assertIn("evidence/solver-result.json", paths)
        self.assertEqual(records["billing"]["steps"], 4)
        self.assertEqual(records["approvals"], [{"gate": "paper", "blocked": False}])
        self.assertTrue(any(t["type"] == "sealed_evaluation_best" for t in records["traces"]))


if __name__ == "__main__":
    unittest.main()
