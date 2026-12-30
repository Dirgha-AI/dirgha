import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science.interop import export_metriq_record, import_sakana_task

HAS_CRYPTO = None  # resolved lazily in signing tests
from dirgha_science.task import _clean_env, check_conformance, load_task


class EnvAllowlistTests(unittest.TestCase):
    def test_secrets_dropped_safe_vars_kept(self):
        keys = {"MY_SECRET_TOKEN": "x", "PRIVATE_KEY": "y", "AWS_ACCESS_KEY_ID": "z",
                "CREDENTIAL": "w", "AUTHOR_NAME": "v"}
        old = {k: os.environ.get(k) for k in keys}
        os.environ.update(keys)
        try:
            env = _clean_env()
            for k in keys:
                self.assertNotIn(k, env)
            self.assertIn("PATH", env)
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


class SakanaImportTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _make_sakana_style(self) -> Path:
        src = self.tmp / "sakana-task"
        (src / "program_0").mkdir(parents=True)
        (src / "task.md").write_text("# sakana-style task\n", encoding="utf-8")
        (src / "program_0" / "main.py").write_text('print("2.0")\n', encoding="utf-8")
        (src / "evaluate.py").write_text(
            "import json, subprocess, sys\n"
            "from pathlib import Path\n"
            "p = subprocess.run([sys.executable, str(Path(sys.argv[1]) / 'main.py')],"
            " capture_output=True, text=True, timeout=30)\n"
            "if p.returncode != 0:\n"
            "    print(json.dumps({'score': 0.0})); raise SystemExit(2)\n"
            "print(json.dumps({'score': float(p.stdout.strip())}))\n", encoding="utf-8")
        return src

    def test_import_then_conformance_passes(self):
        src = self._make_sakana_style()
        dest = import_sakana_task(src, self.tmp / "imported-task")
        task = load_task(dest)
        self.assertEqual(task.spec.task_id, "imported-task")
        report = check_conformance(task)
        self.assertTrue(report.passed, report.errors)
        self.assertEqual(report.baseline_score, 2.0)


class PackSigningTests(unittest.TestCase):
    def test_sign_verify_and_tamper(self):
        import importlib.util

        if importlib.util.find_spec("cryptography") is None:
            self.skipTest("cryptography not installed")
        from dirgha_science import signing
        from dirgha_science.problems import ProblemRecord, sign_record, verify_record

        priv_pem, pub_pem = signing.generate_keypair()
        record = ProblemRecord(id="x", title="T", domain="d", task_dir="examples/x",
                               metric="score", direction="maximize")
        sign_record(record, signing.load_private(priv_pem))
        pub = signing.load_public(pub_pem)
        self.assertTrue(verify_record(record, pub))
        record.title = "tampered"
        self.assertFalse(verify_record(record, pub))


class MetriqExportTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_export_record_from_run(self):
        from dirgha_science.loop import run_loop

        result = run_loop(ROOT / "examples" / "quantum-grover", "grover",
                          self.tmp / "runs", key=b"k", max_steps=4)
        record = export_metriq_record(result["run_dir"])
        self.assertEqual(record["task"], "quantum-grover")
        self.assertTrue(record["provenance"]["chain_verified"])
        self.assertIsNotNone(record["metrics"]["best_score"])


class SakanaRealShapeTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_import_sakana_shaped_task_and_conformance(self):
        src = self.tmp / "sakana-real"
        (src / "program_0" / "src").mkdir(parents=True)
        (src / "task.md").write_text("# circpack n=26\n", encoding="utf-8")
        (src / "capture.py").write_text("class OutputCapture:\n    pass\n", encoding="utf-8")
        (src / "program_0" / "program_spec.toml").write_text(
            'code_root = "src"\n[entrypoint]\npath = "program.py"\n', encoding="utf-8")
        (src / "program_0" / "src" / "program.py").write_text(
            "def solution():\n    return (None, None, 1.5)\n", encoding="utf-8")
        (src / "evaluate.py").write_text(
            "import argparse, json, os\n"
            "def main(program_path, results_dir, verbose=True):\n"
            "    os.makedirs(results_dir, exist_ok=True)\n"
            "    try:\n"
            "        import importlib.util\n"
            "        spec = importlib.util.spec_from_file_location('prog', program_path)\n"
            "        mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)\n"
            "        result = mod.solution()\n"
            "        json.dump({'combined_score': float(result[2])}, open(os.path.join(results_dir, 'metrics.json'), 'w'))\n"
            "        json.dump({'correct': True}, open(os.path.join(results_dir, 'correct.json'), 'w'))\n"
            "    except Exception:\n"
            "        json.dump({'combined_score': 0.0}, open(os.path.join(results_dir, 'metrics.json'), 'w'))\n"
            "        json.dump({'correct': False}, open(os.path.join(results_dir, 'correct.json'), 'w'))\n"
            "if __name__ == '__main__':\n"
            "    p = argparse.ArgumentParser(); p.add_argument('--program_path');"
            " p.add_argument('--results_dir'); a = p.parse_args()\n"
            "    main(a.program_path, a.results_dir)\n",
            encoding="utf-8")
        dest = import_sakana_task(src, self.tmp / "imported-real")
        self.assertTrue((dest / "_sakana" / "capture.py").is_file())
        task = load_task(dest)
        report = check_conformance(task)
        self.assertTrue(report.passed, report.errors)
        self.assertEqual(report.baseline_score, 1.5)


class RobinIngestTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_ingest_robin_output_sealed(self):
        from dirgha_science.interop import ingest_robin_output

        src = self.tmp / "robin_output" / "DISEASE_20261205T000000"
        src.mkdir(parents=True)
        (src / "ranked_therapeutic_candidates.csv").write_text(
            "candidate,strength_score\nDrugA,0.9\nDrugB,0.4\n", encoding="utf-8")
        (src / "therapeutic_candidates_summary.txt").write_text("summary\n", encoding="utf-8")
        result = ingest_robin_output(src, self.tmp / "runs", key=b"test-key")
        self.assertTrue(result["verified"])
        self.assertEqual(result["total_candidates"], 2)
        self.assertEqual(result["top_score"], 0.9)
        summary = json.loads((Path(result["run_dir"]) / "evidence" / "robin-summary.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(summary["top_candidates"][0]["name"], "DrugA")


if __name__ == "__main__":
    unittest.main()
