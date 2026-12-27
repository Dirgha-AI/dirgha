# Support

Thanks for using Dirgha. Here is where to ask, what to include, and what to
expect.

## Where to ask

| I want to... | Go here |
|---|---|
| Report a bug | [Open an issue](https://github.com/Dirgha-AI/dirgha/issues/new?template=bug.md) |
| Request a feature | [Open an issue](https://github.com/Dirgha-AI/dirgha/issues/new?template=feature.md) |
| Ask a question or start a discussion | GitHub Discussions when the maintainers enable it on the repository; as of 2026-12-18 Discussions is not enabled, so use an issue for now |
| Report a security vulnerability | Email [`hello@dirgha.ai`](mailto:hello@dirgha.ai) with `SECURITY` in the subject line - never open a public issue. See [`SECURITY.md`](SECURITY.md). |
| Commercial or pilot enquiry | [`hello@dirgha.ai`](mailto:hello@dirgha.ai) or [dirgha.ai/pilot](https://dirgha.ai/pilot) |

## Before you file an issue

Run these commands and include the results:

```bash
dirgha --version
node --version
dirgha doctor --json
```

## What to include

- Dirgha version (`dirgha --version`) and whether it was installed from npm or
  built from source.
- Operating system and version (for example Windows 11, macOS 14, Ubuntu 24.04).
- `dirgha doctor --json` output (redact any API keys or secrets).
- A minimal reproduction: the exact command, what you expected, and what
  happened instead.
- For installation problems on Windows, see
  [`docs/windows-installation.md`](docs/windows-installation.md).

## Response targets

These are best-effort targets, not guarantees:

- **Issues and pull requests:** a first response within **2 working days**.
- **Security reports:** acknowledgement within 48 hours and a remediation
  status update within 14 days, as described in [`SECURITY.md`](SECURITY.md).

## Supported versions

- **Supported releases:** the latest npm release of `@dirgha/code`.
- **Supported runtime:** Node.js 22 or newer.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md), [`GOVERNANCE.md`](GOVERNANCE.md), the
[Code of Conduct](CODE_OF_CONDUCT.md), the
[good-first-issue seed list](docs/community/GOOD-FIRST-ISSUES.md) and the
[contributor loop](docs/community/CONTRIBUTOR-LOOP.md). For privacy details on
the CLI, see [`docs/privacy/CLI-TELEMETRY.md`](docs/privacy/CLI-TELEMETRY.md).
