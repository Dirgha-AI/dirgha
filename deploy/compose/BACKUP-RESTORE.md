# Control-plane backup and restore

This lane covers the single-VM control plane (`deploy/compose/`): one SQLite
database file, `dirgha.db`, inside the `dirgha-data` volume mounted at `/data`.
The scripts do a **consistent** backup with SQLite's `VACUUM INTO` (never a raw
file copy of a live WAL/database pair), bundle a checksummed manifest and
redacted config metadata, and restore with full verification before touching
the target.

Scripts:

- `scripts/backup-control-plane.mjs` — creates a bundle directory.
- `scripts/restore-control-plane.mjs` — verifies a bundle and restores it.

## What a bundle contains

```text
<bundle-dir>/
  dirgha.db              # VACUUM INTO snapshot (normal SQLite file, no -wal/-shm)
  manifest.json          # schema dirgha.control-plane-backup.v1, row counts, policy metadata, checksums
  config.metadata.json   # redacted settings + credential presence booleans (no secret values)
  SHA256SUMS             # SHA-256 of dirgha.db + config.metadata.json + manifest.json
```

Permissions on the bundle are `0700` (directory) and `0600` (files). The
master key is recorded only as presence (`masterKey.present`, `bundled` is
always `false`) — its value is never read into the bundle or printed.

## Key custody

- `DIRGHA_MASTER_KEY` (64 hex chars, `openssl rand -hex 32`) encrypts workspace
  signing keys (`workspace_keys.private_key_ciphertext`) at rest. A bundle is
  restorable but **not usable** without it: after restore the service must be
  started with the same master key from the deployment secret store (Compose
  file in `deploy/compose/.env`, or the cloud/Helm secret store), never from
  the bundle.
- Store the master key in two places, neither of which is the backup host:
  1. the live secret store used by the deployment, and
  2. an offline copy (password manager, sealed envelope, separate vault) kept
  by an operator who can read it during disaster recovery.
- The master key is **not rotatable in place**. Changing it makes existing
  workspace signing keys unreadable. Treat rotation as a migration:
  re-encrypt (or re-issue) signing keys while the old key is still present,
  verify signing still works, then remove the old key. A rotation without the
  old key is recoverable only by restoring the bundle *and* the old key.
- If `key-required` is `true` in `manifest.json` (encrypted workspace keys,
  OAuth tokens, or MCP env values are present), the restore is incomplete
  until the master key has been re-provisioned and signing/decryption was
  smoke-tested.

## Schedule

| Trigger | When | Purpose |
| --- | --- | --- |
| Daily | e.g. `02:00` host time | RPO bound for ordinary use |
| Before upgrade | every deploy/migration | rollback point (downgrades are restore-based) |
| Before key rotation | before re-encryption | recover the old encrypted state |
| After a restore drill | when the drill succeeds | confirm a fresh known-good bundle exists |

Suggested retention off-host: 7 daily, 4 weekly, 6 monthly bundles. Keep the
most recent bundle locally; everything older lives off-host only. Prune by
date, never by deleting the newest.

## Off-host copy

A backup on the same disk as the database **is not a backup** — host loss or
volume corruption destroys both.

1. Copy the bundle directory to different storage (object storage, a second
   host, or encrypted media) over an authenticated channel:
   `rsync -a --checksum --no-perms bundle/ remote:backup/control-plane/<UTC-date>/`,
   or a cloud `rclone`/`aws s3 cp --recursive` equivalent.
2. Verify after the copy: checksum the remote copy with the bundled
   `SHA256SUMS` (the restore verification below does this on read), and record
   the copy location next to the bundle date.
3. Encrypt the off-host copy at rest (provider-side encryption or an
   age/GPG-encrypted tarball) — the snapshot contains ciphertexts, hashes and
   signed evidence, but treat it as sensitive control-plane data.

Restore always reads through `verifyBackupBundle()` (via the restore script),
which checks sizes, SHA-256s, manifest shape, config metadata, SQLite
`integrity_check`, schema version and row counts. A bundle that fails any
check is rejected without touching the target.

## Commands

All commands run from the repository root with Node ≥ 22 (the scripts use
`node:sqlite`).

### Backup (host directory)

```bash
node scripts/backup-control-plane.mjs \
  --data-dir <host-data-dir-containing-dirgha.db> \
  --out <new-bundle-dir>
```

`--out` must not already exist; the database is found as `dirgha.db` or
`control-plane.sqlite` inside `--data-dir`, or via `DIRGHA_DB_PATH` pointing
inside `--data-dir`. Output reports rows, policy count, `key-required` and
`master-key-bundled: false`. It never prints the master key.

### Backup (Compose volume)

The container runs as uid `65532` with the volume at `/data`. Either extract
to a host directory first, then run the backup above:

```bash
docker compose stop control-plane
docker run --rm -v dirgha_dirgha-data:/data -v "$PWD":/host alpine \
  sh -c 'mkdir -p /host/data && cp /data/dirgha.db /host/data/ 2>/dev/null || true; \
         tar czf /host/volume-$(date -u +%F).tar.gz -C /data .'
docker compose start control-plane
node scripts/backup-control-plane.mjs --data-dir ./data --out ./bundle-$(date -u +%F)
```

Or run the script in a throwaway container that mounts both the volume and
the scripts:

```bash
docker run --rm \
  -v dirgha_dirgha-data:/data:ro \
  -v "$PWD/scripts":/scripts:ro \
  -v "$PWD/bundles":/bundles \
  node:24-alpine node /scripts/backup-control-plane.mjs \
  --data-dir /data --out /bundles/bundle-$(date -u +%F)
```

Then copy `/bundles` off-host as above. Do not archive `-wal`/`-shm` separately
— `VACUUM INTO` already has the consistent snapshot.

