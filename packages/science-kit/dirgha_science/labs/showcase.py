"""Full-vision showcase: gaps -> hypotheses -> campaign -> receipt -> report.

One deterministic offline pass through the whole Labs story using the
components already proven by their own test suites:

1. Hypothesis queue ranked by novelty (from evidence gaps).
2. Closed-loop campaign whose instrument is a simulator (hash-seeded
   measurement from hypothesis novelty/support — no hardware, no network).
3. Citation verification + report rendering on the committed fixture.
4. Ed25519 receipt over the campaign summary (skipped cleanly without
   `cryptography`, never faked).

This is the executable specification a physical lab adapter must satisfy:
swap the instrument callable for a PyLabRobot/Wei-backed one and the same
loop, receipts, and report apply unchanged.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from .campaign import Measurement, run_campaign
from .hypotheses import HypothesisQueue

FIXTURES = Path(__file__).resolve().parent.parent.parent / "tests" / "labs" / "fixtures"

_GAPS = [
    ("Does vitamin D supplementation change HbA1c in PCOS specifically?", ["SYN-PAPER-001"]),
    ("Do SGLT2 inhibitors change eGFR slope in early PCOS?", ["SYN-PAPER-004"]),
    ("Is metformin-associated B12 deficiency dose-dependent?", ["SYN-PAPER-002", "SYN-PAPER-005"]),
]

_CORPUS_TERMS = {"vitamin", "hba1c", "metformin", "diabetes", "placebo", "trial"}


def _simulated_measurement(sample: dict[str, Any]) -> Measurement:
    seed_text = f"{sample['hypothesis_id']}:{sample['x']}"
    jitter = (int(hashlib.sha256(seed_text.encode()).hexdigest()[:6], 16) % 1000) / 1000.0
    value = sample["x"] * 0.9 + jitter * 0.1
    return Measurement(sample_id=sample["hypothesis_id"], value=round(value, 6), unit="sim-score")


def run_showcase() -> dict[str, Any]:
    queue = HypothesisQueue(corpus_terms=_CORPUS_TERMS)
    for text, refs in _GAPS:
        queue.add(text, source_run_id="showcase-fixture", support_refs=refs)
    ranked = queue.rank()

    order = iter(ranked)

    def proposer(step: int, history: list[dict[str, Any]]) -> dict[str, Any]:
        hyp = next(order)
        return {"hypothesis_id": hyp.id, "x": round(hyp.novelty_score, 6)}

    campaign = run_campaign(
        "showcase-campaign",
        proposer=proposer,
        instrument=_simulated_measurement,
        max_experiments=len(ranked),
    )

    from .contextdesk.citations import load_corpus
    from .contextdesk.output import parse_json_content
    from .report import render_report

    records = load_corpus(FIXTURES / "corpus" / "synthetic-records.jsonl")
    evidence_map = parse_json_content((FIXTURES / "responses" / "evidence-map.example.json").read_text())
    report_md = render_report(evidence_map, records, title="Showcase evidence report")

    summary: dict[str, Any] = {
        "hypotheses_ranked": [h.id for h in ranked],
        "campaign_best_sample": campaign.best_sample,
        "campaign_best_value": campaign.best_value,
        "campaign_steps": len(campaign.steps),
        "report_chars": len(report_md),
        "receipt": None,
    }
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        from .receipts import sign_receipt, verify_receipt

        key = Ed25519PrivateKey.from_private_bytes(b"\x07" * 32)  # demo key, deterministic
        receipt = sign_receipt(
            {
                "campaign_id": campaign.campaign_id,
                "best_sample": campaign.best_sample,
                "best_value": campaign.best_value,
                "steps": campaign.to_dict()["steps"],
            },
            key,
        )
        summary["receipt"] = {"verified": verify_receipt(receipt)}
    except ImportError:
        summary["receipt"] = {"verified": None, "note": "cryptography absent; receipt skipped, not faked"}
    summary["canonical"] = hashlib.sha256(
        json.dumps(summary, sort_keys=True, default=str).encode()
    ).hexdigest()[:16]
    return summary
