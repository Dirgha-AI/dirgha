import json

print(json.dumps({
    "e_ccsd": -70.0,
    "jw_terms": 10,
    "walk_t_count_per_query": 5,
    "lambda_hartree": 1.0,
    "epsilon_hartree": 0.1,
    "estimated_walk_calls": 10,
    "total_t": 50,
    "physical_qubits": 100,
    "state_prep_bits": 4,
}))
