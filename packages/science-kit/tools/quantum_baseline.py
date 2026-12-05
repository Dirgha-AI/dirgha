"""Real quantum-chemistry classical baseline: H2O/STO-3G via PySCF.

Computes HF, MP2 and CCSD(T)-class energies + wallclock, orbital/electron
counts for the JW qubit estimate, and (when openfermion-pyscf is present)
the Jordan-Wigner Pauli term count. Output: JSON on stdout + --out file.
Requires: pyscf (pip install pyscf). Optional: openfermion-pyscf.
"""
from __future__ import annotations

import argparse
import json
import time


def main() -> int:
    ap = argparse.ArgumentParser(description="H2O/STO-3G classical baseline (PySCF)")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    from pyscf import cc, gto, mp, scf

    mol = gto.Mole()
    mol.atom = [("O", (0.0, 0.0, 0.0)),
                ("H", (0.0, 0.756, -0.586)),
                ("H", (0.0, -0.756, -0.586))]
    mol.basis = "sto-3g"
    mol.charge = 0
    mol.spin = 0
    mol.build()

    result = {"molecule": "H2O", "basis": "sto-3g",
              "n_electrons": mol.nelectron, "n_orbitals": mol.nao_nr(),
              "n_qubits_jw": 2 * mol.nao_nr()}

    t0 = time.perf_counter()
    mf = scf.RHF(mol).run(verbose=0)
    result["e_hf"] = float(mf.e_tot)
    result["wallclock_hf_s"] = round(time.perf_counter() - t0, 3)

    def _energy(result) -> float:
        if hasattr(result, "e_tot"):
            return float(result.e_tot)
        if isinstance(result, (tuple, list)):
            return float(result[0])
        return float(result)

    t0 = time.perf_counter()
    mp2 = mp.MP2(mf)
    mp2.verbose = 0
    result["e_mp2_corr"] = _energy(mp2.kernel())
    result["e_mp2"] = mf.e_tot + result["e_mp2_corr"]
    result["wallclock_mp2_s"] = round(time.perf_counter() - t0, 3)

    t0 = time.perf_counter()
    ccsd = cc.CCSD(mf)
    ccsd.verbose = 0
    result["e_ccsd_corr"] = _energy(ccsd.kernel())
    result["e_ccsd"] = mf.e_tot + result["e_ccsd_corr"]
    result["wallclock_ccsd_s"] = round(time.perf_counter() - t0, 3)

    try:
        from openfermionpyscf import run_pyscf
        from openfermion.transforms import jordan_wigner

        from openfermion import MolecularData as OFMolecularData

        of_mol = OFMolecularData(mol.atom, basis="sto-3g", multiplicity=1, charge=0)
        mol_data = run_pyscf(of_mol)
        jw = jordan_wigner(mol_data.get_molecular_hamiltonian())
        result["jw_pauli_terms"] = len(jw.terms)
        result["jw_qubits"] = getattr(mol_data, "n_qubits", result["n_qubits_jw"])
    except Exception as exc:  # optional dep; honest null instead of a fake number
        import traceback

        traceback.print_exc()
        result["jw_pauli_terms"] = None
        result["jw_note"] = f"openfermion-pyscf unavailable: {type(exc).__name__}"

    text = json.dumps(result, indent=2, sort_keys=True)
    print(text)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
