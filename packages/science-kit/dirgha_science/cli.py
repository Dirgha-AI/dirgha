"""dirgha-science CLI: init / conformance / run / verify / pack / paper.

P0 `run` executes the sealed evaluator on the baseline program and records a
signed, hash-chained envelope (agent loop lands in P1). Budget ledger records
honest zeros for model spend in agent-less runs.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from .envelope import RunEnvelope, verify_run
from .evidence import build_pack
from .problems import REGISTRY_PATH, load_registry, render_board
from .task import check_conformance, load_task, run_evaluator

SPEC_TEMPLATE = {
    "task_id": "my-task",
    "version": "0.1.0",
    "metric": "score",
    "direction": "maximize",
    "budgets": {"tokens": 0, "usd": 0.0, "wallclock_s": 600},
    "seeds": [1],
    "policy_ref": None,
}
EVALUATE_TEMPLATE = '''"""Sealed evaluator template: score a program dir, print {"score": x}."""
import json, subprocess, sys
from pathlib import Path

def main() -> int:
    program = Path(sys.argv[1])
    proc = subprocess.run([sys.executable, str(program / "main.py")],
                          capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        print(json.dumps({"score": 0.0, "error": proc.stderr[-200:]}))
        return 2
    print(json.dumps({"score": float(proc.stdout.strip())}))
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
'''


def _load_key(key_file: str | None) -> bytes | None:
    if key_file:
        return Path(key_file).read_bytes()
    env = os.environ.get("SCIENCE_KIT_KEY")
    return env.encode("utf-8") if env else None


def cmd_init(args) -> int:
    root = Path(args.dir)
    (root / "program_0").mkdir(parents=True, exist_ok=True)
    (root / "broken_program").mkdir(parents=True, exist_ok=True)
    (root / "task.md").write_text(
        f"# {args.task_id}\n\nGoal, rubric, and editable files go here. "
        "Agents may read this file and program dirs; evaluate.py is sealed.\n", encoding="utf-8")
    (root / "evaluate.py").write_text(EVALUATE_TEMPLATE, encoding="utf-8")
    spec = dict(SPEC_TEMPLATE, task_id=args.task_id)
    (root / "spec.json").write_text(json.dumps(spec, indent=2) + "\n", encoding="utf-8")
    (root / "program_0" / "main.py").write_text('print("1.0")\n', encoding="utf-8")
    (root / "broken_program" / "main.py").write_text('print("0.0")\n', encoding="utf-8")
    print(f"initialized task at {root}")
    return 0


def cmd_conformance(args) -> int:
    task = load_task(args.task_dir)
    report = check_conformance(task)
    print(json.dumps(report.to_dict(), indent=2))
    return 0 if report.passed else 1


def cmd_run(args) -> int:
    task = load_task(args.task_dir)
    start = time.perf_counter()
    report = check_conformance(task)
    if not report.passed:
        print(json.dumps({"error": "conformance failed", **report.to_dict()}, indent=2))
        return 1
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S") + "-" + task.evaluator_hash[:6]
    run_dir = Path(args.out) / task.spec.task_id / run_id
    env = RunEnvelope(run_dir, task, agent=args.agent, model=args.model)
    env.record("task_loaded", task.hashes())
    env.record("conformance_checked", {"baseline_score": report.baseline_score,
                                       "broken_score": report.broken_score})
    sealed = run_evaluator(task, task.root / "program_0")
    env.record("sealed_evaluation", {"program": "program_0", "score": sealed.score,
                                     "exit_code": sealed.exit_code, "sealed": True})
    evidence_src = task.root / "evidence.json"
    if evidence_src.is_file():
        shutil.copyfile(evidence_src, env.dir / "evidence" / "evidence.json")
        env.record_evidence("evidence/evidence.json")
    env.record("budget", {"tokens": 0, "usd": 0.0,
                          "wallclock_s": round(time.perf_counter() - start, 3),
                          "note": "agent-less P0 run; model spend recorded by agent adapters in P1"})
    receipt = env.write_receipt(_load_key(args.key_file))
    print(json.dumps({"run_dir": str(run_dir), "head_hash": receipt["head_hash"],
                      "scheme": receipt["scheme"]}, indent=2))
    return 0


def cmd_verify(args) -> int:
    pub = None
    if args.pub_key_file:
        from . import signing

        pub = signing.load_public(Path(args.pub_key_file).read_bytes())
    trust_store = None
    if getattr(args, "trust_store", None):
        from .trust_store import TrustStore, TrustStoreError

        try:
            trust_store = TrustStore.from_file(args.trust_store)
        except TrustStoreError as exc:
            print(json.dumps({"ok": False, "errors": [str(exc)],
                              "trust": "untrusted"}, indent=2))
            return 2
    report = verify_run(args.run_dir, key=_load_key(args.key_file), public_key=pub,
                        trust_store=trust_store,
                        key_id=getattr(args, "key_id", None),
                        task_dir=getattr(args, "task_dir", None))
    print(json.dumps(report.to_dict(), indent=2))
    if not report.ok:
        return 1
    if report.trust == "chain-only" and not getattr(args, "allow_untrusted", False):
        print("UNTRUSTED: chain valid but signature unverified "
              "(pass --allow-untrusted to accept, or supply --key-file/--pub-key-file/--trust-store)")
        return 1
    return 0


def cmd_pack(args) -> int:
    pack = json.loads(Path(args.input).read_text(encoding="utf-8"))
    validated = build_pack(pack)
    if args.into:
        into = Path(args.into)
        dest = into / "evidence.json" if into.name == "evidence" else into / "evidence" / "evidence.json"
    else:
        dest = Path(args.task_dir) / "evidence.json"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(validated, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"evidence pack written to {dest}")
    return 0


def cmd_paper(args) -> int:
    run_dir = Path(args.run_dir)
    manifest = json.loads((run_dir / "manifest.json").read_text(encoding="utf-8"))
    receipt = json.loads((run_dir / "receipt.json").read_text(encoding="utf-8"))
    ev_path = run_dir / "evidence" / "evidence.json"
    lines = [f"# {manifest['task_id']} — run report", "",
             f"- run: `{run_dir.name}`", f"- evaluator: `{manifest['evaluator_sha256'][:12]}…`",
             f"- receipt head: `{receipt['head_hash'][:12]}…` ({receipt['scheme']})", ""]
    if ev_path.is_file():
        pack = json.loads(ev_path.read_text(encoding="utf-8"))
        lines.append("## Claims (each cites its evidence)")
        for c in pack.get("claims", []):
            lines.append(f"- {c['text']}  · refs: {', '.join(c['evidence_refs'])}")
        lines += ["", "## Limitations"]
        lines += [f"- {x}" for x in pack.get("limitations", [])]
    else:
        lines.append("No evidence pack attached; claims cannot be cited. "
                     "Run `dirgha-science pack` first.")
    out = run_dir / "paper" / "paper.md"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"paper stub written to {out}")
    return 0


def cmd_import_robin(args) -> int:
    from .interop import ingest_robin_output

    result = ingest_robin_output(args.src, args.out, key=_load_key(args.key_file))
    print(json.dumps(result, indent=2))
    return 0 if result["verified"] else 1


def cmd_export_eln(args) -> int:
    from .anchor import make_fixture_anchor
    from .eln import export_eln

    provider = None
    if args.anchor:
        key = Path(args.anchor_key_file).read_bytes() if args.anchor_key_file else None
        provider = make_fixture_anchor(args.anchor, hmac_key=key)
    result = export_eln(args.run_dir, args.out, anchor_provider=provider)
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


def cmd_import_eln(args) -> int:
    from .eln import import_eln

    try:
        result = import_eln(
            args.eln,
            args.out,
            overwrite=args.overwrite,
            require_valid_chain=not args.allow_invalid_chain,
            require_anchor=args.require_anchor,
        )
    except (FileNotFoundError, FileExistsError, ValueError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return 1
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


def cmd_validate_eln(args) -> int:
    from .eln import validate_eln

    report = validate_eln(args.eln, require_anchor=args.require_anchor)
    print(json.dumps(report.to_dict(), indent=2, sort_keys=True))
    return 0 if report.ok else 1


def cmd_verify_anchor(args) -> int:
    from .anchor import verify_anchor_proof

    key = Path(args.hmac_key_file).read_bytes() if args.hmac_key_file else None
    try:
        proof = json.loads(Path(args.proof).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(json.dumps({"ok": False, "errors": [str(exc)]}, indent=2))
        return 1
    result = verify_anchor_proof(proof, args.bundle_sha256, hmac_key=key)
    print(json.dumps(result.to_dict(), indent=2, sort_keys=True))
    return 0 if result.ok else 1


def cmd_workflow(args) -> int:
    from .workflow_interop import (
        WorkflowInteropError,
        compare_reproduction,
        envelope_json,
        export_workflow_metadata,
        import_workflow_metadata,
        recheck_digests,
    )

    try:
        if args.workflow_verb == "import":
            env = import_workflow_metadata(args.format, args.input)
            text = envelope_json(env)
            if args.out:
                out = Path(args.out)
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_text(text, encoding="utf-8")
                print(json.dumps({"envelope": str(out), "label": env["label"]}, indent=2))
            else:
                sys.stdout.write(text)
            return 0
        if args.workflow_verb == "export":
            env = json.loads(Path(args.envelope).read_text(encoding="utf-8"))
            out = export_workflow_metadata(env, args.format, args.output)
            print(json.dumps({"output": str(out)}, indent=2))
            return 0
        if args.workflow_verb == "recheck":
            env = json.loads(Path(args.envelope).read_text(encoding="utf-8"))
            report = recheck_digests(env, args.root)
            print(json.dumps(report, indent=2, sort_keys=True))
            return 0
        if args.workflow_verb == "compare":
            rec = json.loads(Path(args.recorded).read_text(encoding="utf-8"))
            obs = json.loads(Path(args.observed).read_text(encoding="utf-8"))
            report = compare_reproduction(
                rec, obs, recheck_digests=args.recheck_digests, root=args.root)
            print(json.dumps(report, indent=2, sort_keys=True))
            return 0
    except (WorkflowInteropError, OSError, json.JSONDecodeError) as exc:
        print(json.dumps({"ok": False, "error": type(exc).__name__, "message": str(exc)},
                         indent=2, sort_keys=True))
        return 1
    return 1


def cmd_problems(args) -> int:
    registry = Path(args.registry) if args.registry else REGISTRY_PATH
    records = load_registry(registry)
    if args.problems_verb == "sign":
        from . import signing
        from .problems import save_registry, sign_record

        priv = signing.load_private(Path(args.key_file).read_bytes())
        for record in records:
            if record.id == args.problem_id:
                sign_record(record, priv)
                save_registry(records, registry)
                print(f"signed {record.id} ({record.scheme})")
                return 0
        print(f"unknown problem {args.problem_id}")
        return 1
    if args.problems_verb == "board":
        out = Path(args.out)
        pub = None
        if getattr(args, "pub_key_file", None):
            from . import signing

            pub = signing.load_public(Path(args.pub_key_file).read_bytes())
        out.write_text(render_board(records, require_signed=getattr(args, "require_signed", False),
                                    public_key=pub), encoding="utf-8")
        print(f"problems board written to {out}")
    else:
        for r in records:
            print(f"{r.id:24s} {r.status:10s} {r.domain:26s} {r.title}")
    return 0


def cmd_artifacts(args) -> int:
    from .artifacts import (
        ArtifactError,
        ArtifactStore,
        bundle_hash,
        export_prov_jsonld,
        export_rocrate,
        validate_rocrate,
        verify_store,
    )

    verb = args.artifacts_verb
    try:
        if verb == "add":
            store = ArtifactStore(args.store, cas_dir=args.cas)
            entry = store.add_file(
                args.logical_path,
                args.file,
                artifact_id=args.id,
                media_type=args.media_type,
            )
            print(json.dumps({"entry": entry, "manifest_sha256": store.manifest_sha256()}, indent=2))
            return 0
        if verb == "verify":
            report = verify_store(
                args.store,
                cas_dir=args.cas,
                expected_manifest_sha256=args.manifest_sha256,
            )
            print(json.dumps(report.to_dict(), indent=2))
            return 0 if report.ok else 1
        if verb == "export":
            result = export_rocrate(
                args.store,
                args.out,
                cas_dir=args.cas,
                name=args.name,
                description=args.description,
                include_prov=not args.no_prov,
            )
            print(json.dumps(result, indent=2))
            return 0
        if verb == "prov":
            result = export_prov_jsonld(
                args.store,
                args.out,
                cas_dir=args.cas,
                name=args.name,
            )
            print(json.dumps(result, indent=2))
            return 0
        if verb == "verify-crate":
            report = validate_rocrate(args.crate)
            payload = report.to_dict()
            if args.bundle_sha256 is not None:
                actual = bundle_hash(args.crate)
                payload["bundle_sha256"] = actual
                if actual != args.bundle_sha256:
                    report.errors.append("bundle sha256 mismatch vs pinned value")
                    report.ok = False
                    payload["ok"] = False
                    payload["errors"] = report.errors
            print(json.dumps(payload, indent=2))
            return 0 if report.ok else 1
    except ArtifactError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return 1
    return 2


def cmd_anchor(args) -> int:
    from . import anchor, signing

    if args.anchor_verb == "create":
        bundle = json.loads(Path(args.bundle).read_text(encoding="utf-8"))
        kwargs = {}
        if args.key_file:
            kwargs["private_key"] = signing.load_private(Path(args.key_file).read_bytes())
        if args.gen_time:
            kwargs["gen_time"] = args.gen_time
        if args.log_file:
            entries = json.loads(Path(args.log_file).read_text(encoding="utf-8"))
            kwargs["log_entries"] = entries
            if args.index is not None:
                kwargs["index"] = args.index
            else:
                h = anchor.bundle_hash(bundle)
                digests = [anchor.bundle_hash(e) if not isinstance(e, str) else e for e in entries]
                if h not in digests:
                    print(json.dumps({"error": "bundle hash not present in log file"}))
                    return 1
                kwargs["index"] = digests.index(h)
        try:
            doc = anchor.create_anchor(bundle, args.provider, **kwargs)
        except ValueError as exc:
            print(json.dumps({"error": str(exc)}))
            return 1
        dest = anchor.write_anchor(args.out, doc)
        print(json.dumps({"anchor": str(dest), "provider": doc["provider"],
                          "bundle_hash": doc["bundle_hash"]}, indent=2))
        return 0

    bundle = None
    if args.bundle:
        bundle = json.loads(Path(args.bundle).read_text(encoding="utf-8"))
    pub = None
    if args.pub_key_file:
        pub = signing.load_public(Path(args.pub_key_file).read_bytes())
    report = anchor.verify_anchor_file(args.anchor_file, bundle=bundle,
                                       expected_hash=args.expected_hash, public_key=pub)
    print(json.dumps(report.to_dict(), indent=2))
    return 0 if report.ok else 1


def cmd_release(args) -> int:
    from . import release, signing

    if args.release_verb == "build":
        if not args.key_file:
            print(json.dumps({"error": "--key-file required to sign the release manifest"}))
            return 1
        priv = signing.load_private(Path(args.key_file).read_bytes())
        anchor_kwargs = {}
        if args.gen_time:
            anchor_kwargs["gen_time"] = args.gen_time
        manifest = release.build_release_pack(
            args.repo_root, args.out, private_key=priv,
            anchor_provider=args.anchor_provider, anchor_kwargs=anchor_kwargs,
            timestamp=args.timestamp)
        print(json.dumps({"out": str(args.out), "schema": manifest["schema"],
                          "package": manifest["package"],
                          "artifacts": len(manifest["artifacts"])}, indent=2))
        return 0

    if not args.pub_key_file:
        print(json.dumps({"error": "--pub-key-file required to verify the release manifest"}))
        return 1
    pub = signing.load_public(Path(args.pub_key_file).read_bytes())
    report = release.verify_release_pack(args.pack_dir, pub,
                                         require_anchor=args.require_anchor)
    print(json.dumps(report.to_dict(), indent=2))
    return 0 if report.ok else 1


def cmd_research(args) -> int:
    from .labs.research_cli import run_namespace

    return run_namespace(args)


def cmd_truth_pass(args) -> int:
    from . import truthpass

    argv = ["--root", args.root]
    for extra in args.path or []:
        argv += ["--path", extra]
    if args.json:
        argv.append("--json")
    if args.fail_on_findings:
        argv.append("--fail-on-findings")
    return truthpass.main(argv)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="dirgha-science", description="Dirgha Science — verifiable autonomous research")
    sub = parser.add_subparsers(dest="verb", required=True)

    p = sub.add_parser("init"); p.add_argument("dir"); p.add_argument("--task-id", default="my-task")
    p.set_defaults(fn=cmd_init)
    p = sub.add_parser("conformance"); p.add_argument("task_dir"); p.set_defaults(fn=cmd_conformance)
    p = sub.add_parser("run"); p.add_argument("task_dir")
    p.add_argument("--out", default="runs"); p.add_argument("--agent", default="none/baseline")
    p.add_argument("--model", default="none"); p.add_argument("--key-file", default=None)
    p.set_defaults(fn=cmd_run)
    p = sub.add_parser("verify"); p.add_argument("run_dir"); p.add_argument("--key-file", default=None)
    p.add_argument("--pub-key-file", default=None); p.add_argument("--allow-untrusted", action="store_true")
    p.add_argument("--trust-store", default=None); p.add_argument("--key-id", default=None)
    p.add_argument("--task-dir", default=None)
    p.set_defaults(fn=cmd_verify)
    p = sub.add_parser("pack"); p.add_argument("input"); p.add_argument("--task-dir", default=".")
    p.add_argument("--into", default=None); p.set_defaults(fn=cmd_pack)
    p = sub.add_parser("paper"); p.add_argument("run_dir"); p.set_defaults(fn=cmd_paper)
    p = sub.add_parser("import-robin"); p.add_argument("src"); p.add_argument("--out", default="runs")
    p.add_argument("--key-file", default=None); p.set_defaults(fn=cmd_import_robin)
    p = sub.add_parser("export-eln"); p.add_argument("run_dir")
    p.add_argument("--out", default=None)
    p.add_argument("--anchor", choices=("rfc3161", "ots"), default=None)
    p.add_argument("--anchor-key-file", default=None)
    p.set_defaults(fn=cmd_export_eln)
    p = sub.add_parser("import-eln"); p.add_argument("eln"); p.add_argument("--out", required=True)
    p.add_argument("--overwrite", action="store_true")
    p.add_argument("--allow-invalid-chain", action="store_true")
    p.add_argument("--require-anchor", action="store_true")
    p.set_defaults(fn=cmd_import_eln)
    p = sub.add_parser("validate-eln"); p.add_argument("eln")
    p.add_argument("--require-anchor", action="store_true")
    p.set_defaults(fn=cmd_validate_eln)
    p = sub.add_parser("verify-anchor"); p.add_argument("proof")
    p.add_argument("--bundle-sha256", required=True)
    p.add_argument("--hmac-key-file", default=None)
    p.set_defaults(fn=cmd_verify_anchor)

    from .workflow_interop import FORMATS as WORKFLOW_FORMATS

    pw = sub.add_parser("workflow")
    pwsub = pw.add_subparsers(dest="workflow_verb", required=True)
    pwi = pwsub.add_parser("import")
    pwi.add_argument("format", choices=list(WORKFLOW_FORMATS))
    pwi.add_argument("input"); pwi.add_argument("--out", default=None)
    pwi.set_defaults(fn=cmd_workflow)
    pwe = pwsub.add_parser("export")
    pwe.add_argument("envelope"); pwe.add_argument("format", choices=list(WORKFLOW_FORMATS))
    pwe.add_argument("output"); pwe.set_defaults(fn=cmd_workflow)
    pwr = pwsub.add_parser("recheck")
    pwr.add_argument("envelope"); pwr.add_argument("root"); pwr.set_defaults(fn=cmd_workflow)
    pwc = pwsub.add_parser("compare")
    pwc.add_argument("recorded"); pwc.add_argument("observed")
    pwc.add_argument("--recheck-digests", action="store_true"); pwc.add_argument("--root", default=None)
    pwc.set_defaults(fn=cmd_workflow)
    pw.set_defaults(fn=cmd_workflow)
    pp = sub.add_parser("problems")
    ppsub = pp.add_subparsers(dest="problems_verb", required=True)
    pb = ppsub.add_parser("board"); pb.add_argument("--out", default="PROBLEMS.md")
    pb.add_argument("--require-signed", action="store_true"); pb.add_argument("--pub-key-file", default=None)
    pb.add_argument("--registry", default=None)
    pl = ppsub.add_parser("list"); pl.add_argument("--registry", default=None)
    ps = ppsub.add_parser("sign"); ps.add_argument("problem_id")
    ps.add_argument("--key-file", required=True); ps.add_argument("--registry", default=None)
    pp.set_defaults(fn=cmd_problems)

    pa = sub.add_parser("artifacts", help="content-addressed artifact store + provenance export")
    pasub = pa.add_subparsers(dest="artifacts_verb", required=True)
    aa = pasub.add_parser("add")
    aa.add_argument("store"); aa.add_argument("logical_path"); aa.add_argument("file")
    aa.add_argument("--cas", default=None); aa.add_argument("--id", default=None)
    aa.add_argument("--media-type", default=None); aa.set_defaults(fn=cmd_artifacts)
    av = pasub.add_parser("verify")
    av.add_argument("store"); av.add_argument("--cas", default=None)
    av.add_argument("--manifest-sha256", default=None); av.set_defaults(fn=cmd_artifacts)
    ae = pasub.add_parser("export")
    ae.add_argument("store"); ae.add_argument("out"); ae.add_argument("--cas", default=None)
    ae.add_argument("--name", default=None); ae.add_argument("--description", default=None)
    ae.add_argument("--no-prov", action="store_true"); ae.set_defaults(fn=cmd_artifacts)
    ap = pasub.add_parser("prov")
    ap.add_argument("store"); ap.add_argument("out"); ap.add_argument("--cas", default=None)
    ap.add_argument("--name", default=None); ap.set_defaults(fn=cmd_artifacts)
    ac = pasub.add_parser("verify-crate")
    ac.add_argument("crate"); ac.add_argument("--bundle-sha256", default=None)
    ac.set_defaults(fn=cmd_artifacts)
    pa.set_defaults(fn=cmd_artifacts)

    pan = sub.add_parser("anchor", help="create/verify an anchor proof against a bundle")
    pansub = pan.add_subparsers(dest="anchor_verb", required=True)
    panc = pansub.add_parser("create"); panc.add_argument("bundle")
    panc.add_argument("--provider", default="ots-style-v1")
    panc.add_argument("--out", required=True); panc.add_argument("--key-file", default=None)
    panc.add_argument("--gen-time", default=None); panc.add_argument("--log-file", default=None)
    panc.add_argument("--index", type=int, default=None); panc.set_defaults(fn=cmd_anchor)
    panv = pansub.add_parser("verify"); panv.add_argument("anchor_file")
    panv.add_argument("bundle", nargs="?", default=None)
    panv.add_argument("--expected-hash", default=None); panv.add_argument("--pub-key-file", default=None)
    panv.set_defaults(fn=cmd_anchor)
    pan.set_defaults(fn=cmd_anchor)
    prel = sub.add_parser("release", help="build/verify a deterministic release pack")
    prelsub = prel.add_subparsers(dest="release_verb", required=True)
    prb = prelsub.add_parser("build"); prb.add_argument("--out", default="dist/release")
    prb.add_argument("--repo-root", default="."); prb.add_argument("--key-file", default=None)
    prb.add_argument("--anchor-provider", default=None); prb.add_argument("--gen-time", default=None)
    prb.add_argument("--timestamp", default=None); prb.set_defaults(fn=cmd_release)
    prv = prelsub.add_parser("verify"); prv.add_argument("pack_dir")
    prv.add_argument("--pub-key-file", default=None); prv.add_argument("--require-anchor", action="store_true")
    prv.set_defaults(fn=cmd_release)
    prel.set_defaults(fn=cmd_release)
    from .labs.research_cli import add_arguments as add_research_arguments

    pres = sub.add_parser(
        "research",
        help="deep research: live connectors, sha256 dedupe, verified citations",
        description=(
            "Deep research: fan out to live connectors (Europe PMC, arXiv, OpenAlex), "
            "dedupe by DOI-or-bibliography identity, archive every source, synthesise "
            "now or defer it, and verify every quote against the archived text."
        ),
        epilog=(
            "exit codes: 0 verified, 1 bad input, 2 awaiting_synthesis, "
            "3 synthesis failed or unverifiable"
        ),
    )
    add_research_arguments(pres)
    pres.set_defaults(fn=cmd_research)
    ptp = sub.add_parser("truth-pass", help="flag stale/blocked/medical/GxP claims in docs")
    ptp.add_argument("--root", default=".")
    ptp.add_argument("--path", action="append", default=None)
    ptp.add_argument("--json", action="store_true"); ptp.add_argument("--fail-on-findings", action="store_true")
    ptp.set_defaults(fn=cmd_truth_pass)

    args = parser.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main())
