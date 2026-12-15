import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from science_kit.loop import run_loop


class McpTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_mcp_verify_and_problems_tools(self):
        result = run_loop(ROOT / "examples" / "quantum-grover", "grover",
                          self.tmp / "runs", key=b"test-key", max_steps=4)
        self.assertTrue(result["verified"])
        proc = subprocess.Popen(
            [sys.executable, str(ROOT / "tools" / "science_mcp.py")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            def call(obj):
                proc.stdin.write(json.dumps(obj) + "\n")
                proc.stdin.flush()
                return json.loads(proc.stdout.readline())

            init = call({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
            self.assertEqual(init["result"]["serverInfo"]["name"], "science-kit")
            listed = call({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
            names = [t["name"] for t in listed["result"]["tools"]]
            self.assertIn("science_verify", names)
            verified = call({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                             "params": {"name": "science_verify",
                                        "arguments": {"run_dir": result["run_dir"]}}})
            payload = json.loads(verified["result"]["content"][0]["text"])
            self.assertTrue(payload["ok"])
            problems = call({"jsonrpc": "2.0", "id": 4, "method": "tools/call",
                             "params": {"name": "science_problems", "arguments": {}}})
            plist = json.loads(problems["result"]["content"][0]["text"])["problems"]
            self.assertTrue(any(p["id"] == "quantum-evidence-pack" for p in plist))
        finally:
            proc.stdin.close()
            proc.wait(timeout=30)


if __name__ == "__main__":
    unittest.main()
