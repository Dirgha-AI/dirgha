import importlib.util
import json
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))

from dirgha_science import signing
from dirgha_science.envelope import RunEnvelope
from dirgha_science.loop import run_loop
from dirgha_science.task import load_task

HAS_CRYPTO = importlib.util.find_spec("cryptography") is not None


@unittest.skipUnless(HAS_CRYPTO, "cryptography not installed")
class InspectorTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))
        self.runs = self.tmp / "runs"
        priv_pem, pub_pem = signing.generate_keypair()
        self.pub_pem = pub_pem
        result = run_loop(ROOT / "examples" / "quantum-grover", "grover",
                          self.runs, ed25519_private=signing.load_private(priv_pem),
                          ed25519_public=signing.load_public(pub_pem), max_steps=2)
        self.assertTrue(result["verified"])
        self.run_name = Path(result["run_dir"]).name
        from inspector import create_server

        self.server = create_server(self.runs, port=0, pubkey=pub_pem)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _get(self, path):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=10) as r:
            return json.loads(r.read().decode("utf-8"))

    def _verify(self, task, run, port=None):
        req = urllib.request.Request(
            f"http://127.0.0.1:{port or self.port}/api/verify",
            data=json.dumps({"task": task, "run": run}).encode(),
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read().decode("utf-8"))

    def test_list_and_verify_endpoints(self):
        runs = self._get("/api/runs")
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["task"], "quantum-grover")
        verdict = self._verify("quantum-grover", self.run_name)
        self.assertTrue(verdict["ok"], verdict)
        self.assertEqual(verdict["trust"], "ed25519-verified")
        self.assertEqual(verdict["evidence"], "verified")

    def test_path_traversal_rejected(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._get("/api/run?task=..&run=etc")
        self.assertIn(ctx.exception.code, (403, 404))

    def test_forged_unsigned_rejected(self):
        task = load_task(ROOT / "examples" / "quantum-grover")
        forged = self.runs / "quantum-grover" / "forged"
        env = RunEnvelope(forged, task, agent="attacker", model="x")
        env.record("sealed_evaluation_best", {"score": 999.0})
        env.write_receipt(key=None)
        verdict = self._verify("quantum-grover", "forged")
        self.assertFalse(verdict["ok"])
        self.assertTrue(verdict["errors"])

    def test_run_dir_pubkey_is_not_a_trust_root(self):
        task = load_task(ROOT / "examples" / "quantum-grover")
        attacker_priv_pem, attacker_pub_pem = signing.generate_keypair()
        attacker_run = self.runs / "quantum-grover" / "attacker"
        env = RunEnvelope(attacker_run, task, agent="attacker", model="x")
        env.record("sealed_evaluation_best", {"score": 999.0})
        env.write_receipt(ed25519_key=signing.load_private(attacker_priv_pem))
        (attacker_run / "evidence" / "pubkey.pem").write_bytes(attacker_pub_pem)
        verdict = self._verify("quantum-grover", "attacker")
        self.assertFalse(verdict["ok"])
        self.assertNotEqual(verdict["trust"], "ed25519-verified")

    def test_no_trust_root_fails_closed(self):
        from inspector import create_server

        server = create_server(self.runs, port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            verdict = self._verify("quantum-grover", self.run_name,
                                   port=server.server_address[1])
            self.assertFalse(verdict["ok"])
            self.assertTrue(verdict["errors"])
        finally:
            server.shutdown()


if __name__ == "__main__":
    unittest.main()
