import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def _docker_daemon_ok() -> bool:
    if shutil.which("docker") is None:
        return False
    proc = subprocess.run(["docker", "info"], capture_output=True, timeout=30)
    return proc.returncode == 0


@unittest.skipUnless(_docker_daemon_ok(), "docker daemon not available")
class DockerSandboxTests(unittest.TestCase):
    def test_grover_baseline_via_docker(self):
        from dirgha_science.task import load_task, run_evaluator

        task = load_task(ROOT / "examples" / "quantum-grover")
        old = os.environ.get("SCIENCE_SANDBOX")
        os.environ["SCIENCE_SANDBOX"] = "docker"
        try:
            result = run_evaluator(task, task.root / "program_0", timeout=180)
        finally:
            if old is None:
                os.environ.pop("SCIENCE_SANDBOX", None)
            else:
                os.environ["SCIENCE_SANDBOX"] = old
        self.assertEqual(result.exit_code, 0, result.stdout_tail)
        self.assertAlmostEqual(result.score, 0.47265625, places=6)


class SandboxDefaultTests(unittest.TestCase):
    """Untrusted tasks default to docker; without docker the paper is blocked."""

    def setUp(self):
        self._saved_sandbox = os.environ.pop("SCIENCE_SANDBOX", None)
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)
        os.environ.pop("SCIENCE_SANDBOX", None)
        if self._saved_sandbox is not None:
            os.environ["SCIENCE_SANDBOX"] = self._saved_sandbox

    def _untrusted_grover(self) -> Path:
        copied = self.tmp / "grover-untrusted"
        shutil.copytree(ROOT / "examples" / "quantum-grover", copied)
        spec = json.loads((copied / "spec.json").read_text(encoding="utf-8"))
        spec.pop("trusted", None)
        (copied / "spec.json").write_text(json.dumps(spec), encoding="utf-8")
        return copied

    def test_untrusted_no_docker_sandbox_blocked(self):
        from dirgha_science.loop import run_loop

        with patch("dirgha_science.loop.docker_available", return_value=False):
            result = run_loop(self._untrusted_grover(), "grover", self.tmp / "runs-u",
                              key=b"k", max_steps=2)
        self.assertTrue(result["sandbox_blocked"])
        self.assertTrue(result["verified"])
        self.assertNotIn("SCIENCE_SANDBOX", os.environ)  # never set (docker unavailable)
        run_dir = Path(result["run_dir"])
        events = (run_dir / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn("sandbox_unavailable", events)
        record = next(json.loads(line) for line in events.splitlines()
                      if '"sandbox_unavailable"' in line)
        self.assertIn("reason", record["payload"])
        paper = (run_dir / "paper" / "paper.md").read_text(encoding="utf-8")
        self.assertIn("BLOCKED", paper)

    def test_untrusted_no_docker_via_sandbox_module_patch(self):
        # Patching dirgha_science.sandbox.docker_available must work too.
        from dirgha_science.loop import run_loop

        with patch("dirgha_science.sandbox.docker_available", return_value=False):
            result = run_loop(self._untrusted_grover(), "grover", self.tmp / "runs-u2",
                              key=b"k", max_steps=2)
        self.assertTrue(result["sandbox_blocked"])
        events = (Path(result["run_dir"]) / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn("sandbox_unavailable", events)

    def test_trusted_grover_unchanged_no_sandbox_block(self):
        from dirgha_science.loop import run_loop

        with patch("dirgha_science.loop.docker_available", return_value=False):
            result = run_loop(ROOT / "examples" / "quantum-grover", "grover",
                              self.tmp / "runs-t", key=b"k", max_steps=2)
        self.assertIn("sandbox_blocked", result)
        self.assertFalse(result["sandbox_blocked"])
        self.assertTrue(result["verified"])
        run_dir = Path(result["run_dir"])
        events = (run_dir / "events.jsonl").read_text(encoding="utf-8")
        self.assertNotIn("sandbox_unavailable", events)
        paper = (run_dir / "paper" / "paper.md").read_text(encoding="utf-8")
        self.assertNotIn("BLOCKED", paper)

    def test_docker_available_cached(self):
        from dirgha_science.sandbox import docker_available

        docker_available.cache_clear()
        try:
            with patch("dirgha_science.sandbox.shutil.which", return_value="/bin/docker"), \
                    patch("dirgha_science.sandbox.subprocess.run",
                          return_value=Mock(returncode=0)) as run_mock:
                self.assertTrue(docker_available())
                self.assertTrue(docker_available())
                self.assertEqual(run_mock.call_count, 1)  # cached: probed once
            docker_available.cache_clear()
            with patch("dirgha_science.sandbox.shutil.which", return_value="/bin/docker"), \
                    patch("dirgha_science.sandbox.subprocess.run",
                          return_value=Mock(returncode=1)):
                self.assertFalse(docker_available())
            docker_available.cache_clear()
            with patch("dirgha_science.sandbox.shutil.which", return_value=None):
                self.assertFalse(docker_available())
        finally:
            docker_available.cache_clear()


if __name__ == "__main__":
    unittest.main()
