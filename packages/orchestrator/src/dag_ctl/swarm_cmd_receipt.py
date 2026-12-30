from pathlib import Path

from . import db, swarm_receipts
from .db import fail
from .models import canonical_sha256


def _spec_sha256(path):
    if path is None:
        return None
    spec_path = Path(path)
    if not spec_path.is_file():
        fail("file_not_found", f"spec file not found: {spec_path}")
    try:
        from . import swarm_spec
    except ImportError:
        try:
            import yaml
            doc = yaml.safe_load(spec_path.read_text(encoding="utf-8"))
        except Exception as exc:
            fail("invalid_yaml", f"cannot parse spec file: {exc}")
        if not isinstance(doc, dict):
            fail("validation_error", "spec document must be a mapping")
        return "sha256:" + canonical_sha256(doc)
    return swarm_spec.spec_sha256(swarm_spec.validate_spec(swarm_spec.load_spec(spec_path)))


def _cmd_export(args):
    spec_sha256 = _spec_sha256(args.spec)
    with db.session(args.state_dir) as conn:
        return swarm_receipts.export_bundle(conn, args.root, args.out, spec_sha256=spec_sha256)


def _cmd_verify(args):
    return swarm_receipts.verify_export(args.dir)


def register(swarm_subparsers):
    export = swarm_subparsers.add_parser("export", help="export receipts, messages and a manifest for offline verify")
    export.add_argument("--root", required=True)
    export.add_argument("--out", required=True)
    export.add_argument("--spec")
    export.set_defaults(handler=_cmd_export)
    verify = swarm_subparsers.add_parser("verify", help="verify an exported bundle offline")
    verify.add_argument("--dir", required=True)
    verify.set_defaults(handler=_cmd_verify)
