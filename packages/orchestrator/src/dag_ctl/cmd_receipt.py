from . import intents
from .db import session


def _verify(args):
    with session(args.state_dir) as conn:
        if args.root:
            return intents.verify_receipt_chain(conn, args.root)
        roots = [row[0] for row in conn.execute("SELECT DISTINCT root_dag_id FROM receipt_log ORDER BY root_dag_id")]
        results = [intents.verify_receipt_chain(conn, root) for root in roots]
        return {"verified": True, "roots": results, "receipts": sum(item["receipts"] for item in results)}


def register(subparsers):
    parser = subparsers.add_parser("receipt", help="verify append-only receipt chains")
    sub = parser.add_subparsers(dest="receipt_command", required=True)
    verify = sub.add_parser("verify", help="recompute body digests and links of one or all receipt chains")
    verify.add_argument("--root", help="root_dag_id to verify (default: every root in the receipt log)")
    verify.set_defaults(handler=_verify)
