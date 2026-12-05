import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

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
        from science_kit.task import load_task, run_evaluator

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


if __name__ == "__main__":
    unittest.main()
