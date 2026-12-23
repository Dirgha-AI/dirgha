"""Command line: offline replay, dossier validation, live run and corpus fetch.

The live commands need credentials and a network; the offline commands do not.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from .citations import CitationError, load_corpus
from .config import (
    COMPOSITE_DOSSIER,
    DEFAULT_CORPUS,
    DEFAULT_EVIDENCE_MAP,
    DEFAULT_MANIFEST,
    EXAMPLE_RESPONSE,
    RUNS_DIR,
    SUBQ_FILES_CACHE,
    SYNTHETIC_CORPUS,
)
from .corpus.europepmc import EuropePMCError
from .corpus.fetch import BASE_QUERY, describe_fetch, fetch_and_write
from .corpus.manifest import ManifestError, load_manifest
from .dossier import DossierError, load_dossier, validate_dossier
from .output import (
    OutputError,
    OutputValidationError,
    replay,
    run_with_validation,
)
from .prompt import CorpusSummary, build_messages
from .schemas import SchemaValidationError
from .subq_client import SubQClient, SubQError


def _cmd_replay(args: argparse.Namespace) -> int:
    try:
        summary = replay(args.example, args.corpus)
    except (SchemaValidationError, CitationError, OSError, json.JSONDecodeError) as exc:
        print(f"FAIL demo-offline: {exc}")
        return 1
    print(f"PASS demo-offline: {summary.describe()}")
    return 0


def _cmd_validate_dossier(args: argparse.Namespace) -> int:
    try:
        dossier = load_dossier(args.dossier)
        validate_dossier(dossier)
    except (DossierError, OSError, json.JSONDecodeError) as exc:
        print(f"FAIL dossier: {exc}")
        return 1
    print(f"PASS dossier: {args.dossier} is fictional, composite and identifier-free.")
    return 0


def _cmd_run(args: argparse.Namespace) -> int:
    from .config import Settings

    settings = Settings.from_env()
    try:
        settings.require_live()
    except RuntimeError as exc:
        print(f"FAIL run: {exc}")
        return 2

    corpus_path = Path(args.corpus)
    if not corpus_path.exists():
        print(f"FAIL run: corpus {corpus_path} not found; run `make fetch-corpus` first.")
        return 2
    try:
        dossier = load_dossier(args.dossier)
        validate_dossier(dossier)
        records = load_corpus(corpus_path)
        manifest = load_manifest(args.manifest) if Path(args.manifest).exists() else None
    except (DossierError, CitationError, ManifestError, OSError, json.JSONDecodeError) as exc:
        print(f"FAIL run: {exc}")
        return 1

    manifest_sha = manifest.get("manifest_sha256") if manifest else None
    if manifest:
        estimated = int(manifest["selection"]["estimated_tokens"])
    else:
        estimated = sum((len(record.text) + 3) // 4 for record in records)
    summary = CorpusSummary(
        n_records=len(records),
        estimated_tokens=estimated,
        manifest_sha256=str(manifest_sha or "not-recorded"),
    )

    client = SubQClient(
        api_key=settings.api_key or "",
        base_url=settings.base_url or "",
        model=settings.model,
    )
    try:
        uploaded = client.get_or_upload_file(corpus_path, cache_path=SUBQ_FILES_CACHE)
        messages = build_messages(dossier, file_id=uploaded.file_id, corpus=summary)
        outcome = run_with_validation(
            client,
            messages,
            records=records,
            manifest_sha256=manifest_sha,
            metadata_dir=RUNS_DIR,
        )
    except (SubQError, OutputError, OutputValidationError) as exc:
        print(f"FAIL run: {exc}")
        return 1
    finally:
        client.close()

    destination = Path(args.out)
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(
        json.dumps(outcome.instance, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    usage = outcome.metadata.usage
    print(
        f"PASS run: request id {outcome.metadata.request_id or 'not-recorded'}, "
        f"model {outcome.metadata.model}; prompt_tokens {usage.prompt_tokens:,} "
        f"(cached {usage.cached_tokens:,}), completion_tokens {usage.completion_tokens:,} "
        f"(reasoning {usage.reasoning_tokens:,}); attempts {outcome.attempts}; "
        f"manifest {manifest_sha or 'not-recorded'}; wrote {destination}"
    )
    return 0


def _cmd_fetch_corpus(args: argparse.Namespace) -> int:
    try:
        result = fetch_and_write(
            query=args.query,
            target_tokens=args.target_tokens,
            corpus_path=args.out,
            manifest_path=args.manifest_out,
            max_candidates=args.max_candidates,
            abstracts_only=args.abstracts_only,
        )
    except (EuropePMCError, ManifestError, ValueError, OSError) as exc:
        print(f"FAIL fetch-corpus: {exc}")
        return 1
    print(f"PASS fetch-corpus: {describe_fetch(result)}")
    print(f"wrote {args.out} and {args.manifest_out}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="contextdesk",
        description="Sancho Context Desk: dossier + corpus -> cited evidence map.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    replay_parser = sub.add_parser(
        "replay", help="validate a committed example through schema + citation checks"
    )
    replay_parser.add_argument("--example", type=Path, default=EXAMPLE_RESPONSE)
    replay_parser.add_argument("--corpus", type=Path, default=SYNTHETIC_CORPUS)
    replay_parser.set_defaults(func=_cmd_replay)

    dossier_parser = sub.add_parser(
        "validate-dossier", help="check the fictional composite dossier fixture"
    )
    dossier_parser.add_argument("--dossier", type=Path, default=COMPOSITE_DOSSIER)
    dossier_parser.set_defaults(func=_cmd_validate_dossier)

    run_parser = sub.add_parser(
        "run", help="one live Savant request (needs SUBQ_API_KEY and SUBQ_BASE_URL)"
    )
    run_parser.add_argument("--corpus", type=Path, default=DEFAULT_CORPUS)
    run_parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    run_parser.add_argument("--dossier", type=Path, default=COMPOSITE_DOSSIER)
    run_parser.add_argument("--out", type=Path, default=DEFAULT_EVIDENCE_MAP)
    run_parser.set_defaults(func=_cmd_run)

    fetch_parser = sub.add_parser(
        "fetch-corpus", help="budget-driven Europe PMC fetch (no API key needed)"
    )
    fetch_parser.add_argument("--query", default=BASE_QUERY)
    fetch_parser.add_argument("--target-tokens", type=int, default=2_500_000)
    fetch_parser.add_argument("--out", type=Path, default=DEFAULT_CORPUS)
    fetch_parser.add_argument("--manifest-out", type=Path, default=DEFAULT_MANIFEST)
    fetch_parser.add_argument("--max-candidates", type=int, default=2000)
    fetch_parser.add_argument("--abstracts-only", action="store_true")
    fetch_parser.set_defaults(func=_cmd_fetch_corpus)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)
