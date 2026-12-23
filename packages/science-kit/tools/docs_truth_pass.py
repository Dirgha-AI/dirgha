#!/usr/bin/env python3
"""Run the docs truth pass over this repository (or --root DIR).

Flags stale, blocked, and medical/GxP claims for review. Exit 0 by default
(review aid); pass --fail-on-findings to make findings fatal in CI.
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from dirgha_science.truthpass import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
