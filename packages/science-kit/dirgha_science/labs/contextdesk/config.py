"""Environment, model ID and path constants.

Nothing here performs network access or reads a secret at import time.
The offline slice never needs an API key.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]


def _find_fixtures_dir() -> Path:
    """Vendored-location aware fixture lookup (adapted for dirgha_science.labs).

    Override with SANCHO_FIXTURES_DIR; otherwise prefer <root>/tests/labs/fixtures
    (Science packaging), falling back to <root>/fixtures (standalone layout).
    """

    override = os.environ.get("SANCHO_FIXTURES_DIR")
    if override:
        return Path(override)
    for candidate in (REPO_ROOT / "tests" / "labs" / "fixtures", REPO_ROOT / "fixtures"):
        if (candidate / "responses" / "evidence-map.example.json").exists():
            return candidate
    return REPO_ROOT / "fixtures"


FIXTURES_DIR = _find_fixtures_dir()
OUT_DIR = REPO_ROOT / "out"
CACHE_DIR = REPO_ROOT / ".cache"
SUBQ_FILES_CACHE = CACHE_DIR / "subq-files.json"
DEFAULT_CORPUS = OUT_DIR / "corpus" / "corpus.jsonl"
DEFAULT_MANIFEST = OUT_DIR / "corpus" / "manifest.json"
DEFAULT_EVIDENCE_MAP = OUT_DIR / "evidence-map.json"
RUNS_DIR = OUT_DIR / "runs"

EXAMPLE_RESPONSE = FIXTURES_DIR / "responses" / "evidence-map.example.json"
SYNTHETIC_CORPUS = FIXTURES_DIR / "corpus" / "synthetic-records.jsonl"
COMPOSITE_DOSSIER = FIXTURES_DIR / "dossier" / "composite-001.json"
PLANTED_CONFLICTS = FIXTURES_DIR / "planted-conflicts.json"

# Versioned model ID, never `-latest` for recorded runs.
DEFAULT_MODEL = "subq-savant-1.4"

# Long-context budget facts used by the live path (see docs/ARCHITECTURE.md).
# Measured 2026-12-10 (Europe PMC probe): a 500-full-text mix hits the hard
# gate at medians and exceeds the window at means, so the corpus target is 2.5M.
CONTEXT_WINDOW_TOKENS = 4_000_000
CORPUS_TARGET_TOKENS = 2_500_000
PROMPT_HARD_GATE_TOKENS = 3_400_000
TOKENIZER_SAFETY_MARGIN = 1.15
QUOTE_MAX_CHARS = 300


@dataclass(frozen=True)
class Settings:
    """Runtime settings. The offline path only needs `model`."""

    model: str
    api_key: str | None
    base_url: str | None

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            model=os.environ.get("CONTEXTDESK_MODEL", DEFAULT_MODEL),
            api_key=os.environ.get("SUBQ_API_KEY") or None,
            base_url=os.environ.get("SUBQ_BASE_URL") or None,
        )

    def require_live(self) -> None:
        missing = []
        if not self.api_key:
            missing.append("SUBQ_API_KEY")
        if not self.base_url:
            missing.append("SUBQ_BASE_URL")
        if missing:
            raise RuntimeError(
                "live Savant path needs " + ", ".join(missing) + " (see .env.example)"
            )
