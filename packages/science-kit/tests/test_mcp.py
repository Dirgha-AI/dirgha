import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science import signing
from dirgha_science.envelope import RunEnvelope
from dirgha_science.loop import run_loop
from dirgha_science.task import load_task

HAS_CRYPTO = importlib.util.find_spec("cryptography") is not None


class McpTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _session(self, env_extra=None):
        env = dict(os.environ)
        env.pop("SCIENCE_PUBKEY_FILE", None)
        if env_extra:
            env.update(env_extra)
        proc = subprocess.Popen(
            [sys.executable, str(ROOT / "tools" / "science_mcp.py")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)
        return proc

    def _call(self, proc, obj):
        proc.stdin.write(json.dumps(obj) + "\n")
        proc.stdin.flush()
        return json.loads(proc.stdout.readline())

    @unittest.skipUnless(HAS_CRYPTO, "cryptography not installed")
    def test_mcp_verify_and_problems_tools(self):
        priv_pem, pub_pem = signing.generate_keypair()
        pub_file = self.tmp / "pubkey.pem"
        pub_file.write_bytes(pub_pem)
        result = run_loop(ROOT / "examples" / "quantum-grover", "grover",
                          self.tmp / "runs", ed25519_private=signing.load_private(priv_pem),
                          ed25519_public=signing.load_public(pub_pem), max_steps=4)
        self.assertTrue(result["verified"])
        proc = self._session({"SCIENCE_PUBKEY_FILE": str(pub_file)})
        try:
            init = self._call(proc, {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                     "params": {}})
            self.assertEqual(init["result"]["serverInfo"]["name"], "science-kit")
            listed = self._call(proc, {"jsonrpc": "2.0", "id": 2, "method": "tools/list",
                                       "params": {}})
            names = [t["name"] for t in listed["result"]["tools"]]
            self.assertIn("science_verify", names)
            verified = self._call(proc, {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                                         "params": {"name": "science_verify",
                                                    "arguments": {
                                                        "run_dir": result["run_dir"],
                                                        "task_dir": str(ROOT / "examples" / "quantum-grover")}}})
            payload = json.loads(verified["result"]["content"][0]["text"])
            self.assertTrue(payload["ok"], payload)
            self.assertEqual(payload["trust"], "ed25519-verified")
            self.assertEqual(payload["seal"], "verified")
            self.assertEqual(payload["evidence"], "verified")
            problems = self._call(proc, {"jsonrpc": "2.0", "id": 4, "method": "tools/call",
                                         "params": {"name": "science_problems", "arguments": {}}})
            plist = json.loads(problems["result"]["content"][0]["text"])["problems"]
            self.assertTrue(any(p["id"] == "quantum-evidence-pack" for p in plist))
        finally:
            proc.stdin.close()
            proc.wait(timeout=30)

    @unittest.skipUnless(HAS_CRYPTO, "cryptography not installed")
    def test_mcp_rejects_forged_unsigned_and_missing_pubkey(self):
        _, pub_pem = signing.generate_keypair()
        pub_file = self.tmp / "pubkey.pem"
        pub_file.write_bytes(pub_pem)
        forged = self.tmp / "forged"
        task = load_task(ROOT / "examples" / "quantum-grover")
        env = RunEnvelope(forged, task, agent="attacker", model="x")
        env.record("sealed_evaluation_best", {"score": 999.0})
        env.write_receipt(key=None)
        for env_extra in ({"SCIENCE_PUBKEY_FILE": str(pub_file)}, None):
            with self.subTest(configured=env_extra is not None):
                proc = self._session(env_extra)
                try:
                    response = self._call(proc, {
                        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                        "params": {"name": "science_verify",
                                   "arguments": {"run_dir": str(forged)}}})
                    payload = json.loads(response["result"]["content"][0]["text"])
                    self.assertFalse(payload["ok"])
                    self.assertEqual(payload["trust"], "chain-only")
                    self.assertTrue(payload["errors"])
                finally:
                    proc.stdin.close()
                    proc.wait(timeout=30)


if __name__ == "__main__":
    unittest.main()
