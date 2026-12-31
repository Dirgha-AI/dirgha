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
| macOS | `codesign --force --options runtime --timestamp --sign <identity>` → `codesign --verify` → `xcrun notarytool submit … --wait` → `xcrun stapler staple` → `spctl --assess` | `macos_signing_certificate_missing`, `macos_notarization_credentials_missing` |
| Windows | `signtool sign /fd SHA256 /tr <timestamp> /td SHA256 /f <pfx> /p <password>` → `signtool verify /pa /v` | `windows_signing_certificate_missing` |
| Linux | `gpg --batch --yes --local-user <key-id> --detach-sign --armor --output <artifact>.asc` → `gpg --verify` | `linux_gpg_key_missing` |

The command plan is a list of `{tool, args}` steps; secrets are only ever
represented by placeholders such as `<APPLE_PASSWORD>` and never written to a
plan or receipt.

## Modes

- **`signed`** (default; `cli-v*` tags) — every certificate credential for the
  platform is required. Missing material exits `1` with the named reason, runs
  no command, writes no receipt and never labels an artefact signed. When the
  commands succeed a `dirgha.signing-receipt/v1` receipt is written with the
  artefact SHA-256, the executed plan and an Ed25519 signature.
- **`dry-run`** — when the certificate material is present, emits the command
  plan and a signed receipt without executing any signing command. When the
  material is absent it writes the plan with `certificates_present: false` and
  the named reason, and exits `1`.
- **`unsigned`** — writes a manifest with `signed: false` and
  `labelled: "unsigned"`. An unsigned artefact can never be labelled signed.

## Certificate drop-in (GitHub Actions secrets)

| Platform | Secrets |
| --- | --- |
| macOS | `APPLE_SIGNING_IDENTITY`, `APPLE_CERTIFICATE` (base64 `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` |
| Windows (OV/EV) | `WINDOWS_CERTIFICATE` (base64 `.pfx`), `WINDOWS_CERTIFICATE_PASSWORD` |
| Linux | `LINUX_GPG_PRIVATE_KEY` (ASCII-armored private key), `LINUX_GPG_KEY_ID` |

Add the secrets and run **Signed installers** (`workflow_dispatch`, mode
`dry-run` first to inspect the plan, then `signed`, or push a `cli-v*` tag).
No workflow change is needed when the certificates land.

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
