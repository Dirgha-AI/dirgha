# Key custody, rotation and revocation runbook

This runbook covers the control plane's signing keys and sealed secrets: the
per-workspace Ed25519 keys that sign policy manifests, approval decisions, trace
bundles and audit exports, the AES-256-GCM master key that seals them (and every
other secret at rest) under it, and the optional KMS/HSM envelope that protects
the master key.

Everything here is implemented in `packages/control-plane/src/policies/keys.ts`,
`src/kms/` and `src/retention/purge.ts`; the tests that prove the drills are
`test/kms-rotation.test.ts` and `test/retention-purge.test.ts`.

## 1. Custody model

| Layer | What it is | Where it lives |
| --- | --- | --- |
| Root KEK (optional) | Symmetric KMS CMK (`DIRGHA_KMS_KEY_ID`) | KMS/HSM; never leaves it |
| Master key | 32-byte AES-256-GCM key | `DIRGHA_MASTER_KEY`, or KMS-wrapped in `DIRGHA_MASTER_KEY_CIPHERTEXT` and unwrapped at startup |
| Workspace signing key | Ed25519 private key, sealed with AES-256-GCM under the master key | `workspace_keys` (active pointer) and `workspace_key_versions` (history) |
| Other sealed secrets | AES-256-GCM under the same master key | `siem_configs.secret_ciphertext`, `user_mfa.secret_encrypted`, `oauth_tokens.token_ciphertext`, `automation_event_triggers.signing_secret_ciphertext`, `mcp_servers.env_sealed` |
| Public keys | SPKI PEM + SHA-256 fingerprint | `workspace_key_versions`; embedded in every signed artifact |

- No private key is ever written in plaintext. Without a master key, signing
  refuses with `503 master_key_unconfigured`.
- With `DIRGHA_KMS_PROVIDER=aws-kms`, a KMS outage or an unknown ciphertext
  refuses startup (`EXIT_CONFIG`); there is no plaintext fallback. Setting the
  provider with a plaintext `DIRGHA_MASTER_KEY` and no wrapped ciphertext is
  also refused unless `DIRGHA_KMS_ALLOW_PLAINTEXT=1` is set, and the startup
  banner reports plaintext env custody in that case, never KMS envelope.
- The master key is never logged and never returned by an API.

## 2. Enabling KMS/HSM envelope custody

1. Create a symmetric CMK in your KMS (e.g. `alias/dirgha-master`).
2. Wrap the master key once, from a host that can reach the KMS:

   ```ts
   import { wrapMasterKey } from "./packages/control-plane/src/kms/master-key.ts";
   const wrapped = await wrapMasterKey(kmsConfig, masterKey);
   ```

   Store `wrapped` in your secret manager as `DIRGHA_MASTER_KEY_CIPHERTEXT`
   and remove the plaintext `DIRGHA_MASTER_KEY` from the environment.
3. Set `DIRGHA_KMS_PROVIDER=aws-kms`, `DIRGHA_KMS_ENDPOINT`,
   `DIRGHA_KMS_KEY_ID`, `DIRGHA_KMS_REGION`, and either
   `DIRGHA_KMS_ACCESS_KEY_ID` + `DIRGHA_KMS_SECRET_ACCESS_KEY` (+ optional
   `DIRGHA_KMS_SESSION_TOKEN`) or no credentials for a local proxy.
4. Start the control plane. Startup calls KMS `Decrypt` with encryption context
   `{"dirgha:purpose":"master-key"}` and holds the master key in memory only.

## 3. Workspace signing-key rotation (routine, online)

1. `POST /api/v1/workspaces/:id/keys/rotate` (admin + CSRF, or an admin API
   token). The active version becomes `retired` and a new version becomes
   `active`; `workspace_keys` points at the new key.
2. Verify: `GET /api/v1/workspaces/:id/keys` lists both versions. New policy
   signatures, approval decisions and audit exports carry the new
   `signer_key_fingerprint`.
3. Old receipts keep verifying: the control plane resolves a fingerprint to its
   version and accepts `active` and `retired` keys; offline verification of an
   audit export uses the public key embedded in the bundle.
4. The rotation appends `keys.rotated` to the workspace event stream (and to
   the SIEM sink when configured).

## 4. Revoking a retired key

1. Rotate first if the key you want to revoke is still active
   (`409 active_key_not_revocable` otherwise).
2. `POST /api/v1/workspaces/:id/keys/:keyId/revoke` with the version id or its
   fingerprint. The version becomes `revoked` and `keys.revoked` is recorded.
3. From then on `verifyWithWorkspaceKeys` refuses that fingerprint with
   `signer_key_revoked`. Offline bundles that embed the old public key still
   verify cryptographically — revocation is enforced by the control plane and
   by any verifier that consults the key history; treat a compromised key as
   requiring re-issuance of the affected artifacts.

## 5. Master-key rotation drill (offline, implemented)

Run this during a maintenance window; the rewrap is a single transaction over
the database and covers every secret sealed under the master key.

1. Take a backup of the SQLite file.
2. Run the rotation from a host that can reach the KMS:

   ```ts
   import { rotateMasterKey } from "./packages/control-plane/src/kms/master-key.ts";
   const result = await rotateMasterKey({ repo, oldMasterKey, kms: kmsConfig });
   // result.masterKey        -> put in your secret manager (never log it)
   // result.wrappedMasterKey -> DIRGHA_MASTER_KEY_CIPHERTEXT
   // result.rewrapped        -> total sealed rows re-encrypted
   // result.rewrappedByTable -> per-table counts (workspace_keys,
   //                            workspace_key_versions, siem_configs, user_mfa,
   //                            oauth_tokens, automation_event_triggers, mcp_servers)
   ```

   `rotateMasterKey` decrypts every secret sealed under the old master key and
   re-encrypts it with the new one in one transaction: workspace signing keys
   (active pointer and version history), the SIEM sink HMAC secret, TOTP
   secrets, OAuth tokens, automation webhook signing secrets and sealed MCP
   environment values. A ciphertext that does not decrypt under the old key
   aborts the whole rewrap, so the database is never left half-rotated. When
   KMS is configured it also wraps the new master key under the CMK.
3. Update `DIRGHA_MASTER_KEY_CIPHERTEXT` (or `DIRGHA_MASTER_KEY`) and restart
   the control plane.
4. Verify: sign a policy or export an audit bundle (must be `signed`); confirm
   an existing signed artifact still verifies; confirm the old master key no
   longer decrypts (`workspace_key_unreadable`); confirm a SIEM sink with a
   secret still flushes, TOTP login still works, an OAuth-connected account
   still resolves its token, an automation webhook trigger still verifies and
   an MCP server with env values still starts.
5. Destroy the old master key and old wrapped ciphertext in the secret manager.

The automated drill in `test/kms-rotation.test.ts` performs these steps against
a fake KMS over loopback HTTP and asserts each one, including that every sealed
secret table decrypts under the new master key and fails under the old one.

## 6. Incident: suspected signing-key compromise

1. Rotate the workspace key immediately (`POST …/keys/rotate`).
2. Revoke the suspected version (`POST …/keys/:keyId/revoke`).
3. Export the audit bundle and the workspace event stream / SIEM records for
   the affected window; preserve the digests.
4. If the master key or KMS CMK is suspected, run the master-key rotation drill
   and rotate the CMK (the KMS client implements `ReEncrypt`) before
   bringing the service back.
5. Record the incident, the affected fingerprints and the rotation timestamps.
