"""Minimal MCP (stdio JSON-RPC) server for science-kit — M2 surface.

Tools: science_verify (offline envelope verify), science_inspect (manifest+
receipt summary), science_problems (registry board list).
Run: python tools/science_mcp.py   (newline-delimited JSONRPC on stdin/stdout)
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dirgha_science.envelope import verify_run
from dirgha_science.problems import load_registry

TRUST_ROOT_PATH: str | None = None

TOOLS = [
    {"name": "science_verify", "description": "Verify a run envelope offline against the configured Ed25519 trust root.",
     "inputSchema": {"type": "object", "properties": {"run_dir": {"type": "string"},
                                                      "task_dir": {"type": "string"}},
                     "required": ["run_dir"]}},
    {"name": "science_inspect", "description": "Read manifest + receipt summary for a run dir.",
     "inputSchema": {"type": "object", "properties": {"run_dir": {"type": "string"}},
                     "required": ["run_dir"]}},
    {"name": "science_problems", "description": "List registered open problems.",
     "inputSchema": {"type": "object", "properties": {}}},
]


def _load_trust_root():
    """Load the configured Ed25519 trust root; never trust a run-dir key."""
    path = TRUST_ROOT_PATH or os.environ.get("SCIENCE_PUBKEY_FILE")
    if not path:
        return None, "trust root pubkey not configured (set SCIENCE_PUBKEY_FILE or --pubkey)"
    try:
        from dirgha_science import signing

        return signing.load_public(Path(path).read_bytes()), None
    except Exception as exc:
        return None, f"trust root pubkey unreadable: {exc}"


def _call(name: str, arguments: dict) -> dict:
    if name == "science_verify":
        pub, err = _load_trust_root()
        if err:
            return {"ok": False, "errors": [err], "head_hash": None,
                    "trust": "chain-only", "seal": "unchecked", "evidence": "unchecked"}
        report = verify_run(arguments["run_dir"], public_key=pub,
                            task_dir=arguments.get("task_dir"))
        payload = report.to_dict()
        if payload["trust"] != "ed25519-verified":
            payload["ok"] = False
            msg = "receipt not ed25519-verified by configured trust root"
            if msg not in payload["errors"]:
                payload["errors"].append(msg)
        return payload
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


def main(argv: list[str] | None = None) -> int:
    global TRUST_ROOT_PATH
    ap = argparse.ArgumentParser(description="Science MCP server (stdio JSON-RPC)")
    ap.add_argument("--pubkey", default=None, help="Ed25519 trust root PEM (or SCIENCE_PUBKEY_FILE)")
    args = ap.parse_args(argv)
    TRUST_ROOT_PATH = args.pubkey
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
