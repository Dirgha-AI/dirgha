import argparse, importlib, json, pkgutil, sqlite3, sys
from pathlib import Path

from . import db
from .db import DagError

def build_parser():
    parser = argparse.ArgumentParser(prog="dag", description="Dirgha DAG control plane")
    parser.add_argument("--state-dir", required=True, help="service-owned state directory (SQLite at <state-dir>/db)")
    parser.add_argument("--json", action="store_true", dest="as_json", help="emit one JSON result")
    sub = parser.add_subparsers(dest="command", required=True)
    db.register(sub)
    for info in sorted(pkgutil.iter_modules([str(Path(__file__).resolve().parent)]), key=lambda m: m.name):
        if info.name.startswith("cmd_"):
            importlib.import_module(f"{__package__}.{info.name}").register(sub)
    return parser

def _fail(args, code, message, details=None):
    as_json = getattr(args, "as_json", False)
    payload = {"ok": False, "error": {"code": code, "message": message, "details": details or {}}}
    print(json.dumps(payload, sort_keys=True, indent=None if as_json else 2), file=sys.stdout if as_json else sys.stderr)
    return 1

def main(argv=None):
    args = build_parser().parse_args(argv)
    handler = getattr(args, "handler", None)
    if handler is None: return _fail(args, "missing_handler", f"no handler registered for {args.command}")
    try:
        result = handler(args)
    except DagError as exc:
        return _fail(args, exc.code, exc.message, exc.details)
    except sqlite3.Error as exc:
        return _fail(args, "db_busy" if any(w in str(exc).lower() for w in ("locked", "busy")) else "db_error", str(exc))
    print(json.dumps({"ok": True, "result": result}, sort_keys=True, indent=None if args.as_json else 2))
    return 0
