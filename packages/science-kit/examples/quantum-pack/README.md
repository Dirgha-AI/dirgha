# quantum-pack example

`evidence-input.json` is an **illustrative fixture** showing the VeriQ evidence-pack
schema (quantum resource evidence: classical baseline + logical counts + physical layer +
sourced assumptions + limitations). Validate it with:

    python -m dirgha_science.cli pack examples/quantum-pack/evidence-input.json --task-dir examples/circpack-mini

Real packs replace fixture values with Qualtran/Azure-QRE outputs and cited sources (P1).
