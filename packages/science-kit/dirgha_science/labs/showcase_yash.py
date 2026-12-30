"""Yash/PopVax-pattern showcase, deep version (offline, no patient data).

Full-loop demonstration patterned on PopVax's open personalized-mRNA-vaccine
project for Yash (verified from the public repo 2026-12-15):

    public sources (7, hash-archived)
      -> cited synthesis, verifier-gated (deterministic fake synthesizer;
         live path = SubQ transport, proven separately)
      -> hypothesis queue (novelty-ranked, from gaps + design questions)
      -> closed-loop campaign (simulated instrument)
      -> independent reviewer (self-review impossible by construction)
      -> cited report (renders only if verification is unchanged-clean)
      -> Ed25519 receipt over the whole summary

Guardrails: only short public project-description facts are used as fixture
records (design iteration table, Design #4 composition, community audit
summaries — all from the project's public READMEs, credited inline). No
raw sequencing data is fetched or used, no clinical advice is produced,
and no affiliation with PopVax is implied.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from .campaign import Measurement, run_campaign
from .deepresearch import DeepResearchLoop, FakeConnector, SourceRecord
from .hypotheses import HypothesisQueue

SOURCES = [
    SourceRecord(
        url="https://github.com/popvax/yash",
        title="popvax/yash — personalized mRNA cancer vaccine, made in the open",
        text=(
            "PopVax developed a personalized cancer vaccine for Yash at the RNA Foundry "
            "and shared tumour DNA, tumour RNA, matched-normal DNA and vaccine designs "
            "openly so other researchers could audit and help refine the work. After "
            "community audits and pull requests were incorporated, contributions closed "
            "in December 2026 as the project moved toward manufacturing, and the "
            "repository remains public as an open reference for transparency and verification."
        ),
    ),
    SourceRecord(
        url="https://github.com/popvax/yash/tree/main/designs",
        title="Four recorded designs, retained for comparison",
        text=(
            "Design number one used tumour-only sequencing without matched-normal DNA "
            "and encoded 852 amino acids across 29 regions. Design two added paired "
            "tumour and matched-normal white-blood-cell DNA with 24 regions and 724 "
            "amino acids. Design three added Guardant plasma VUS additions reaching "
            "30 regions and 885 amino acids. Design four is the lead with 22 regions "
            "and a 673 amino acid protein."
        ),
    ),
    SourceRecord(
        url="https://github.com/popvax/yash/tree/main/designs/design-4",
        title="Design #4 lead candidate composition",
        text=(
            "Design four contains 22 antigen regions in a 673 amino acid protein: "
            "18 mutation-derived regions, one splice-derived region, one CTA or self "
            "region, and two CDH1 NRG1 fusion regions. The protein comprises 26 SEC, "
            "550 antigen, 42 linker and 55 MITD amino acids, a known RNA segment of "
            "2162 nucleotides, and an unspecified PolyA tail."
        ),
    ),
    SourceRecord(
        url="https://github.com/popvax/yash/tree/main/designs/allele-calibration",
        title="Community audit PR #8: allele calibration",
        text=(
            "Community PR eight audited Design three's per-allele nanomolar offset, "
            "HLA-C concentration and single-allele dependence offline, and its findings "
            "were used in Design four."
        ),
    ),
    SourceRecord(
        url="https://github.com/popvax/yash/tree/main/designs/community-hxrdxkxvxd",
        title="Community audit PR #9: strand-strict alternative construct",
        text=(
            "Community PR nine built an independent 16-region core plus a 15-region "
            "strand-strict alternative construct with safety audit. Its KCTD19 strand "
            "evidence and TJP2 rescue were used in Design four: KCTD19 showed zero "
            "coding-strand versus two opposite-strand mutant RNA fragments, while "
            "TJP2 p.S886P showed 29 coding-strand and zero opposite-strand fragments."
        ),
    ),
    SourceRecord(
        url="https://github.com/popvax/yash/tree/main/designs/design-3-read-audit",
        title="Community audit PR #12: read-level audit of Design #3",
        text=(
            "Community PR twelve audited Design three at read level covering splice "
            "multi-jump artifacts, CTA gDNA and GTEx healthy-tissue expression, HLA-I "
            "LOH and mutation deduplication. The HLA-B multi-jump bug bypassed the "
            "reference-join gate via an extra two-base deletion, and four splice slots "
            "plus four gDNA-like CTA regions were excluded in Design four."
        ),
    ),
    SourceRecord(
        url="https://github.com/popvax/yash/tree/main/docs/usage.md",
        title="Verification tooling: yash-vaccine verify / reproduce / compare",
        text=(
            "The project ships a yash-vaccine CLI. Verification and replay are offline "
            "by default with recorded evidence and checksums kept intact; raw-read or "
            "prediction reruns require documented Modal inputs and an explicit execute "
            "flag. Design four is the default verification and replay target."
        ),
    ),
]

_CORPUS_TERMS = {"vaccine", "mrna", "antigen", "tumour", "rna", "design", "audit"}


def _quote(record, start: int, length: int) -> str:
    text = " ".join(record.text.split())
    return text[start : start + length].rsplit(" ", 1)[0] if length < len(text) else text


_SEEN_RECORDS: list = []


def _fake_synthesizer(prompt: str, records: list) -> str:
    _SEEN_RECORDS.clear()
    _SEEN_RECORDS.extend(records)
    designs = next(r for r in records if "Four recorded designs" in r.text or "Design number one" in r.text)
    lead = next(r for r in records if "Design four contains" in r.text)
    payload = {
        "case_summary": "Open personalized-vaccine designs reviewed end-to-end through verification.",
        "explanations": [
            {"explanation_id": "ex-1", "label": "Design iteration improved the candidate", "rationale": "Four recorded designs retained for comparison."},
            {"explanation_id": "ex-2", "label": "Design #4 composition", "rationale": "22 regions, 673 amino acids, community audits incorporated."},
        ],
        "evidence_items": [
            {
                "evidence_id": "ev-1", "explanation_id": "ex-1",
                "paper_id": designs.paper_id, "record_id": designs.record_id,
                "section": designs.section, "stance": "supports", "study_type": "other",
                "claim_supported": "Four designs retained with decreasing protein length as evidence tightened.",
                "quote": _quote(designs, 120, 180),
            },
            {
                "evidence_id": "ev-2", "explanation_id": "ex-2",
                "paper_id": lead.paper_id, "record_id": lead.record_id,
                "section": lead.section, "stance": "supports", "study_type": "other",
                "claim_supported": "Lead design has 22 regions in a 673 amino acid protein.",
                "quote": _quote(lead, 0, 160),
            },
        ],
        "cross_document_conflicts": [],
        "dossier_conflicts": [],
        "gaps": [{"topic": "Manufacturing outcome is outside the public design record"}],
        "clinician_questions": [],
        "research_plan": [],
        "model_synthesis_claims": [],
        "safety": {
            "is_diagnosis": False, "treatment_recommendation": False,
            "dose_recommendation": False, "requires_clinician_review": True,
        },
    }
    return json.dumps(payload)


def run_yash_showcase() -> dict[str, Any]:
    connector = FakeConnector({"personalized mRNA vaccine open design audit": SOURCES})
    loop = DeepResearchLoop(connector, synthesizer=_fake_synthesizer, max_results=10)
    research = loop.run(
        "personalized mRNA vaccine open design audit",
        subquestions=["personalized mRNA vaccine open design audit"],
    )
    records = list(_SEEN_RECORDS)

    queue = HypothesisQueue(corpus_terms=_CORPUS_TERMS)
    for gap in (research["evidence_map"] or {}).get("gaps", []):
        queue.add(gap.get("topic", "unknown gap"), source_run_id="yash-showcase")
    queue.add(
        "Does a coding-strand agreement gate catch splice artifacts before design freeze?",
        source_run_id="yash-showcase",
        support_refs=[s["sha256"][:12] for s in research["archived_sources"]],
    )
    ranked = queue.rank()
    order = iter(ranked)

    def instrument(sample: dict[str, Any]) -> Measurement:
        jitter = (int(hashlib.sha256(sample["hypothesis_id"].encode()).hexdigest()[:6], 16) % 1000) / 1000.0
        return Measurement(sample_id=sample["hypothesis_id"], value=round(sample["x"] * 0.9 + jitter * 0.1, 6), unit="sim-score")

    campaign = run_campaign(
        "yash-showcase-campaign",
        proposer=lambda step, hist: {"hypothesis_id": (h := next(order)).id, "x": round(h.novelty_score, 6)},
        instrument=instrument,
        max_experiments=len(ranked),
    )

    from .report import render_report
    from .reviewer import review_evidence_map

    report_md = render_report(research["evidence_map"], records, title="Yash open-design showcase report")
    review = review_evidence_map(
        research["evidence_map"], records,
        producer_run_id="yash-showcase-producer", reviewer_run_id="yash-showcase-reviewer",
    )

    receipt_verified = None
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        from .receipts import sign_receipt, verify_receipt

        key = Ed25519PrivateKey.from_private_bytes(b"\x07" * 32)
        receipt = sign_receipt(
            {"campaign_id": campaign.campaign_id, "best_sample": campaign.best_sample,
             "archived": [s["sha256"] for s in research["archived_sources"]]},
            key,
        )
        receipt_verified = verify_receipt(receipt)
    except ImportError:
        receipt_verified = None

    return {
        "status": research["status"],
        "verify_passed": bool(research["verify_report"] and research["verify_report"]["passed"]),
        "archived_sources": len(research["archived_sources"]),
        "hypotheses_ranked": [h.id for h in ranked],
        "campaign_best_sample": campaign.best_sample,
        "campaign_steps": len(campaign.steps),
        "review_verdict": review.verdict,
        "report_chars": len(report_md),
        "receipt_verified": receipt_verified,
        "sources": [s.url for s in SOURCES],
    }
