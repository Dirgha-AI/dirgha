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

from science_kit.loop import run_loop


class InspectorTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))
        self.runs = self.tmp / "runs"
        result = run_loop(ROOT / "examples" / "quantum-grover", "grover",
                          self.runs, key=b"test-key", max_steps=3)
        self.assertTrue(result["verified"])
        self.run_name = Path(result["run_dir"]).name
        from inspector import create_server

        self.server = create_server(self.runs, port=0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _get(self, path):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=10) as r:
            return json.loads(r.read().decode("utf-8"))

    def test_list_and_verify_endpoints(self):
        runs = self._get("/api/runs")
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["task"], "quantum-grover")
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/api/verify",
            data=json.dumps({"task": "quantum-grover", "run": self.run_name}).encode(),
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=10) as r:
            verdict = json.loads(r.read().decode("utf-8"))
        self.assertTrue(verdict["ok"])

    def test_path_traversal_rejected(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._get("/api/run?task=..&run=etc")
        self.assertIn(ctx.exception.code, (403, 404))


if __name__ == "__main__":
    unittest.main()
