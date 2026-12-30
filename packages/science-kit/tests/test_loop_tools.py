"""Loop <-> tool-registry wiring: budget_check gate stops the loop, history sealed."""
import json
import shutil
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

from dirgha_science.loop import run_loop
from dirgha_science.toolregistry import ToolRegistry, ToolSpec


def _registry(allowing: bool) -> ToolRegistry:
    reg = ToolRegistry()
    reg.register(ToolSpec("budget_check", "step gate", {"required": ["step"]},
                          lambda args: {"allowed": allowing} if allowing else (_ for _ in ()).throw(RuntimeError("budget exhausted"))))
    return reg


class LoopToolsTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_allowing_registry_lets_loop_run_and_seals_history(self):
        result = run_loop(ROOT / "examples" / "quantum-grover", "grover",
                          self.tmp / "runs", key=b"test-key", max_steps=2,
                          tools=_registry(True))
        self.assertTrue(result["verified"])
        hist = Path(result["run_dir"]) / "evidence" / "tools-history.json"
        self.assertTrue(hist.is_file())
        entries = json.loads(hist.read_text())
        self.assertTrue(entries and all(e["name"] == "budget_check" for e in entries))

    def test_blocking_registry_stops_loop_before_propose(self):
        reg = _registry(False)
        result = run_loop(ROOT / "examples" / "quantum-grover", "grover",
                          self.tmp / "runs2", key=b"test-key", max_steps=3, tools=reg)
        self.assertTrue(result["verified"])  # receipt still sealed honestly
        self.assertEqual(result["steps"], 0)


if __name__ == "__main__":
    unittest.main()
