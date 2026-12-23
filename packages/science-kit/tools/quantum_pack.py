"""Real quantum evidence pack for H2O/STO-3G (M1, no fixtures).

Chain: PySCF classical baseline (HF/MP2/CCSD totals) -> OpenFermion JW
(terms, qubits, lambda) -> Qualtran sparse qubitization walk operator
(T per query) -> total T via documented O(lambda/epsilon) query estimate
-> Azure QDK local estimator physical layer. Output validates against
dirgha_science.evidence schema. Requires: pyscf, openfermion, openfermionpyscf,
qualtran, qdk.
"""
from __future__ import annotations

import argparse
import importlib.metadata
import json
import math
import platform
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dirgha_science.evidence import build_pack

EPSILON_HA = 1.6e-3  # chemical-accuracy scale assumption (documented in pack)
BITS_STATE_PREP = 12
BITS_ROT_AA = 8


def main() -> int:
    ap = argparse.ArgumentParser(description="H2O quantum evidence pack (real counts)")
    ap.add_argument("--out", default="examples/quantum-pack/evidence.json")
    args = ap.parse_args()

    from pyscf import ao2mo, cc, gto, mp, scf

    mol = gto.M(atom=[("O", (0.0, 0.0, 0.0)),
                      ("H", (0.0, 0.756, -0.586)),
                      ("H", (0.0, -0.756, -0.586))],
                basis="sto-3g", charge=0, spin=0, verbose=0)
    t0 = time.perf_counter()
    mf = scf.RHF(mol).run(verbose=0)
    e_hf = float(mf.e_tot)

    def _corr(result) -> float:
        if hasattr(result, "e_tot"):
            return float(result.e_tot)
        if isinstance(result, (tuple, list)):
            return float(result[0])
        return float(result)

    mp2 = mp.MP2(mf); mp2.verbose = 0
    e_mp2 = e_hf + _corr(mp2.kernel())
    ccsd = cc.CCSD(mf); ccsd.verbose = 0
    e_ccsd = e_hf + _corr(ccsd.kernel())
    wallclock = round(time.perf_counter() - t0, 3)
    norb = mol.nao_nr()

    # Jordan-Wigner via OpenFermion-PySCF
    from openfermion import MolecularData as OFMolecularData
    from openfermion.transforms import jordan_wigner
    from openfermionpyscf import run_pyscf

    of_mol = OFMolecularData(mol.atom, basis="sto-3g", multiplicity=1, charge=0)
    mol_data = run_pyscf(of_mol)
    jw = jordan_wigner(mol_data.get_molecular_hamiltonian())
    jw_terms = len(jw.terms)
    lam = sum(abs(c) for term, c in jw.terms.items() if len(term) > 0)
    n_qubits = 2 * norb

    # Qualtran qubitization walk operator (sparse chemistry Hamiltonian)
    from qualtran.bloqs.chemistry.sparse.walk_operator import (
        get_walk_operator_for_sparse_chem_ham,
    )

    C = mf.mo_coeff
    hcore = mol.intor("int1e_kin") + mol.intor("int1e_nuc")
    tpq = C.T @ hcore @ C
    eris = ao2mo.restore(1, ao2mo.kernel(mol, C), norb)
    walk = get_walk_operator_for_sparse_chem_ham(tpq, eris, BITS_STATE_PREP, BITS_ROT_AA)
    tc = walk.t_complexity()
    t_per_query = int(tc.t)
    rotations_per_query = int(tc.rotations)

    # Total T-count estimate: qubitization QPE needs O(lambda/epsilon) walk calls
    # (constants omitted — labelled estimate in pack limitations).
    n_calls = math.ceil(lam / EPSILON_HA)
    total_t = t_per_query * n_calls
    total_rotations = rotations_per_query * n_calls

    # Azure QDK local estimator (physical layer, documented defaults)
    from qdk.estimator import EstimatorParams, LogicalCounts

    lc = LogicalCounts({
        "numQubits": n_qubits,
        "tCount": total_t,
        "rotationCount": total_rotations,
        "rotationDepth": total_rotations,
        "cczCount": 0,
        "ccixCount": 0,
        "measurementCount": 16,
    })
    est = lc.estimate(EstimatorParams())

    def _get(obj, *names):
        for n in names:
            if isinstance(obj, dict) and n in obj:
                return obj[n]
            if hasattr(obj, n):
                return getattr(obj, n)
        return None

    raw = vars(est)
    dump = raw.get("_data") or raw
    phys = _get(dump, "physicalCounts", "physical_counts")
    if phys is None:
        raise RuntimeError(f"EstimatorResult has no physical counts: {dump.keys()}")
    physical_qubits = int(_get(phys, "physicalQubits", "physical_qubits"))
    runtime_ns = float(_get(phys, "runtime"))
    job_params = _get(dump, "jobParams", "job_params")
    qec_name = _get(_get(job_params, "qecScheme", "qec_scheme"), "name") or "surface_code"

    pack = {
        "task_id": "quantum-evidence-pack",
        "tool_versions": {
            "pyscf": importlib.metadata.version("pyscf"),
            "qualtran": importlib.metadata.version("qualtran"),
            "qdk": importlib.metadata.version("qdk"),
        },
        "classical_baseline": {
            "method": "PySCF RHF/MP2/CCSD STO-3G (CCSD total reported)",
            "score": e_ccsd,
            "hardware": f"{platform.system()} {platform.machine()} (cloud sandbox)",
            "seeds": [0],
            "wallclock_s": wallclock,
            "e_hf": e_hf,
            "e_mp2": e_mp2,
            "e_ccsd": e_ccsd,
        },
        "resources": {
            "logical_qubits": n_qubits,
            "t_count": total_t,
            "jw_pauli_terms": jw_terms,
            "lambda_hartree": lam,
            "walk_t_count_per_query": t_per_query,
            "walk_cliffords_per_query": int(tc.cliffords) if getattr(tc, "cliffords", None) is not None else None,
            "estimated_walk_calls": n_calls,
            "epsilon_hartree": EPSILON_HA,
        },
        "physical": {
            "architecture": "Azure QDK local estimator defaults (surface_code, qubit_gate_ns_e3, error_budget=1e-3)",
            "qec_code": qec_name,
            "physical_qubits": physical_qubits,
            "runtime_s": runtime_ns / 1e9,
        },
        "assumptions": [
            {"name": "precision_epsilon", "value": EPSILON_HA,
             "source": "chemical-accuracy scale 1.6 mHa (standard reference target)",
             "sensitivity": [1e-4, 1e-2]},
            {"name": "walk_calls_formula", "value": "ceil(lambda/epsilon)",
             "source": "qubitization QPE query scaling O(lambda/epsilon), constants omitted (order-of-magnitude)",
             "sensitivity": [0.5, 2.0]},
            {"name": "state_prep_bits", "value": BITS_STATE_PREP,
             "source": "tools/quantum_pack.py default; vary for sensitivity",
             "sensitivity": [8, 16]},
            {"name": "rotation_aa_bits", "value": BITS_ROT_AA,
             "source": "tools/quantum_pack.py default; vary for sensitivity",
             "sensitivity": [4, 12]},
            {"name": "qubit_tapering", "value": "none (14 JW qubits)",
             "source": "conservative: no symmetry tapering applied",
             "sensitivity": [10, 14]},
        ],
        "limitations": [
            "Total T-count is an O(lambda/epsilon) estimate, not a compiled QPE circuit.",
            "STO-3G minimal basis: numbers demonstrate the pipeline, not a production chemistry claim.",
            "QFT bloq counts (qualtran-qft.json) are a separate probe, not part of this pack's totals.",
            "Physical layer uses QDK default hardware/error parameters; change EstimatorParams for other fleets.",
        ],
        "claims": [
            {"text": f"CCSD total energy {e_ccsd:.6f} Ha for H2O/STO-3G (PySCF, reproducible in sandbox).",
             "evidence_refs": ["classical_baseline"]},
            {"text": f"Qubitization walk operator needs {t_per_query} T gates per query (Qualtran sparse).",
             "evidence_refs": ["resources"]},
            {"text": f"Estimated {physical_qubits} physical qubits under Azure QDK defaults (surface_code).",
             "evidence_refs": ["physical"]},
        ],
    }
    validated = build_pack(pack)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(validated, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps({
        "e_hf": e_hf, "e_mp2": e_mp2, "e_ccsd": e_ccsd,
        "jw_terms": jw_terms, "lambda": lam, "t_per_query": t_per_query,
        "n_calls": n_calls, "total_t": total_t,
        "physical_qubits": physical_qubits, "runtime_s": runtime_ns / 1e9,
        "written": str(out),
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
