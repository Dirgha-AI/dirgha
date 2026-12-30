"""``dirgha-science research``: the deep-research loop as a CLI verb.

Until now ``labs/deepresearch.py`` was reachable only from tests and two
scripts, so a user asking the CLI for deep research got a launcher for a
different engine that carries no ``labs/`` at all. This module makes the loop a
verb: fan out to live connectors, dedupe by identity, archive the sources,
synthesise (now or later), and verify every citation against the archived text
before anything is called a result.

Deferred synthesis is a first-class state, not a silent success. With no
``--synthesis-json`` and no ``--synth-cmd`` the run stops after collection,
records ``status="awaiting_synthesis"``, writes ``prompt.md`` for whatever
will synthesise later, and exits 2 -- the run is honest that it is incomplete.

Exit codes (distinct so a script can branch without parsing output):

* ``0`` - synthesised, every citation verified, map matches the core schema.
* ``1`` - bad input: an unreadable ``--synthesis-json``, a missing question.
* ``2`` - ``awaiting_synthesis``: sources collected, synthesis deferred.
* ``3`` - ``synthesis_failed``, unresolved citations after verification, or a
  verified map that does not match the core schema.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from .contextdesk.schemas_core import core_evidence_map_schema, schema_errors
from .deepresearch import DeepResearchLoop, MultiConnector

EXIT_OK = 0
EXIT_INPUT = 1
EXIT_AWAITING_SYNTHESIS = 2
EXIT_UNVERIFIABLE = 3

DEFAULT_CONNECTORS: tuple[str, ...] = ("europepmc", "arxiv", "openalex")


def _europepmc(**kwargs: Any) -> Any:
    from .connectors import EuropePMCConnector

    return EuropePMCConnector(**kwargs)


def _arxiv(**kwargs: Any) -> Any:
    from .connectors import ArxivConnector

    return ArxivConnector(**kwargs)


def _openalex(timeout: float = 30, mailto: str = "") -> Any:
    from .connectors import OpenAlexConnector

    return OpenAlexConnector(timeout=timeout, mailto=mailto)


# Live connectors only, and imported lazily: the CLI must stay importable
# offline (a deferred run still needs to print its prompt and exit 2).
CONNECTOR_FACTORIES: dict[str, Callable[..., Any]] = {
    "europepmc": _europepmc,
    "arxiv": _arxiv,
    "openalex": _openalex,
}


def connector_names() -> tuple[str, ...]:
    return tuple(CONNECTOR_FACTORIES)


def build_connectors(
    names: Sequence[str],
    *,
    timeout: float = 30,
    mailto: str = "",
) -> MultiConnector:
    """Fan-out over the named live connectors; unknown names raise ValueError."""

    entries: list[tuple[str, Any]] = []
    for name in names:
        key = str(name).strip().lower()
        if key not in CONNECTOR_FACTORIES:
            raise ValueError(
                f"unknown connector {name!r}; choose from {', '.join(connector_names())}"
            )
        if any(key == existing for existing, _ in entries):
            raise ValueError(f"connector {key!r} named twice")
        kwargs: dict[str, Any] = {"timeout": timeout}
        if key == "openalex":
            kwargs["mailto"] = mailto
        entries.append((key, CONNECTOR_FACTORIES[key](**kwargs)))
    if not entries:
        raise ValueError("at least one connector is required")
    return MultiConnector(entries)


def _command_synthesizer(command: str, timeout: float) -> Callable[[str, list], str]:
    """Run ``command`` with the prompt on stdin and take stdout as the raw JSON."""

    def synthesize(prompt: str, records: list[Any]) -> str:
        proc = subprocess.run(
            command,
            shell=True,
            input=prompt,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"--synth-cmd exited {proc.returncode}: {(proc.stderr or '').strip()[:400]}"
            )
        return proc.stdout

    return synthesize


def exit_code_for(payload: Mapping[str, Any]) -> int:
    """The documented exit contract, derived from the run payload alone."""

    status = payload.get("status")
    if status == "awaiting_synthesis":
        return EXIT_AWAITING_SYNTHESIS
    if status != "synthesized":
        return EXIT_UNVERIFIABLE
    if payload.get("schema_errors"):
        return EXIT_UNVERIFIABLE
    report = payload.get("verify_report") or {}
    if not report.get("passed"):
        return EXIT_UNVERIFIABLE
    return EXIT_OK


def run_research(
    question: str,
    *,
    connector: Any,
    subquestions: Sequence[str] | None = None,
    max_results: int = 5,
    synthesizer: Callable[[str, list], Any] | None = None,
    out: str | Path | None = None,
) -> dict[str, Any]:
    """Run the loop and return a payload describing exactly what happened.

    ``connector`` is any ``SearchConnector`` (``MultiConnector`` for the live
    fan-out, ``FakeConnector`` in tests). The payload is written to ``out``
    when given: ``run.json`` (the payload, minus the prompt), ``prompt.md``
    (what a deferred synthesizer will read), and, once synthesis happened,
    ``evidence-map.json`` and ``verify-report.json``.
    """

    if not isinstance(question, str) or not question.strip():
        raise ValueError("question must be a non-empty string")

    loop = DeepResearchLoop(connector, synthesizer, max_results=max_results)
    result = loop.run(question, subquestions)
    archived = result["archived_sources"]
    # The loop builds the prompt even when synthesis is deferred, so the file a
    # deferred run writes is byte-for-byte what a synthesizer would have read.
    prompt = result["prompt"]

    stats = dict(getattr(connector, "stats", {}) or {})
    payload: dict[str, Any] = {
        "question": result["question"],
        "subquestions": result["subquestions"],
        "connectors": list(getattr(connector, "names", ()) or ()),
        "collection": {
            "queries": stats.get("queries", 0),
            "returned": stats.get("returned", len(archived)),
            "unique": stats.get("unique", len(archived)),
            "duplicates_collapsed": stats.get("duplicates_collapsed", 0),
            "errors": list(getattr(connector, "errors", []) or []),
        },
        "status": result["status"],
        "archived_sources": archived,
        "evidence_map": result["evidence_map"],
        "verify_report": result["verify_report"],
        "schema_errors": [],
        "prompt": prompt,
    }
    if "error" in result:
        payload["error"] = result["error"]

    report = result["verify_report"] or {}
    payload["summary"] = {
        "sources_retrieved": payload["collection"]["returned"],
        "sources_unique": payload["collection"]["unique"],
        "duplicates_collapsed": payload["collection"]["duplicates_collapsed"],
        "connector_errors": len(payload["collection"]["errors"]),
        "evidence_items_in": report.get("evidence_items_in", 0),
        "kept": report.get("kept", 0),
        "corrected": report.get("corrected", 0),
        "dropped": report.get("dropped", 0),
        "unresolved_after": report.get("unresolved_after", 0),
    }

    if result["evidence_map"] is not None:
        payload["schema_errors"] = schema_errors(
            result["evidence_map"], core_evidence_map_schema()
        )

    if result["status"] == "awaiting_synthesis":
        payload["next_step"] = (
            "synthesis deferred: send prompt.md to a model, then re-run with "
            "--synthesis-json <its output> to get a verified evidence map"
        )

    if out is not None:
        payload["outputs"] = write_outputs(out, payload)
    return payload


def write_outputs(out: str | Path, payload: Mapping[str, Any]) -> dict[str, str]:
    """Write the run artifacts; returns ``{"run": path, "prompt": path, ...}``."""

    out_dir = Path(out)
    out_dir.mkdir(parents=True, exist_ok=True)
    written: dict[str, str] = {}

    prompt_path = out_dir / "prompt.md"
    prompt_path.write_text(str(payload.get("prompt", "")), encoding="utf-8")
    written["prompt"] = str(prompt_path)

    serialisable = {key: value for key, value in payload.items() if key != "prompt"}
    run_path = out_dir / "run.json"
    run_path.write_text(
        json.dumps(serialisable, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    written["run"] = str(run_path)

    if payload.get("evidence_map") is not None:
        map_path = out_dir / "evidence-map.json"
        map_path.write_text(
            json.dumps(payload["evidence_map"], indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        written["evidence_map"] = str(map_path)
    if payload.get("verify_report") is not None:
        report_path = out_dir / "verify-report.json"
        report_path.write_text(
            json.dumps(payload["verify_report"], indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        written["verify_report"] = str(report_path)
    return written


def add_arguments(parser: argparse.ArgumentParser) -> None:
    """Register the ``research`` verb's arguments (shared by both parsers)."""

    parser.add_argument("question", help="the research question")
    parser.add_argument(
        "--connector",
        action="append",
        default=None,
        metavar="NAME",
        help=(
            "live connector, repeatable: " + ", ".join(connector_names())
            + f" (default: {', '.join(DEFAULT_CONNECTORS)})"
        ),
    )
    parser.add_argument(
        "--subquestion",
        action="append",
        default=None,
        metavar="TEXT",
        help="subquestion to search instead of the question itself; repeatable",
    )
    parser.add_argument(
        "--synthesis-json",
        default=None,
        metavar="PATH",
        help="use this file's JSON as the synthesizer output",
    )
    parser.add_argument(
        "--synth-cmd",
        default=None,
        metavar="COMMAND",
        help="run COMMAND with the prompt on stdin and read raw JSON from stdout",
    )
    parser.add_argument(
        "--out",
        default="runs/research",
        metavar="DIR",
        help="directory for run.json, prompt.md and the verified map (default: runs/research)",
    )
    parser.add_argument(
        "--max-results",
        type=int,
        default=5,
        metavar="N",
        help="results per connector per subquestion (default: 5)",
    )
    parser.add_argument(
        "--mailto",
        default="",
        metavar="ADDRESS",
        help="contact address for the OpenAlex polite pool",
    )
    parser.add_argument(
        "--connector-timeout",
        type=float,
        default=30,
        metavar="SECONDS",
        help="per-request timeout for live connectors (default: 30)",
    )
    parser.add_argument(
        "--synth-timeout",
        type=float,
        default=300,
        metavar="SECONDS",
        help="wall-clock limit for --synth-cmd (default: 300)",
    )


