"""Evidence packs (VeriQ schema): the checkable claim bundle for a run.

A pack must carry: a real classical baseline, resource counts, quantified
assumptions (value + source + sensitivity), an explicit limitations section,
and claims that each cite which evidence section supports them.
Validation is structural — it cannot prove numbers true, only that the pack
is complete enough for a third party to check.
"""
from __future__ import annotations

SECTIONS = ("classical_baseline", "resources", "physical")


def validate_pack(pack: dict) -> list[str]:
    errors: list[str] = []

    def need(cond: bool, msg: str) -> None:
        if not cond:
            errors.append(msg)

    need(isinstance(pack.get("task_id"), str) and pack["task_id"], "task_id required")
    base = pack.get("classical_baseline") or {}
    need(bool(base.get("method")), "classical_baseline.method required")
    need(isinstance(base.get("score"), (int, float)), "classical_baseline.score must be numeric")
    need(bool(base.get("hardware")), "classical_baseline.hardware required")
    need(isinstance(base.get("seeds"), list) and len(base["seeds"]) > 0,
         "classical_baseline.seeds must be a non-empty list")
    need(isinstance(base.get("wallclock_s"), (int, float)) and base["wallclock_s"] >= 0,
         "classical_baseline.wallclock_s must be >= 0")

    res = pack.get("resources") or {}
    for k in ("logical_qubits", "t_count"):
        need(isinstance(res.get(k), (int, float)) and res[k] >= 0,
             f"resources.{k} must be a non-negative number")

    phys = pack.get("physical") or {}
    need(bool(phys.get("architecture")), "physical.architecture required")
    need(bool(phys.get("qec_code")), "physical.qec_code required")

    assumptions = pack.get("assumptions")
    need(isinstance(assumptions, list) and len(assumptions) > 0, "assumptions must be a non-empty list")
    for i, a in enumerate(assumptions or []):
        need(bool(a.get("name")), f"assumptions[{i}].name required")
        need("value" in a, f"assumptions[{i}].value required")
        need(bool(a.get("source")), f"assumptions[{i}].source required (every constant is sourced)")
        sens = a.get("sensitivity")
        need(isinstance(sens, list) and len(sens) == 2 and sens[0] <= sens[1],
             f"assumptions[{i}].sensitivity must be [lo, hi] with lo <= hi")

    need(isinstance(pack.get("limitations"), list) and len(pack["limitations"]) > 0,
         "limitations must be a non-empty list (state where the claim fails)")

    for i, c in enumerate(pack.get("claims") or []):
        need(bool(c.get("text")), f"claims[{i}].text required")
        refs = c.get("evidence_refs") or []
        need(len(refs) > 0, f"claims[{i}] must cite evidence_refs")
        for r in refs:
            need(r in SECTIONS, f"claims[{i}] unknown evidence_ref '{r}'")
    return errors


def build_pack(pack: dict) -> dict:
    errors = validate_pack(pack)
    if errors:
        raise ValueError("invalid evidence pack: " + "; ".join(errors))
    return pack
