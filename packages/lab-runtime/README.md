# Dirgha Lab runtime

Vendor-neutral runtime contracts and a deterministic mock implementation for control-plane, policy and recovery tests.

`MockLabRuntime`:

- validates workcell capabilities before execution;
- requires `approval_ref` for physical actions;
- rejects physical low-risk actions and metadata mismatches;
- supports injected action failures and unavailable instruments;
- accepts injected deterministic clock (`now_s`/`advance_s`) and RNG (`next`)
  inputs for simulated timing and artifact digests;
- records a canonical SHA-256 hash-chained audit trail with `simulated: true`;
- exposes `reset`, `health`, `execute`, `stop`, `verifyAudit` and `auditSnapshot`.

The mock never contacts hardware and never fabricates scientific observations. A successful mock action returns only a deterministic artifact digest.
