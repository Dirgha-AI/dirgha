import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science.problems import load_registry, render_board, update_status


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

    def test_require_signed_board_filter(self):
        import importlib.util

        if importlib.util.find_spec("cryptography") is None:
            self.skipTest("cryptography not installed")
        from dirgha_science import signing
        from dirgha_science.problems import ProblemRecord, sign_record, verify_record

        priv_pem, pub_pem = signing.generate_keypair()
        pub = signing.load_public(pub_pem)
        signed = sign_record(ProblemRecord(id="signed-one", title="S", domain="d",
                                           task_dir="examples/x", metric="score",
                                           direction="maximize"),
                             signing.load_private(priv_pem))
        unsigned = ProblemRecord(id="unsigned-one", title="U", domain="d",
                                 task_dir="examples/y", metric="score",
                                 direction="maximize")
        board = render_board([signed, unsigned], require_signed=True, public_key=pub)
        self.assertIn("signed-one", board)
        self.assertNotIn("unsigned-one", board)
        self.assertTrue(verify_record(signed, pub))

    def test_status_update_roundtrip(self):
        dest = self.tmp / "problems.json"
        shutil.copyfile(ROOT / "problems.json", dest)
        updated = update_status("quantum-grover", "solved", "runs/quantum-grover/test", path=dest)
        self.assertEqual(updated.status, "solved")
        reloaded = {r.id: r for r in load_registry(dest)}
        self.assertEqual(reloaded["quantum-grover"].evidence_ref, "runs/quantum-grover/test")


if __name__ == "__main__":
    unittest.main()
