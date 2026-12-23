#!/usr/bin/env python3
"""One-command offline benchmark + gate harness (SC5).

Runs the pinned research-replication corpus plus the existing offline parity
gates and writes deterministic JSON and Markdown reports. No network, no
installs, no wall-clock timestamps in the report.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from dirgha_science.benchmark import (  # noqa: E402
    build_report,
    render_report_json,
    write_report,
)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="sc5-harness",
        description="Run the pinned offline benchmark corpus and offline gates.",
    )
    parser.add_argument("--root", default=str(ROOT), help="repository root")
    parser.add_argument(
        "--out",
        default=str(ROOT / "reports" / "sc5"),
        help="directory for sc5-report.json and sc5-report.md",
    )
    parser.add_argument("--date", default=None, help="override report date (YYYY-MM-DD)")
    parser.add_argument("--commit", default=None, help="override commit sha")
    parser.add_argument(
        "--stdout",
        action="store_true",
        help="print JSON report to stdout instead of writing files",
    )
    args = parser.parse_args(argv)

    report = build_report(args.root, date=args.date, commit=args.commit)
    if args.stdout:
        sys.stdout.write(render_report_json(report))
    else:
        json_path, md_path = write_report(report, args.out)
        print(f"wrote {json_path}")
        print(f"wrote {md_path}")

    summary = report["summary"]
    false_clean = report["false_clean"]
    return 0 if summary["failed"] == 0 and false_clean["violations"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
