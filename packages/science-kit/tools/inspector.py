"""Standalone Science inspector server (stdlib only, loopback-bound).

Serves a minimal single-page UI over a runs/ tree plus JSON endpoints:
  GET  /api/runs                    list runs with scheme/head
  GET  /api/run?task=X&run=Y        manifest + receipt + event timeline
  POST /api/verify {task, run}      offline chain verify (Ed25519 if pubkey present)
This is the data layer the Dirgha desktop Science view will embed post-merge
(docs/DESKTOP-INSPECTOR.md). Read-only; paths confined to the runs root.
"""
from __future__ import annotations

import argparse
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from science_kit.envelope import verify_run

PAGE = """<!doctype html><title>Dirgha Science Inspector</title>
<h1>Dirgha Science Inspector</h1><div id=list>loading…</div><pre id=detail></pre>
<script>
async function load(){const r=await fetch('/api/runs');const runs=await r.json();
 document.getElementById('list').innerHTML=runs.map(x=>
 `<div><button onclick="show('${x.task}','${x.run}')">${x.task}/${x.run}</button> ${x.scheme} ${x.head.slice(0,12)}</div>`).join('')||'no runs';}
async function show(t,run){const r=await fetch(`/api/run?task=${t}&run=${run}`);const d=await r.json();
 const v=await (await fetch('/api/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({task:t,run})})).json();
 document.getElementById('detail').textContent=JSON.stringify({detail:d,verify:v},null,2);}
load();</script>"""


def make_handler(runs_root: Path):
    root = runs_root.resolve()

    def safe_run(task: str, run: str) -> Path:
        target = (root / task / run).resolve()
        if not target.is_relative_to(root):
            raise PermissionError("path escapes runs root")
        return target

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # quiet
            pass

        def _json(self, obj, code=200):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            parsed = urlparse(self.path)
            if parsed.path == "/":
                body = PAGE.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif parsed.path == "/api/runs":
                runs = []
                if root.is_dir():
                    for receipt in sorted(root.rglob("receipt.json")):
                        data = json.loads(receipt.read_text(encoding="utf-8"))
                        runs.append({"task": receipt.parent.parent.name,
                                     "run": receipt.parent.name,
                                     "scheme": data.get("scheme"),
                                     "head": data.get("head_hash", "")})
                self._json(runs)
            elif parsed.path == "/api/run":
                qs = parse_qs(parsed.query)
                try:
                    d = safe_run(qs["task"][0], qs["run"][0])
                except Exception as exc:
                    self._json({"error": str(exc)}, 403)
                    return
                manifest = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
                receipt = json.loads((d / "receipt.json").read_text(encoding="utf-8"))
                events = [json.loads(line) for line in
                          (d / "events.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
                self._json({"manifest": manifest, "receipt": receipt,
                            "events": [{"seq": e.get("seq"), "type": e.get("type"),
                                        "ts": e.get("ts"), "payload": e.get("payload")}
                                       for e in events]})
            else:
                self._json({"error": "not found"}, 404)

        def do_POST(self):
            if urlparse(self.path).path != "/api/verify":
                self._json({"error": "not found"}, 404)
                return
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
            try:
                d = safe_run(body["task"], body["run"])
            except Exception as exc:
                self._json({"error": str(exc)}, 403)
                return
            pub = None
            pub_path = d / "evidence" / "pubkey.pem"
            if pub_path.is_file():
                try:
                    from science_kit import signing

                    pub = signing.load_public(pub_path.read_bytes())
                except Exception:
                    pub = None
            self._json(verify_run(d, public_key=pub).to_dict())

    return Handler


def create_server(runs_root: str | Path, port: int = 0) -> ThreadingHTTPServer:
    return ThreadingHTTPServer(("127.0.0.1", port), make_handler(Path(runs_root)))


def main() -> int:
    ap = argparse.ArgumentParser(description="Science Kit inspector (loopback, read-only)")
    ap.add_argument("--runs", default="runs")
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    server = create_server(args.runs, port=args.port)
    print(f"inspector on http://127.0.0.1:{server.server_address[1]} (runs: {args.runs})")
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
