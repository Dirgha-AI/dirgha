"""Minimal MCP (stdio JSON-RPC) server for science-kit — M2 surface.

Tools: science_verify (offline envelope verify), science_inspect (manifest+
receipt summary), science_problems (registry board list).
Run: python tools/science_mcp.py   (newline-delimited JSONRPC on stdin/stdout)
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from science_kit.envelope import verify_run
from science_kit.problems import load_registry

TOOLS = [
    {"name": "science_verify", "description": "Verify a run envelope offline (hash chain + receipt).",
     "inputSchema": {"type": "object", "properties": {"run_dir": {"type": "string"}},
                     "required": ["run_dir"]}},
    {"name": "science_inspect", "description": "Read manifest + receipt summary for a run dir.",
     "inputSchema": {"type": "object", "properties": {"run_dir": {"type": "string"}},
                     "required": ["run_dir"]}},
    {"name": "science_problems", "description": "List registered open problems.",
     "inputSchema": {"type": "object", "properties": {}}},
]


def _call(name: str, arguments: dict) -> dict:
    if name == "science_verify":
        return verify_run(arguments["run_dir"]).to_dict()
    if name == "science_inspect":
        d = Path(arguments["run_dir"])
        manifest = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
        receipt = json.loads((d / "receipt.json").read_text(encoding="utf-8"))
        return {"task_id": manifest.get("task_id"), "agent": manifest.get("agent"),
                "model": manifest.get("model"), "head_hash": receipt.get("head_hash"),
                "scheme": receipt.get("scheme")}
    if name == "science_problems":
        return {"problems": [r.to_dict() for r in load_registry()]}
    raise ValueError(f"unknown tool {name!r}")


def handle(request: dict) -> dict:
    method = request.get("method", "")
    req_id = request.get("id")
    params = request.get("params") or {}
    try:
        if method == "initialize":
            result = {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}},
                      "serverInfo": {"name": "science-kit", "version": "0.2.0.dev0"}}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            result = {"content": [{"type": "text",
                                   "text": json.dumps(_call(params.get("name", ""),
                                                            params.get("arguments") or {}))}]}
        elif method == "ping":
            result = {}
        else:
            return {"jsonrpc": "2.0", "id": req_id,
                    "error": {"code": -32601, "message": f"method not found: {method}"}}
    except Exception as exc:
        return {"jsonrpc": "2.0", "id": req_id,
                "error": {"code": -32000, "message": str(exc)}}
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def main() -> int:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        response = handle(json.loads(line))
        sys.stdout.write(json.dumps(response) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
