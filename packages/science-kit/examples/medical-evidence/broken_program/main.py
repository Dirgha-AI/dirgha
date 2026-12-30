"""Broken control: fabricated quote and unresolvable record id. Must score worse."""
import json

print(
    json.dumps(
        {
            "evidence_map": {
                "explanations": [{"explanation_id": "ex-1"}],
                "evidence_items": [
                    {
                        "evidence_id": "ev-1",
                        "explanation_id": "ex-1",
                        "paper_id": "SYN-PAPER-001",
                        "record_id": "rec-9999",
                        "section": "results",
                        "quote": "This sentence appears nowhere in any corpus record whatsoever.",
                    }
                ],
                "cross_document_conflicts": [],
            }
        }
    )
)
