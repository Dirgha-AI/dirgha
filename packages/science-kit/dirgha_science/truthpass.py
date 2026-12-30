"""Docs truth pass: flag stale, blocked, and medical/GxP claims for review.

This is a review aid, not a truth oracle. It scans markdown/text for phrases
that tend to drift out of date or overclaim, and reports file/line/category so
a reviewer can resolve each finding. Affirmative medical-device or GxP
compliance claims are flagged; negated disclaimers ("not a medical device")
are not.
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

STALE_PATTERNS = [
    ("version-placeholder", re.compile(r"\bv0\.2\.0\.dev0\b")),
    ("legacy-cli-name", re.compile(r"\bscience-kit\s+--help\b")),
    ("todo", re.compile(r"\bTODO\b")),
    ("tbd", re.compile(r"\bTBD\b")),
    ("fixme", re.compile(r"\bFIXME\b")),
    ("coming-soon", re.compile(r"\bcoming\s+soon\b", re.IGNORECASE)),
    ("placeholder", re.compile(r"\bplaceholder\b", re.IGNORECASE)),
    ("pending", re.compile(r"\bpending\b", re.IGNORECASE)),
]

BLOCKED_PATTERNS = [
    ("blocked-status", re.compile(r"\bstatus\s*:\s*blocked\b", re.IGNORECASE)),
    ("currently-blocked", re.compile(r"\bcurrently\s+blocked\b", re.IGNORECASE)),
    ("blocked-on", re.compile(r"\bblocked\s+(on|by|pending)\b", re.IGNORECASE)),
    ("blocked-claim", re.compile(r"\bblocked\s+(claim|claims|release|review)\b", re.IGNORECASE)),
]

CLAIM_PATTERNS = [
    ("medical-claim", re.compile(r"\bFDA\s+(approved|cleared|authorized)\b", re.IGNORECASE)),
    ("medical-claim", re.compile(r"\bmedical[- ]device\s+(certified|approved|cleared)\b", re.IGNORECASE)),
    ("medical-claim", re.compile(r"\bmedical device\b", re.IGNORECASE)),
    ("medical-claim", re.compile(r"\bclinically\s+(validated|proven|approved)\b", re.IGNORECASE)),
    ("medical-claim", re.compile(r"\bHIPAA[-\s]?compliant\b", re.IGNORECASE)),
    ("medical-claim", re.compile(r"\bCLIA[-\s]?certified\b", re.IGNORECASE)),
    ("gxp-claim", re.compile(r"\bGxP[-\s]?compliant\b", re.IGNORECASE)),
    ("gxp-claim", re.compile(r"\bGxP\s+compliance\b", re.IGNORECASE)),
    ("gxp-claim", re.compile(r"\bGMP[-\s]?certified\b", re.IGNORECASE)),
    ("gxp-claim", re.compile(r"\bISO\s*13485\b", re.IGNORECASE)),
]

NEGATION_RE = re.compile(
    r"\b(?:not|no|never|without|neither|nor|isn't|aren't|doesn't|don't|"
    r"makes\s+no|make\s+no)\b[^.;:!?]{0,80}$",
    re.IGNORECASE,
)


def _negated(line: str, start: int, prev_line: str = "") -> bool:
    # Negation applies when it appears in the nearby lead-in on this line, or
    # on the previous line after its last sentence terminator (wrapped prose),
    # e.g. "not a medical device", "Never say ... clinically validated".
    prev_tail = ""
    if prev_line:
        prev_tail = re.split(r"[.!?;]", prev_line)[-1][-80:]
    prefix = (prev_tail + " " + line[:start])[-160:]
    if NEGATION_RE.search(prefix):
        return True
    return bool(re.search(r"\bnon-?\s*$", line[:start], re.IGNORECASE))


def scan_text(text: str, path: str = "<text>") -> list[dict]:
    findings: list[dict] = []
    prev_line = ""
    for lineno, line in enumerate(text.splitlines(), start=1):
        masked = re.sub(r"`[^`]*`", lambda m: " " * len(m.group(0)), line)
        for category, patterns in (
            ("stale", STALE_PATTERNS),
            ("blocked", BLOCKED_PATTERNS),
            ("medical/gxp", CLAIM_PATTERNS),
        ):
            seen_spans: list[tuple[int, int]] = []
            for label, rx in patterns:
                for m in rx.finditer(masked):
                    if category == "medical/gxp" and _negated(line, m.start(), prev_line):
                        continue
                    span = (m.start(), m.end())
                    if any(s <= span[0] < e or s < span[1] <= e for s, e in seen_spans):
                        continue
                    seen_spans.append(span)
                    findings.append({
                        "path": path,
                        "line": lineno,
                        "category": category,
                        "rule": label,
                        "match": m.group(0),
                        "text": line.strip(),
                    })
        prev_line = line
    return findings


DEFAULT_DOC_GLOBS = [
    "*.md",
    "README.md",
    "CHANGELOG.md",
    "AGENTS.md",
    "SECURITY.md",
    "SUPPORT.md",
    "docs/**/*.md",
]


def iter_doc_paths(root: str | Path, extra_paths: list[str] | None = None) -> list[Path]:
    base = Path(root)
    paths: set[Path] = set()
    for pattern in DEFAULT_DOC_GLOBS:
        for p in base.glob(pattern):
            if p.is_file():
                paths.add(p)
    for extra in extra_paths or []:
        p = Path(extra)
        if not p.is_absolute():
            p = base / p
        if p.is_dir():
            for child in sorted(p.rglob("*")):
                if child.is_file() and child.suffix.lower() in {".md", ".txt", ".json", ".toml"}:
                    paths.add(child)
        elif p.is_file():
            paths.add(p)
    return sorted(paths)


def scan_paths(root: str | Path, extra_paths: list[str] | None = None) -> list[dict]:
    base = Path(root).resolve()
    findings: list[dict] = []
    for p in iter_doc_paths(base, extra_paths):
        try:
            text = p.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        rel = p.relative_to(base).as_posix() if p.is_relative_to(base) else str(p)
        findings.extend(scan_text(text, rel))
    return findings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="docs-truth-pass",
                                     description="Flag stale/blocked/medical/GxP claims for review")
    parser.add_argument("--root", default=".", help="repository root to scan")
    parser.add_argument("--path", action="append", default=None,
                        help="extra file or directory to scan (repeatable)")
    parser.add_argument("--category", action="append", default=None,
                        choices=["stale", "blocked", "medical/gxp"])
    parser.add_argument("--json", action="store_true", help="emit JSON findings")
    parser.add_argument("--fail-on-findings", action="store_true",
                        help="exit 1 when any finding is reported")
    args = parser.parse_args(argv)
    findings = scan_paths(args.root, args.path)
    if args.category:
        wanted = set(args.category)
        findings = [f for f in findings if f["category"] in wanted]
    if args.json:
        print(json.dumps({"findings": findings, "count": len(findings)}, indent=2, sort_keys=True))
    else:
        if not findings:
            print("docs truth pass: no findings")
        else:
            for f in findings:
                print(f"{f['path']}:{f['line']}: [{f['category']}/{f['rule']}] {f['match']!r} :: {f['text'][:120]}")
            counts: dict[str, int] = {}
            for f in findings:
                counts[f["category"]] = counts.get(f["category"], 0) + 1
            print(f"docs truth pass: {len(findings)} finding(s) {counts}")
    return 1 if (args.fail_on_findings and findings) else 0


if __name__ == "__main__":
    raise SystemExit(main())
