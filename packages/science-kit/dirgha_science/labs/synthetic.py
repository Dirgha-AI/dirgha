"""Deterministic synthetic composite dossier generator.

Each dossier mirrors the shape of the fictional composite fixture
``composite-001.json`` (``_disclaimer``, ``demographics``, ``encounter``,
``history``, ``medications``, ``labs``, ``exams_and_tests``, ``documents``,
``data_quality``), but every value is invented here. No real patient data
is used or embedded anywhere.

Determinism
-----------
All randomness comes from a single ``random.Random(seed)`` instance drawn
from sequentially, in a fixed order, over ordered tuple pools. No global
random state, wall clock, UUIDs, or hash-order-dependent iteration is used,
so a fixed ``(seed, n)`` yields byte-identical JSON on every run, and
``generate_composite(seed, k)`` is a prefix of ``generate_composite(seed, n)``
for ``k <= n``.

Identifiers
-----------
The only identifier minted here is the pseudonymous
``composite-<seed>-<i>`` (0-based ``i``), used as ``dossier_id`` and as the
prefix of every ``doc_id`` / ``source_document``. ``demographics.contact``
is always ``None`` and every dossier carries the fictional /
composite / no-real-person flags.

Validation
-----------
When ``contextdesk.dossier.validate_dossier`` is importable -- directly, or
via the interim path-dependency pattern used by ``evidence.py``
(``/root/sancho-personal-lab/src`` inserted on ``sys.path``) -- each dossier
is validated with it and any failure propagates (fail closed). When it is
not importable, ``_mirror_validate`` mirrors its required-keys contract:
the three true flags, non-empty ``dossier_id`` / ``schema_version`` /
``provenance`` / ``_disclaimer``, and a null ``contact``.
"""

from __future__ import annotations

import random
import sys
from pathlib import Path
from typing import Any

CONTEXTDESK_SRC = Path(__file__).resolve().parent

__all__ = ["generate_composite"]

_DISCLAIMER = (
    "FICTIONAL COMPOSITE. Generated for a research-synthesis demo. "
    "Not a real person. No real identifiers."
)
_SCHEMA_VERSION = "0.1.0"

_INITIALS = ("A", "B", "C", "D", "E", "F")
_AGE_BANDS = ("25-29", "35-39", "45-49", "55-59", "65-69", "75-79")
_SEXES = ("female", "male")
_SETTINGS = (
    "Demo District Hospital (fictional), outpatient diabetes clinic",
    "Demo District Hospital (fictional), outpatient general clinic",
    "Demo Community Clinic (fictional), outpatient diabetes clinic",
)
_PRESENTING_CONCERNS = (
    "thirst",
    "polyuria",
    "fatigue",
    "blurred vision",
    "weight change",
    "numbness",
    "breathlessness",
)
_PAST_MEDICAL_HISTORY = (
    "type 2 diabetes (established)",
    "hypertension",
    "hyperlipidaemia",
    "asthma",
    "osteoarthritis",
)
_FAMILY_HISTORY = (
    "no family history of diabetes",
    "mother with type 2 diabetes",
    "father with type 2 diabetes",
    "parents with hypertension",
)
_SOCIAL_HISTORY = (
    "non-smoker",
    "sedentary desk work",
    "regular walking",
    "manual work",
    "non-drinker",
)
_ALLERGIES = (
    ("none recorded",),
    ("no known allergy recorded",),
    ("penicillin (fictional record)",),
)
_IMMUNISATIONS = (
    ("tetanus booster, year not recorded",),
    ("influenza vaccine, year not recorded",),
)
# (name, strength, frequency) -- fictional administrations of common drugs.
_MEDICATIONS = (
    ("metformin", "1000 mg", "twice daily"),
    ("metformin", "500 mg", "once daily"),
    ("amlodipine", "5 mg", "once daily"),
    ("lisinopril", "10 mg", "once daily"),
    ("atorvastatin", "20 mg", "once daily"),
    ("gliclazide", "80 mg", "twice daily"),
)
_EXAMS = (
    "No foot ulcer seen. Reduced vibration sense at the left great toe, recorded once.",
    "No foot ulcer seen. Vibration sense intact at both great toes.",
    "Mild ankle swelling. No foot ulcer seen.",
)
_ECGS = (
    "Sinus rhythm, no acute change.",
    "Sinus rhythm, rate within normal limits.",
)
_IMAGING = (
    "No imaging in this episode.",
    "Chest imaging not performed in this episode.",
)
_POLYURIA_WEEKS = (2, 4, 6, 12)
_KNOWN_GAPS = (
    "single fictional encounter only",
    "no repeat laboratory panel in this composite",
    "only fictional source documents are included",
)


def _load_validate_dossier():
    """Return contextdesk's ``validate_dossier`` if importable, else None.

    Follows the interim path pattern in ``evidence.py``: try a plain import
    first, then insert the contextdesk source tree on ``sys.path``.
    """
    try:
        from contextdesk.dossier import validate_dossier

        return validate_dossier
    except Exception:  # noqa: BLE001 - fall back to the mirrored check below
        pass
    try:
        if str(CONTEXTDESK_SRC) not in sys.path:
            sys.path.insert(0, str(CONTEXTDESK_SRC))
        from contextdesk.dossier import validate_dossier

        return validate_dossier
    except Exception:  # noqa: BLE001 - mirrored validation applies instead
        return None


