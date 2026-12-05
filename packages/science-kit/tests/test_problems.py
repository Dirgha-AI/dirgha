import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from science_kit.problems import load_registry, render_board, update_status


class ProblemsTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_seed_registry_loads_and_renders(self):
        records = load_registry()
        ids = {r.id for r in records}
        self.assertIn("circpack5", ids)
        self.assertIn("quantum-grover", ids)
        board = render_board(records)
        self.assertIn("circpack5", board)
        self.assertIn("quantum-grover", board)

    def test_status_update_roundtrip(self):
        dest = self.tmp / "problems.json"
        shutil.copyfile(ROOT / "problems.json", dest)
        updated = update_status("quantum-grover", "solved", "runs/quantum-grover/test", path=dest)
        self.assertEqual(updated.status, "solved")
        reloaded = {r.id: r for r in load_registry(dest)}
        self.assertEqual(reloaded["quantum-grover"].evidence_ref, "runs/quantum-grover/test")


if __name__ == "__main__":
    unittest.main()