def run_namespace(args: argparse.Namespace) -> int:
    """Entry point for ``dirgha-science research`` (and this module's ``main``)."""

    if not str(args.question).strip():
        print(json.dumps({"ok": False, "error": "question must not be empty"}, indent=2))
        return EXIT_INPUT
    if args.synthesis_json and args.synth_cmd:
        print(
            json.dumps(
                {"ok": False, "error": "pass only one of --synthesis-json / --synth-cmd"},
                indent=2,
            )
        )
        return EXIT_INPUT
    if args.max_results < 0:
        print(json.dumps({"ok": False, "error": "--max-results must be >= 0"}, indent=2))
        return EXIT_INPUT

    try:
        connector = build_connectors(
            args.connector or DEFAULT_CONNECTORS,
            timeout=args.connector_timeout,
            mailto=args.mailto,
        )
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return EXIT_INPUT

    synthesizer: Callable[[str, list], Any] | None = None
    if args.synthesis_json:
        path = Path(args.synthesis_json)
        try:
            synthesis_text = path.read_text(encoding="utf-8")
        except OSError as exc:
            print(json.dumps({"ok": False, "error": f"cannot read {path}: {exc}"}, indent=2))
            return EXIT_INPUT
        try:
            json.loads(synthesis_text)
        except json.JSONDecodeError as exc:
            print(
                json.dumps(
                    {"ok": False, "error": f"{path} is not valid JSON: {exc}"}, indent=2
                )
            )
            return EXIT_INPUT
        synthesizer = lambda prompt, records, text=synthesis_text: text  # noqa: E731
    elif args.synth_cmd:
        synthesizer = _command_synthesizer(args.synth_cmd, args.synth_timeout)

    try:
        payload = run_research(
            args.question,
            connector=connector,
            subquestions=args.subquestion,
            max_results=args.max_results,
            synthesizer=synthesizer,
            out=args.out,
        )
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return EXIT_INPUT

    code = exit_code_for(payload)
    visible = {key: value for key, value in payload.items() if key not in ("prompt", "evidence_map")}
    visible["evidence_map_path"] = (payload.get("outputs") or {}).get("evidence_map")
    visible["exit_code"] = code
    print(json.dumps(visible, indent=2, sort_keys=True))

    for error in payload["collection"]["errors"]:
        print(
            f"connector {error['connector']} failed: {error['error']}",
            file=sys.stderr,
        )
    if code == EXIT_AWAITING_SYNTHESIS:
        print(
            "AWAITING_SYNTHESIS: sources archived, no synthesis yet; "
            f"prompt written to {(payload.get('outputs') or {}).get('prompt')}",
            file=sys.stderr,
        )
    return code


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="dirgha-science research",
        description=(
            "Deep research: fan out to live connectors, dedupe by identity, "
            "archive sources, synthesise (now or later), verify every citation."
        ),
        epilog=(
            "exit codes: 0 verified, 1 bad input, 2 awaiting_synthesis, "
            "3 synthesis failed or unverifiable"
        ),
    )
    add_arguments(parser)
    return parser


def main(argv: list[str] | None = None) -> int:
    return run_namespace(build_parser().parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
