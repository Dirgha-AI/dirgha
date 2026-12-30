# Runbook: rotate a key

<!-- evidence: src/receipts/__tests__/receipt.test.ts src/receipts/__tests__/trust-store.test.ts -->

There are three classes of keys in Dirgha. Rotate the one that leaked or that
your policy retires; do not rotate unrelated keys in the same change.

| Class | What it signs / unlocks | Where it lives |
| --- | --- | --- |
| Provider (BYOK) API key | Calls to a model provider | `~/.dirgha/keys.json` (mode 0600), the multi-key pool, or the provider env var |
| Workspace audit key | Local receipts and audit records (`dirgha-cli:<pubkey16>`) | Private: `~/.dirgha/audit-keys/<workspace-id>.key`; public: `<workspace>/data/keys/lokahi_ed25519.pub`; trust anchor: `~/.dirgha/audit-trust/<workspace-id>.pub` |
| Control-plane keys | Workspace policy manifests, approvals, audit exports; sealed secrets | Database (`workspace_keys`, `workspace_key_versions`), master key in `DIRGHA_MASTER_KEY` or KMS |

The control-plane class has its own authoritative runbook:
[security/KEY-CUSTODY.md](../security/KEY-CUSTODY.md) (custody model, rotation
endpoint, revocation, master-key rotation drill). What follows covers the local
keys.

## 1. Rotate a provider API key

```bash
# See what is configured (values are masked)
dirgha keys list

# Replace the key in the legacy single slot
dirgha keys set OPENROUTER_API_KEY "<new key>"
dirgha keys get OPENROUTER_API_KEY            # masked; --raw prints the secret

# Or, for a multi-key pool: add the new entry, then remove the old one by id
dirgha keys pool add OPENROUTER_API_KEY "<new key>" --label=primary --priority=1
dirgha keys pool list OPENROUTER_API_KEY      # check the new id is live
dirgha keys pool remove OPENROUTER_API_KEY <old-id>

# To drop a key entirely
dirgha keys clear OPENROUTER_API_KEY
```

Then confirm the provider is healthy: `dirgha doctor`.

- The store lives at `~/.dirgha/keys.json` with mode 0600; never paste a key
  into a message, a commit or an issue.
- If the key came from an environment variable instead, replace it there and
  restart the process that used it.

## 2. Rotate the local workspace audit key

The workspace audit key is the Ed25519 key that CLI commands use when they
sign receipts without an explicit `--key`. There is no built-in rotate command
yet; rotation is a file operation on one workspace:

1. **Stop signing work in this workspace.** Close anything that is producing
   receipts or audit records for the same workspace path.
2. **Back up the current key and public key** before removing anything:

   ```bash
   cp ~/.dirgha/audit-keys/<workspace-id>.key  /secure/backup/<workspace-id>.key.old
   cp data/keys/lokahi_ed25519.pub             /secure/backup/lokahi_ed25519.pub.old
   ```

   Keep the old public key: receipts signed before the rotation still verify
   with it (`dirgha receipt verify --in <file> --key <old.pub>`).
3. **Remove the workspace's key material** — the private key, the public key
   in the workspace, and the trust anchor for this workspace under
   `~/.dirgha/audit-trust/`. Leave other workspaces' files untouched.
4. **Mint the new key on the next signed command.** For example, sign a
   receipt with the workspace audit key (the default signer — no `--key`
   given). The CLI creates the new pair and prints its `key_id`, which is
   `dirgha-cli:<first 16 hex of the public key>`.
5. **Record the new key id and public key** in the team's key register, and
   keep the old public key with the old receipts. A receipt whose `key_id`
   names the old key is verified with the old public key, not the new one.

Sanity check after rotation:

```bash
# Sign a receipt with the workspace audit key, e.g. record a local approval
dirgha release approve --repo . --action tag --target v0.0.0-rotate-check \
  --release-version 0.0.0 --approver rotate-check --out approval.json
# Confirm it names the new key_id, then verify offline with that key's public key
dirgha receipt verify --in approval.json --key <public key for that key_id>
```

## 3. Rotate a control-plane workspace signing key or the master key

Follow [security/KEY-CUSTODY.md](../security/KEY-CUSTODY.md):

- **Workspace signing key (routine, online):**
  `POST /api/v1/workspaces/:id/keys/rotate` with an admin session + CSRF or an
  admin API token. The old version becomes `retired` and still verifies new
  and old receipts; new signatures carry the new
  `signer_key_fingerprint`. Confirm with `GET /api/v1/workspaces/:id/keys`.
- **Revoke a retired key:** `POST /api/v1/workspaces/:id/keys/:keyId/revoke`
  (rotate first — an active key is refused with
  `409 active_key_not_revocable`).
- **Master key:** run the master-key rotation drill from that runbook during a
  maintenance window; it rewraps every secret sealed under the master key in
  one transaction.

## What goes in the record

For every rotation, write down: the key class, the workspace or provider, the
old key id or fingerprint, the new key id or fingerprint, who did it, the time,
and which artefacts still verify with the old public key.
