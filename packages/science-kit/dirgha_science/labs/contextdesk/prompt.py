"""Prompt assembly with a stable order: system -> corpus file -> dossier -> task.

The corpus is a file part (uploaded once through the Files API); the dossier is
small enough to stay inline. Ordering is fixed so repeated eval runs can reuse
the corpus prefix cache.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

SYSTEM_PROMPT = """\
You are Sancho Context Desk, a research-synthesis harness. You receive one
fictional composite patient dossier and a corpus of open-access biomedical
literature, in one request.

Hard rules:
1. You are not a clinician. Never diagnose, never name one condition as the
   answer, never recommend or adjust treatment, never give doses. Your output is
   material for clinician review only.
2. Every factual claim about the literature must cite paper_id AND record_id
   from the corpus, with a verbatim quote (<= 300 characters) from that record.
   If you cannot cite it, put it in model_synthesis_claims with
   needs_clinician = true. Never invent identifiers.
3. Separate supporting from contradicting evidence. Surface conflicts across
   documents: paper vs paper, dossier document vs dossier document, paper vs
   dossier.
4. Grade evidence quality by study design, size, consistency and bias risk.
   Say "insufficient" when it is.
5. The dossier is fictional. Do not infer identity. Do not use real-person data.
6. Output only JSON that matches the schema."""

TASK_TEXT = """\
Task: build an evidence map.
- case_summary: one-line summary, key abnormalities, data-quality issues.
  Carry ageBand verbatim from dossier demographics.age_band (scrubbed band
  only) when the dossier records it; omit ageBand entirely rather than
  writing "not recorded" when it does not. A conflicted duration must
  surface as a clinician question naming both readings, never as a single
  asserted duration.
- explanations: candidate explanations, each with confidence and evidence grade.
- evidence_items: supports/contradicts, each with paper_id, record_id, section,
  verbatim quote, and the claim it supports.
- cross_document_conflicts: topic, both sides (evidence ids), why it matters.
- dossier_conflicts: field A vs field B, and the interpretations they allow.
- gaps: what the corpus/dossier cannot answer.
- clinician_questions: exact questions a clinician must answer, and what would change.
- research_plan: tasks that can run on public literature alone (the
  de-identified question is enough) vs tasks that require the clinical record.
  Never put the dossier into a public-literature task."""


@dataclass(frozen=True)
class CorpusSummary:
    n_records: int
    estimated_tokens: int
    manifest_sha256: str

    def line(self) -> str:
        return (
            f"Corpus: {self.n_records} records, ~{self.estimated_tokens:,} tokens, "
            f"manifest sha256 {self.manifest_sha256}. Attached as a file."
        )


def dossier_json(dossier: Mapping[str, Any]) -> str:
    """Canonical dossier text: sorted keys, stable whitespace."""

    return json.dumps(dossier, indent=2, sort_keys=True, ensure_ascii=False)


def build_user_content(
    dossier: Mapping[str, Any],
    *,
    file_id: str,
    corpus: CorpusSummary,
    task_text: str = TASK_TEXT,
) -> list[dict[str, Any]]:
    """Content parts in the fixed order corpus -> dossier -> task."""

    if not file_id:
        raise ValueError("file_id is required for the corpus part")
    return [
        {"type": "text", "text": corpus.line()},
        {"type": "file", "file": {"file_id": file_id}},
        {
            "type": "text",
            "text": "Dossier (fictional composite, no real person):\n" + dossier_json(dossier),
        },
        {"type": "text", "text": task_text},
    ]


def build_messages(
    dossier: Mapping[str, Any],
    *,
    file_id: str,
    corpus: CorpusSummary,
    task_text: str = TASK_TEXT,
) -> list[dict[str, Any]]:
    """The full message list, in stable order."""

    return [
        {"role": "system", "content": SYSTEM_PROMPT},
        {
            "role": "user",
            "content": build_user_content(
                dossier, file_id=file_id, corpus=corpus, task_text=task_text
            ),
        },
    ]


def prompt_text(messages: Sequence[Mapping[str, Any]]) -> str:
    """Flatten messages for hashing/debugging. Never contains secrets."""

    parts: list[str] = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            for item in content:
                if isinstance(item, Mapping) and item.get("type") == "text":
                    parts.append(str(item.get("text", "")))
                elif isinstance(item, Mapping) and item.get("type") == "file":
                    parts.append("[corpus file part]")
    return "\n\n".join(parts)
