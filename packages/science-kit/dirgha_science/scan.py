"""Arniko-style pre-execution scan for candidate programs (M4 pilot gate).

Subset scanner (regex): blocks candidates embedding credentials or key
material before the sealed evaluator ever runs them. This is a pilot-grade
gate, not a full SAST engine — patterns are deliberately narrow and every
hit is recorded in the envelope (`scan_blocked` event).
"""
from __future__ import annotations

import re
from pathlib import Path

_TEXT_SUFFIXES = {".py", ".json", ".txt", ".md", ".toml"}

PATTERNS = [
    ("private_key", re.compile(r"-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----")),
    ("aws_access_key", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("sk_key", re.compile(r"sk-[A-Za-z0-9_-]{16,}")),
    ("credential_assignment", re.compile(r"(?i)(api_key|apikey|client_secret|access_token)\s*=\s*['\"][^'\"]{8,}['\"]")),
]


def scan_program(prog_dir: str | Path) -> list[dict]:
    """Return findings [{file, pattern}] for credential-like content in *.py files."""
    findings: list[dict] = []
    root = Path(prog_dir)
    for path in sorted(root.rglob("*")):
        if not (path.is_file() and path.suffix.lower() in _TEXT_SUFFIXES):
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for name, pattern in PATTERNS:
            if pattern.search(text):
                findings.append({"file": str(path.relative_to(root)), "pattern": name})
    return findings