def _mirror_validate(dossier: dict[str, Any]) -> None:
    """Mirror ``validate_dossier``'s required-keys contract (fallback only)."""
    errors: list[str] = []
    for flag in ("fictional", "composite", "no_real_person"):
        if dossier.get(flag) is not True:
            errors.append(f"{flag} must be true, got {dossier.get(flag)!r}")
    for field in ("dossier_id", "schema_version", "provenance", "_disclaimer"):
        value = dossier.get(field)
        if not isinstance(value, str) or not value.strip():
            errors.append(f"{field} must be a non-empty string")
    demographics = dossier.get("demographics")
    if not isinstance(demographics, dict) or demographics.get("contact") is not None:
        errors.append("demographics.contact must be null")
    if errors:
        raise ValueError("dossier failed the mirrored synthetic guard:\n- " + "\n- ".join(errors))


def _range_flag(value: float, *, low: float, high: float) -> str:
    """Flag against an inclusive reference range [low, high]."""
    if value > high:
        return "high"
    if value < low:
        return "low"
    return "normal"


def _generate_one(rng: random.Random, seed: int, index: int) -> dict[str, Any]:
    pseudonym = f"composite-{seed}-{index}"
    opd_doc = f"{pseudonym}-doc-opd"
    discharge_doc = f"{pseudonym}-doc-discharge"
    labs_doc = f"{pseudonym}-doc-labs"
    pharmacy_doc = f"{pseudonym}-doc-pharmacy"
    family_doc = f"{pseudonym}-doc-family"
    old_doc = f"{pseudonym}-doc-old"

    display_name = f"{rng.choice(_INITIALS)}. Demo"
    age_band = rng.choice(_AGE_BANDS)
    sex = rng.choice(_SEXES)
    height_cm = rng.randint(150, 190)
    weight_kg = rng.randint(55, 130)
    bmi = round(weight_kg / (height_cm / 100) ** 2, 1)

    setting = rng.choice(_SETTINGS)
    presenting_concerns = rng.sample(_PRESENTING_CONCERNS, rng.randint(2, 3))

    bp_today = f"{rng.randint(115, 155)}/{rng.randint(75, 95)} mmHg"
    pulse_today = rng.randint(60, 100)
    bp_old = f"{rng.randint(115, 150)}/{rng.randint(75, 92)} mmHg"
    pulse_old = rng.randint(60, 98)
    old_weight_kg = max(40, weight_kg + rng.randint(-6, 6))

    past_medical_history = rng.sample(_PAST_MEDICAL_HISTORY, rng.randint(1, 3))
    family_history = rng.choice(_FAMILY_HISTORY)
    social_history = rng.sample(_SOCIAL_HISTORY, rng.randint(1, 2))
    allergies = list(rng.choice(_ALLERGIES))
    immunisations = list(rng.choice(_IMMUNISATIONS))

    medications: list[dict[str, Any]] = [
        {
            "name": name,
            "strength": strength,
            "frequency": frequency,
            "source_document": pharmacy_doc,
            "as_recorded": True,
        }
        for name, strength, frequency in rng.sample(_MEDICATIONS, rng.randint(1, 3))
    ]
    meds_text = "; ".join(
        f"{med['name']} {med['strength']} {med['frequency']}" for med in medications
    )

    hba1c = round(rng.uniform(5.0, 11.0), 1)
    egfr = rng.randint(45, 120)
    creatinine = round(rng.uniform(0.5, 2.8), 1)
    potassium = round(rng.uniform(3.0, 5.5), 1)
    labs: list[dict[str, Any]] = [
        {
            "analyte": "HbA1c",
            "value": hba1c,
            "unit": "%",
            "reference_range": "<7.0",
            "collection_day": -14,
            "result_day": -13,
            "source_document": labs_doc,
            "flag": "high" if hba1c >= 7.0 else "normal",
        },
        {
            "analyte": "eGFR",
            "value": egfr,
            "unit": "mL/min/1.73 m2",
            "reference_range": ">60",
            "collection_day": -14,
            "result_day": -13,
            "source_document": labs_doc,
            "flag": "normal" if egfr > 60 else "low",
        },
        {
            "analyte": "creatinine",
            "value": creatinine,
            "unit": "mg/dL",
            "reference_range": "0.6-1.1",
            "collection_day": -14,
            "result_day": -13,
            "source_document": labs_doc,
            "flag": _range_flag(creatinine, low=0.6, high=1.1),
        },
        {
            "analyte": "potassium",
            "value": potassium,
            "unit": "mmol/L",
            "reference_range": "3.5-5.0",
            "collection_day": -14,
            "result_day": -13,
            "source_document": labs_doc,
            "flag": _range_flag(potassium, low=3.5, high=5.0),
        },
    ]
    labs_text = "; ".join(
        f"{lab['analyte']} {lab['value']} {lab['unit']} ({lab['flag']})" for lab in labs
    )

    exam = rng.choice(_EXAMS)
    ecg = rng.choice(_ECGS)
    imaging = rng.choice(_IMAGING)
    polyuria_weeks = rng.choice(_POLYURIA_WEEKS)

    return {
        "_disclaimer": _DISCLAIMER,
        "dossier_id": pseudonym,
        "schema_version": _SCHEMA_VERSION,
        "fictional": True,
        "composite": True,
        "no_real_person": True,
        "provenance": (
            f"Synthetic composite generated deterministically from seed {seed} "
            "for a research-synthesis demo. Every value is invented; "
            "no real person or record contributed to it."
        ),
        "demographics": {
            "display_name": display_name,
            "age_band": age_band,
            "sex": sex,
            "height_cm": height_cm,
            "weight_kg": weight_kg,
            "bmi": bmi,
            "contact": None,
        },
        "encounter": {
            "setting": setting,
            "presenting_concerns": presenting_concerns,
            "timeline_days": {
                "old_note": -21,
                "lab_collection": -14,
                "lab_result": -13,
                "discharge": -7,
                "pharmacy_refill": -3,
                "family_interview": -2,
                "today": 0,
            },
            "vitals": [
                {
                    "day": 0,
                    "blood_pressure": bp_today,
                    "pulse": pulse_today,
                    "weight_kg": weight_kg,
                },
                {
                    "day": -21,
                    "blood_pressure": bp_old,
                    "pulse": pulse_old,
                    "weight_kg": old_weight_kg,
                },
            ],
        },
        "history": {
            "past_medical_history": past_medical_history,
            "family_history_as_recorded": {
                "opd_note": family_history,
                "family_interview": family_history,
            },
            "social_history": social_history,
            "allergies": allergies,
            "immunisations": immunisations,
        },
        "medications": medications,
        "labs": labs,
        "exams_and_tests": {
            "exam": exam,
            "ecg": ecg,
            "imaging": imaging,
        },
        "documents": [
            {
                "doc_id": opd_doc,
                "day": 0,
                "type": "OPD note",
                "author_role": "outpatient clinician (fictional)",
                "text": (
                    f"{display_name}, age band {age_band}, {past_medical_history[0]}. "
                    f"Reports polyuria for {polyuria_weeks} weeks. "
                    f"Weight {weight_kg} kg today. Blood pressure {bp_today}."
                ),
            },
            {
                "doc_id": discharge_doc,
                "day": -7,
                "type": "discharge summary",
                "author_role": "ward clinician (fictional)",
                "text": (
                    f"Medication reconciliation on discharge: continue {meds_text}. "
                    "Follow-up in the outpatient clinic."
                ),
            },
            {
                "doc_id": labs_doc,
                "day": -14,
                "type": "laboratory report",
                "author_role": "laboratory (fictional)",
                "text": (
                    f"{labs_text}. Specimen collected day -14; "
                    "report resulted day -13."
                ),
            },
            {
                "doc_id": pharmacy_doc,
                "day": -3,
                "type": "pharmacy record",
                "author_role": "pharmacist (fictional)",
                "text": (
                    f"Dispensed: {meds_text}. "
                    "Refill recorded three days before the visit."
                ),
            },
            {
                "doc_id": family_doc,
                "day": -2,
                "type": "family interview",
                "author_role": "family member (fictional)",
                "text": (
                    f"Family reports {family_history}. "
                    f"Family reports polyuria for {polyuria_weeks} weeks. "
                    "Family is unsure about the current medication list."
                ),
            },
            {
                "doc_id": old_doc,
                "day": -21,
                "type": "old note",
                "author_role": "outpatient clinician (fictional)",
                "text": (
                    f"Weight {old_weight_kg} kg three weeks ago. "
                    f"Blood pressure {bp_old}."
                ),
            },
        ],
        "data_quality": {
            "known_gaps": list(_KNOWN_GAPS),
            "planted_conflict_ids": [],
        },
    }


def generate_composite(seed: int, n: int) -> list[dict[str, Any]]:
    """Generate ``n`` deterministic synthetic composite dossiers from ``seed``.

    Fixed seed -> byte-identical output. Pseudonymous ids only:
    ``composite-<seed>-<i>`` with 0-based ``i``. Each dossier is validated
    via contextdesk ``validate_dossier`` when importable (interim
    ``sys.path`` pattern as in ``evidence.py``), else via the mirrored
    required-keys check documented at the top of this module.
    """
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise TypeError(f"seed must be an int, got {type(seed).__name__}")
    if isinstance(n, bool) or not isinstance(n, int):
        raise TypeError(f"n must be an int, got {type(n).__name__}")
    if n < 0:
        raise ValueError(f"n must be >= 0, got {n}")

    rng = random.Random(seed)
    validate_dossier = _load_validate_dossier()
    dossiers: list[dict[str, Any]] = []
    for index in range(n):
        dossier = _generate_one(rng, seed, index)
        if validate_dossier is not None:
            validate_dossier(dossier)  # fail closed: errors propagate
        else:
            _mirror_validate(dossier)
        dossiers.append(dossier)
    return dossiers
