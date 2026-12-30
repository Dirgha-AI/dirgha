"""Baseline program: cite the first two corpus records with verbatim quotes."""
import json
from pathlib import Path


def main() -> None:
    corpus_path = Path(__file__).resolve().parent.parent / "corpus.jsonl"
    records = [json.loads(line) for line in corpus_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    items = []
    for i, rec in enumerate(records[:2], start=1):
        text = " ".join(rec["text"].split())
        quote = text[:180].rsplit(" ", 1)[0]
        items.append(
            {
                "evidence_id": f"ev-{i}",
                "explanation_id": "ex-1",
                "paper_id": rec["paper_id"],
                "record_id": rec["record_id"],
                "section": rec["section"],
                "quote": quote,
            }
        )
    evidence_map = {
        "explanations": [{"explanation_id": "ex-1"}],
        "evidence_items": items,
        "cross_document_conflicts": [],
    }
    print(json.dumps({"evidence_map": evidence_map}))


if __name__ == "__main__":
    main()
