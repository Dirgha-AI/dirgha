import hashlib, json
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from . import evidence, streamer
from .db import DagError, fail, session


def _load_private_key(path):
    p = Path(path)
    if not p.is_file():
        fail("private_key_not_found", f"private key file not found: {path}")
    try:
        return Ed25519PrivateKey.from_private_bytes(bytes.fromhex(p.read_text(encoding="utf-8").strip()))
    except (ValueError, OSError) as exc:
        fail("invalid_private_key", f"expected a 32-byte hex Ed25519 seed: {exc}")


def _spec(args):
    path = Path(args.file)
    if not path.is_file():
        fail("file_not_found", f"evidence spec not found: {path}")
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        fail("invalid_json", f"cannot parse evidence spec: {exc}")
    if not isinstance(doc, dict):
        fail("validation_error", "evidence spec must be a JSON object")
    return doc


def _seal(args):
    spec = _spec(args)
    stream_path = spec.pop("stream_path", None)
    key_path = spec.pop("private_key_path", None)
    signer_key_id = spec.pop("signer_key_id", None)
    if not isinstance(stream_path, str) or not Path(stream_path).is_file():
        fail("validation_error", "stream_path must name an existing file")
    if not isinstance(key_path, str):
        fail("validation_error", "private_key_path is required")
    if not isinstance(signer_key_id, str) or not signer_key_id:
        fail("validation_error", "signer_key_id is required")
    allowed = {
        "root_dag_id", "node_id", "node_version", "attempt_id", "epoch", "kind",
        "base_tree_sha256", "head_git_commit", "patch_sha256", "toolchain_sha256",
        "image_sha256", "sandbox_attestation_sha256", "command", "producer_did",
        "before_fixture", "negative_controls", "result", "retention_class",
        "evidence_id", "chunk_size", "spool_limit",
    }
    unknown = sorted(set(spec) - allowed)
    if unknown:
        fail("validation_error", "evidence spec has unknown fields", fields=unknown)
    required = (
        "root_dag_id", "node_id", "attempt_id", "epoch", "kind", "base_tree_sha256",
        "head_git_commit", "patch_sha256", "toolchain_sha256", "image_sha256",
        "sandbox_attestation_sha256", "command", "producer_did", "before_fixture",
    )
    missing = [name for name in required if name not in spec]
    if missing:
        fail("validation_error", "evidence spec is missing required fields", fields=missing)
    spec.setdefault("node_version", 1)
    if "negative_controls" not in spec:
        spec["negative_controls"] = list(evidence.DEFAULT_NEGATIVE_CONTROLS)
    options = {k: v for k, v in spec.items() if k not in ("chunk_size", "spool_limit")}
    private_key = _load_private_key(key_path)
    with session(args.state_dir) as conn:
        with Path(stream_path).open("rb") as stream:
            body = evidence.seal_evidence(
                conn,
                private_key=private_key,
                signer_key_id=signer_key_id,
                stream=stream,
                chunk_size=spec.get("chunk_size", streamer.MAX_CHUNK_BYTES),
                spool_limit=spec.get("spool_limit", 2 * streamer.MAX_CHUNK_BYTES),
                **options,
            )
        return {
            "evidence_id": body["evidence_id"],
            "root_dag_id": body["root_dag_id"],
            "node_id": body["node_id"],
            "kind": body["kind"],
            "content_sha256": body["content_sha256"],
            "producer_did": body["producer_did"],
            "result": body["result"],
        }


def _content_sha256(conn, chunks):
    digest, offset = hashlib.sha256(), 0
    while True:
        page = streamer.read_stream(conn, chunks, offset=offset, length=streamer.MAX_CHUNK_BYTES)
        if not page:
            break
        digest.update(page)
        offset += len(page)
    return "sha256:" + digest.hexdigest()


def _verify(args):
    with session(args.state_dir) as conn:
        row = evidence.get_evidence(conn, args.root, args.evidence)
        body = row["body"]
        evidence.verify_evidence(body, {args.signer_key_id: args.pubkey_hex}, args.signer_key_id)
        actual = _content_sha256(conn, body["chunks"])
        if actual != body["content_sha256"]:
            fail("evidence_content_mismatch", "stored evidence content does not match its envelope digest", expected=body["content_sha256"], actual=actual)
        if row["content_sha256"] != body["content_sha256"]:
            fail("evidence_content_mismatch", "stored evidence row does not match its envelope digest")
        return {
            "evidence_id": row["evidence_id"],
            "node_id": row["node_id"],
            "kind": row["kind"],
            "producer_did": row["producer_did"],
            "content_sha256": row["content_sha256"],
            "verified": True,
        }


def _list(args):
    with session(args.state_dir) as conn:
        rows = conn.execute(
            "SELECT evidence_id, node_id, node_version, kind, producer_did, content_sha256, signer_key_id, body_json, created_at_ms FROM evidence_envelopes WHERE root_dag_id=? ORDER BY created_at_ms, evidence_id",
            (args.root,),
        ).fetchall()
        items = []
        for row in rows:
            node_id = row["node_id"]
            if args.node and node_id != args.node:
                continue
            body = json.loads(row["body_json"])
            items.append({
                "evidence_id": row["evidence_id"],
                "node_id": node_id,
                "node_version": row["node_version"],
                "kind": row["kind"],
                "producer_did": row["producer_did"],
                "result": body.get("result"),
                "signer_key_id": row["signer_key_id"],
                "content_sha256": row["content_sha256"],
            })
        return {"root_dag_id": args.root, "evidence": items}


def register(subparsers):
    parser = subparsers.add_parser("evidence", help="seal, verify and list signed evidence envelopes")
    sub = parser.add_subparsers(dest="evidence_command", required=True)
    seal = sub.add_parser("seal", help="seal one signed evidence envelope from a JSON spec and a content file")
    seal.add_argument("--file", required=True, help="evidence spec JSON (includes stream_path, private_key_path, signer_key_id)")
    seal.set_defaults(handler=_seal)
    verify = sub.add_parser("verify", help="verify one stored evidence envelope signature and content digest")
    verify.add_argument("--root", required=True)
    verify.add_argument("--evidence", required=True)
    verify.add_argument("--signer-key-id", required=True)
    verify.add_argument("--pubkey-hex", required=True)
    verify.set_defaults(handler=_verify)
    listing = sub.add_parser("list", help="list evidence envelopes for one root")
    listing.add_argument("--root", required=True)
    listing.add_argument("--node")
    listing.set_defaults(handler=_list)
