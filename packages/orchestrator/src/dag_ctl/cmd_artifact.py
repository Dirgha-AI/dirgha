import sys

from . import cas
from .db import LOCAL_ACTOR, DagError, session


def _cmd_put(args):
    with session(args.state_dir) as conn:
        options = {
            "expected_sha256": args.sha256, "expected_size": args.size, "content_type": args.content_type,
            "retention_class": args.retention_class, "uploader_did": args.uploader, "chunk_size": args.chunk_size,
        }
        if args.file == "-":
            return cas.put_stream(conn, args.state_dir, sys.stdin.buffer, **options)
        return cas.put_file(conn, args.state_dir, args.file, **options)


def _cmd_get(args):
    with session(args.state_dir) as conn:
        if args.page:
            data = cas.read_page(conn, args.state_dir, args.sha256, offset=args.offset, length=args.length)
            return {"sha256": args.sha256, "offset": args.offset, "length": len(data), "data_hex": data.hex()}
        if not args.out:
            raise DagError("validation_error", "artifact get requires --out PATH or --page")
        return cas.extract_to(conn, args.state_dir, args.sha256, args.out)


def _cmd_stat(args):
    with session(args.state_dir) as conn:
        return cas.object_manifest(conn, args.sha256)


def _cmd_verify(args):
    with session(args.state_dir) as conn:
        return cas.verify_artifact(conn, args.state_dir, args.sha256)


def _cmd_freeze(args):
    with session(args.state_dir) as conn:
        return cas.freeze_output(conn, args.state_dir, args.node, args.name, args.sha256)


def _cmd_outputs(args):
    with session(args.state_dir) as conn:
        return {"outputs": cas.list_outputs(conn, args.node)}


def register(subparsers):
    parser = subparsers.add_parser("artifact", help="content-addressed artifact storage and streaming")
    sub = parser.add_subparsers(dest="artifact_command", required=True)
    put = sub.add_parser("put", help="stream a file or stdin into the content-addressed store")
    put.add_argument("--file", required=True)
    put.add_argument("--sha256", help="expected whole-content digest")
    put.add_argument("--size", type=int, help="expected byte length")
    put.add_argument("--content-type", default=cas.DEFAULT_CONTENT_TYPE)
    put.add_argument("--retention-class", default=cas.DEFAULT_RETENTION)
    put.add_argument("--uploader", default=LOCAL_ACTOR)
    put.add_argument("--chunk-size", type=int, default=cas.MAX_CHUNK_BYTES)
    put.set_defaults(handler=_cmd_put)
    get = sub.add_parser("get", help="stream an artifact to a file or return one bounded page")
    get.add_argument("sha256")
    get.add_argument("--out")
    get.add_argument("--page", action="store_true")
    get.add_argument("--offset", type=int, default=0)
    get.add_argument("--length", type=int, default=cas.MAX_CHUNK_BYTES)
    get.set_defaults(handler=_cmd_get)
    stat = sub.add_parser("stat", help="show an artifact manifest")
    stat.add_argument("sha256")
    stat.set_defaults(handler=_cmd_stat)
    verify = sub.add_parser("verify", help="verify every chunk and the whole digest")
    verify.add_argument("sha256")
    verify.set_defaults(handler=_cmd_verify)
    freeze = sub.add_parser("freeze", help="freeze one node output at an artifact digest")
    freeze.add_argument("--node", required=True)
    freeze.add_argument("--name", required=True)
    freeze.add_argument("--sha256", required=True)
    freeze.set_defaults(handler=_cmd_freeze)
    outputs = sub.add_parser("outputs", help="list frozen outputs for a node")
    outputs.add_argument("--node", required=True)
    outputs.set_defaults(handler=_cmd_outputs)
