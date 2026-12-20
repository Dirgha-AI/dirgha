# Gateway audit ledger (`src/gateway/audit`)

Purpose: tamper-evident local audit ledger for gateway tool decisions. Split
out of `interceptor.ts` to keep modules bounded by responsibility.

Modules:
- `audit-ledger.ts` — public `logActivity`, `logActivityAsync`,
  `verifyGatewayAuditLedger`; sanitizes entries with `redactSecrets` before
  hashing/signing.
- `audit-chain.ts` — ledger validation, append/recovery, signed tip/high-water
  and append-intent journal, hash computation.
- `audit-keypair.ts` — workspace Ed25519 keypair creation/loading and external
  trust-anchor binding.
- `audit-lock.ts` — cross-process workspace audit lock (sync/async).
- `audit-storage.ts` — workspace paths, symlink/reparse checks, permissions,
  file identity, trust/key directories, trust anchor persistence.
- `audit-windows.ts` — Windows verified-handle helper (C# source compiled once)
  and Windows append/truncate/verify helpers.

Invariants:
- Fail closed on unreadable, truncated, non-canonical, unsigned, or
  tip-mismatched ledgers; never silently migrate old formats.
- Re-verify the complete chain and signed tip before every append.
- Never weaken or change hash/signature material to make a test pass.
- Audit entry text is redacted before it enters the chain; secret values must
  never be written to `gateway_audit.jsonl` or key/tip files.
- Public API remains re-exported from `../interceptor.ts` for existing callers.

Test command:
```bash
npx vitest run src/gateway/__tests__/audit-ledger.test.ts \
  src/gateway/__tests__/gateway-stabilization.test.ts --config vitest.config.ts
```
