# Pilot evidence pack — sample

`sample/` holds a generated pilot evidence pack: the output of
`dirgha demo --offline` at a fixed timestamp, trimmed to the portable
evidence files. Regenerate it (after `npm run build`) with:

```bash
node -e "import('./dist/cli/demo-pack.js').then(async (m) => { const r = await m.runOfflineDemo({ outDir: 'demo/pilot-pack/sample', now: new Date('2026-12-10T12:00:00.000Z') }); console.log(r.status); })"
```

Deterministic: the pack signing key is derived from a public demo label
(it signs demo receipts only and is not a secret), and every timestamp
comes from the fixed instant above, so two generations are byte-identical.
`demo-workspace/` (the underlying governed-proof workspace, which contains
ephemeral demo keys) is deliberately not committed; it is regenerated
locally on every run beside the evidence files.

Verify the sample offline:

```bash
node bin/dirgha.mjs evidence verify --in demo/pilot-pack/sample/evidence/evidence-bundle.json --key demo/pilot-pack/sample/evidence/receipts.pub.pem
# exits 1 naming `tampered field: decision` for evidence-bundle.tampered.json
```