### Restore

```bash
node scripts/restore-control-plane.mjs \
  --bundle <bundle-dir> \
  --target-dir <host-data-dir-without-live-db-or-empty-dir> \
  [--force]
```

- Without `--force`, a non-empty target is refused and nothing changes.
- With `--force`, only the managed files are replaced (`dirgha.db` and its
  `-wal`/`-shm` sidecars, plus `config.metadata.json`); unrelated files in the
  target are preserved. The previous database is **not** kept — take a fresh
  backup first if you need it.
- Restore verifies the whole bundle before writing anything, then
  health-checks the database actually in place (`integrity_check`, schema
  version, row counts against the manifest).

For Compose, restore into an empty host directory, then repopulate the volume
and start (as in `README.md`, including the `chown 65532:65532`):

```bash
docker compose down            # keeps the volume; never `down -v`
node scripts/restore-control-plane.mjs --bundle <bundle-dir> --target-dir ./restored
docker run --rm -v dirgha_dirgha-data:/data -v "$PWD/restored":/restored alpine \
  sh -c 'rm -f /data/dirgha.db* && cp /restored/dirgha.db /data/ && chown -R 65532:65532 /data'
docker compose up -d
curl http://localhost:4100/api/v1/health
```

Re-provision `DIRGHA_MASTER_KEY` from the secret store **before** starting the
service when `key-required` is `true`, and smoke-test signing/decryption.

### Verify only (no writes)

Verification is the same code path the restore runs first; there is no
separate verify-only CLI yet. For a pre-restore check without touching a
target, restore into a scratch empty directory and delete it afterwards:

```bash
node scripts/restore-control-plane.mjs --bundle <bundle-dir> --target-dir /tmp/restore-check-$$
ls /tmp/restore-check-$$   # expect dirgha.db + config.metadata.json only
rm -rf /tmp/restore-check-$$
```

## Restore drill

Run at least once a quarter, and after every schema or key-custody change:

1. Pick the newest off-host bundle and copy it back to the host.
2. Restore it into a scratch directory (or a scratch Compose project) with
   `--bundle`/`--target-dir` as above; confirm output reports `health: ok` and
   the manifest row counts.
3. Open the restored `dirgha.db` read-only and check:
   - `PRAGMA integrity_check;` returns `ok`;
   - `users`, `workspaces`, `policies`, `workspace_keys`, `evidence_bundles`
     row counts match `manifest.json`;
   - the newest `evidence_bundles.bundle_json` verifies with the workspace
     public key (the same `verifyEvidenceBundle` the API uses) — if the
     verifier is unavailable in the drill environment, at minimum compare the
     stored `bundle_digest` and raw `bundle_json` bytes against the pre-backup
     values and state that full cryptographic verification was not run.
4. Start the service against the restored data (scratch port is fine) and
   check `/api/v1/health`, a login/session round-trip, and a signing
   operation with the re-provisioned master key.
   `scripts/backup-restore-drill.mjs` automates the restore, service start,
   `/api/v1/health` check and a restored workspace/evidence read through the
   API on a scratch database; the login round-trip and the signing/decryption
   smoke test with the real master key stay manual.
5. Record the drill date, bundle used, and result next to the backup log.
   A drill that has never been run is not a restore plan.

## RPO/RTO limits

- **RPO** equals the backup interval: with a daily 02:00 backup, up to 24 h of
  control-plane writes (users, workspaces, policies, approvals, evidence) are
  lost on host loss. Pre-upgrade backups bound upgrade damage to zero, not
  time.
- **RTO** is restore time + service start: dominated by copying the bundle
  off-host back and re-provisioning the master key. For databases under a few
  GB this is minutes on the same VM; cross-region object-storage retrieval,
  key-custody retrieval, and TLS/DNS re-pointing are additive. Measure it in
  the drill and write the measured number here — do not quote an unmeasured
  RTO. The in-repo drill measured 9.6-16.4 s from restore start to
  `/api/v1/health` on a tiny seeded database across runs (2026-12-22,
  `docs/operations/BACKUP-RESTORE-DRILL.md`); that is a lower bound on a local
  scratch disk, not a production RTO.
- SQLite is single-writer: there is no multi-region failover in this topology
  (see `README.md` "Limits"). RTO in this lane means "host down until the
  volume is restored somewhere else", not an automatic switch.

## What is not backed up

- **The master key and every secret.** `DIRGHA_MASTER_KEY`, OAuth client
  secrets, provider API keys, webhook secrets, Stripe/Razorpay secrets and
  `.env` are never in the bundle. They live in the deployment secret store;
  losing them alongside the host makes the bundle restorable but unusable
  (encrypted workspace keys stay unreadable).
- **Runtime and platform state.** Docker images, the Compose project files,
  TLS certificates/reverse-proxy config, OS users, and the host itself.
- **External systems.** Billing provider state (Stripe/Razorpay), email
  delivery, OAuth providers, object storage holding evidence or artifacts
  outside SQLite, and `STATIC_DIR` console assets are not in the SQLite
  snapshot. Restore them from their own backups and re-point
  `OAUTH_REDIRECT_BASE`/`BILLING_PUBLIC_URL`/`CORS_ORIGIN` as needed.
- **WAL contents.** Only the `VACUUM INTO` snapshot is in the bundle; `-wal`
  and `-shm` are recreated by the service. Anything written after the backup
  started is in the *next* bundle, not this one.
- **Browser-only keys and unrelated files.** BYOK model keys live in the
  browser and are never in the database (see the schema comment). Unrelated
  files in a `--force` restore target are preserved, not backed up.
- **Bundle access control.** The bundle itself is plaintext SQLite + metadata.
  Protect it (encryption, restricted storage, short retention) as though it
  were the database, and delete off-host copies that have aged out.
