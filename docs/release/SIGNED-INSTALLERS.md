# Signed installer pipeline

<!-- evidence: scripts/__tests__/sign-installer.test.mjs -->

`scripts/sign-installer.mjs` and `.github/workflows/signed-installer.yml` are
the certificate drop-in pipeline for the standalone `dirgha` executable
(built by `scripts/build-standalone.mjs`). The certificate steps are stubbed
today: the pipeline fails closed with a named reason when a credential is
missing, and the same code signs and notarises the day the certificates land.

## What each platform does

| Platform | Plan | Named reason when a certificate is missing |
| --- | --- | --- |
| macOS | `codesign --force --options runtime --timestamp --sign <identity>` → `codesign --verify` → `ditto -c -k --keepParent` archive → `xcrun notarytool submit … --wait` → `spctl --assess`; a `.pkg`/`.dmg`/`.xip`/`.app` artefact is stapled instead of zipped (a bare executable cannot be stapled; Gatekeeper checks notarisation online) | `macos_signing_certificate_missing`, `macos_notarization_credentials_missing` |
| Windows | `signtool sign /fd SHA256 /tr <timestamp> /td SHA256 /f <pfx> /p <password>` → `signtool verify /pa /v` | `windows_signing_certificate_missing` |
| Linux | `gpg --batch --yes --local-user <key-id> --detach-sign --armor --output <artifact>.asc` → `gpg --verify` | `linux_gpg_key_missing` |

The command plan is a list of `{tool, args}` steps; secrets are only ever
represented by placeholders such as `<APPLE_PASSWORD>` and never written to a
plan or receipt.

## Modes

- **`signed`** (default; `cli-v*` tags) — every certificate credential for the
  platform is required. Missing material exits `1` with the named reason, runs
  no command, writes no receipt and never labels an artefact signed. The
  executed steps substitute the real credential values from the environment;
  the plan and receipt keep placeholders only. When every command succeeds a
  `dirgha.signing-receipt/v1` receipt is written with the post-signing artefact
  SHA-256, the redacted plan and an Ed25519 signature. A missing artefact fails
  closed with `artifact_missing`.
- **`dry-run`** — when the certificate material is present, emits the command
  plan and a signed receipt without executing any signing command. The receipt
  records `artifact_signed: false` and `receipt_signed: true`, so it cannot be
  mistaken for a signed artefact. When the material is absent it writes the
  plan with `certificates_present: false` and the named reason, and exits `1`.
- **`unsigned`** — writes a manifest with `signed: false`,
  `artifact_signed: false` and `labelled: "unsigned"`. An unsigned artefact can
  never be labelled signed.

The receipt signature uses `--receipt-key` (or the `SIGNING_RECEIPT_KEY` PEM
path env) when supplied, and an ephemeral Ed25519 key embedded as
`public_key` otherwise (`receipt_key: "ephemeral"`); an ephemeral signature
proves the receipt was not altered after signing, not who produced it.

## Certificate drop-in (GitHub Actions secrets)

| Platform | Secrets |
| --- | --- |
| macOS | `APPLE_SIGNING_IDENTITY`, `APPLE_CERTIFICATE` (base64 `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` |
| Windows (OV/EV) | `WINDOWS_CERTIFICATE` (base64 `.pfx`), `WINDOWS_CERTIFICATE_PASSWORD` |
| Linux | `LINUX_GPG_PRIVATE_KEY` (base64 of the private key) or `LINUX_GPG_PRIVATE_KEY_ARMORED` (ASCII-armored text), `LINUX_GPG_KEY_ID` |
| All (optional) | `SIGNING_RECEIPT_KEY` (base64 Ed25519 PEM for the receipt signature) |

The workflow decodes each certificate secret into a runner-temp file, imports
the macOS certificate into a temporary keychain (picking the signing identity
when `APPLE_SIGNING_IDENTITY` is not set), and imports the Linux GPG key into
the runner keyring, so signed mode can execute when the secrets are present.
Add the secrets and run **Signed installers** (`workflow_dispatch`, mode
`dry-run` first to inspect the plan, then `signed`, or push a `cli-v*` tag).

## Running locally

```bash
node --test scripts/__tests__/sign-installer.test.mjs
node scripts/sign-installer.mjs --platform linux --artifact path/to/dirgha \
  --mode dry-run --plan-out plan.json --receipt-out receipt.json --json
```

Exit codes: `0` ok, `1` certificate missing or a signing command failed,
`2` usage error.

## Verification boundary

The stub, fail-closed, plan, receipt-signature and unsigned-fallback paths are
covered by `scripts/__tests__/sign-installer.test.mjs`. No real macOS
notarisation, Windows Authenticode or Linux GPG signature over the standalone
executable has been produced in this repository yet — the first credentialed
run produces the evidence and the plan/receipt artifacts.
