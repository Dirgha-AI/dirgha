"""Evidence-prompt builder (T09/T12 remainder): dossier + corpus -> prompt text.

Interim integration mirrors ``evidence.py``: ``contextdesk`` is consumed by
path dependency (``/root/sancho-personal-lab/src``, Apache-2.0) until a
versioned package exists - see
``docs/reference-notes/contextdesk-integration.md`` (blockers B1-B8).

Signature adaptation (noted as required): the upstream API in
``contextdesk.prompt`` is::

    build_messages(dossier: Mapping, *, file_id: str,
                   corpus: CorpusSummary, task_text=TASK_TEXT)
        -> list[dict]                 # then prompt_text(messages) -> str

    CorpusSummary(n_records, estimated_tokens, manifest_sha256).line()
    dossier_json(dossier) / SYSTEM_PROMPT / TASK_TEXT
    prompt_text(messages)             # file parts -> "[corpus file part]"

whereas this module's contract is::

    build_evidence_prompt(dossier_path, corpus_summary) -> str

``evidence.run_evidence_job`` transports a single ``str``, so the upstream
message list is flattened with ``prompt_text``. Adaptations, faithfully:

* ``dossier_path`` (str/Path, or an already-loaded Mapping) is loaded via
  ``contextdesk.dossier.load_dossier`` and, by default, checked via
  ``validate_dossier`` (fail closed, as in ``contextdesk.cli._cmd_run``)
  instead of taking a Mapping directly.
* ``file_id`` is not part of the required signature, so it is an optional
  keyword-only arg. When omitted a placeholder satisfies the upstream
  ``build_messages`` requirement; ``prompt_text`` renders every file part
  as ``"[corpus file part]"``, so the placeholder never appears in (and is
  never sent as part of) the returned string.
* ``corpus_summary`` accepts a ``contextdesk.prompt.CorpusSummary``, a
  plain ``str`` summary line, or a Mapping with ``n_records`` /
  ``estimated_tokens`` / ``manifest_sha256`` keys. A string is wrapped in a
  duck-typed ``line()`` holder so ``build_messages`` is reused unchanged;
  a Mapping is converted to a real ``CorpusSummary``. ``None``/empty omits
  the corpus line (the file-part marker and dossier/task still follow the
  upstream order). Other types fail closed with ``TypeError``.
"""

from __future__ import annotations

import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping

CONTEXTDESK_SRC = Path(__file__).resolve().parent

__all__ = ["build_evidence_prompt"]


def _load_contextdesk_prompt():
    try:
        import contextdesk  # noqa: F401
    except ImportError:
        if str(CONTEXTDESK_SRC) not in sys.path:
            sys.path.insert(0, str(CONTEXTDESK_SRC))
        import contextdesk  # noqa: F401
    from contextdesk.dossier import load_dossier, validate_dossier
    from contextdesk.prompt import (
        SYSTEM_PROMPT,
        TASK_TEXT,
        CorpusSummary,
        build_messages,
        dossier_json,
        prompt_text,
    )

    return (
        load_dossier,
        validate_dossier,
        SYSTEM_PROMPT,
        TASK_TEXT,
        CorpusSummary,
        build_messages,
        dossier_json,
        prompt_text,
    )


@dataclass(frozen=True)
class _TextCorpusSummary:
    """Duck-typed stand-in so a plain string line reuses ``build_messages``."""

    text: str

    def line(self) -> str:
        return self.text


def _normalise_corpus(corpus_summary: Any, corpus_summary_cls: Any):
    """Return an object with ``line()`` for ``build_messages``, or None."""

    if corpus_summary is None:
        return None
    if isinstance(corpus_summary, corpus_summary_cls):
        return corpus_summary
    if isinstance(corpus_summary, str):
        text = corpus_summary.strip()
        return _TextCorpusSummary(text) if text else None
    if isinstance(corpus_summary, Mapping):
        return corpus_summary_cls(
            n_records=int(corpus_summary.get("n_records", 0)),
            estimated_tokens=int(corpus_summary.get("estimated_tokens", 0)),
            manifest_sha256=str(corpus_summary.get("manifest_sha256", "not-recorded")),
        )
    if callable(getattr(corpus_summary, "line", None)):
        return corpus_summary
    raise TypeError(
        "corpus_summary must be a CorpusSummary, a str line, or a Mapping "
        f"with n_records/estimated_tokens/manifest_sha256; got {type(corpus_summary).__name__}"
    )


def build_evidence_prompt(
    dossier_path: str | Path | Mapping[str, Any],
    corpus_summary: Any,
    *,
    file_id: str | None = None,
    validate: bool = True,
) -> str:
    """Build the flattened evidence prompt for ``run_evidence_job``.

    Order is the upstream stable order: system prompt (including the
    schema instruction) -> corpus line/file part -> canonical dossier
    JSON -> task text.
    """

    (
        load_dossier,
        validate_dossier,
        system_prompt,
        task_text_default,
        corpus_summary_cls,
        build_messages,
        dossier_json,
        prompt_text,
    ) = _load_contextdesk_prompt()

    if isinstance(dossier_path, Mapping):
        dossier = dict(dossier_path)
    else:
        dossier = load_dossier(dossier_path)
    if validate:
        validate_dossier(dossier)

    corpus = _normalise_corpus(corpus_summary, corpus_summary_cls)
    corpus_file_id = file_id if file_id else "corpus"

    if corpus is not None:
        messages = build_messages(
            dossier,
            file_id=corpus_file_id,
            corpus=corpus,
            task_text=task_text_default,
        )
        return prompt_text(messages)

    # No corpus summary: same upstream order minus the corpus line, still
    # flattened via contextdesk.prompt.prompt_text.
    messages = [
        {"role": "system", "content": system_prompt},
        {
            "role": "user",
            "content": [
                {"type": "file", "file": {"file_id": corpus_file_id}},
                {
                    "type": "text",
                    "text": "Dossier (fictional composite, no real person):\n"
                    + dossier_json(dossier),
                },
                {"type": "text", "text": task_text_default},
            ],
        },
    ]
    return prompt_text(messages)
