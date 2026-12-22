# Support

## Start here

Run these two commands before anything else — they surface most problems without needing to file an issue:

```bash
dirgha doctor
dirgha setup --features
```

`dirgha doctor` prints a JSON report. `status` is `HEALTHY`, `READY` or `DEGRADED`, and a `diagnosis` line says which core check decided it. `checks` is an array of `{ id, status, detail, remediation }` entries — `status` is `PASS`, `FAIL` or `OPTIONAL`, and `remediation` names the exact command that fixes a failure (`null` when there is nothing to fix). `next_steps` repeats the advice as a short list. Paste the whole report when you file a bug. `dirgha setup --features` repairs optional native dependencies (SQLite for chat history and session search) if they failed to install.

## Windows

If you're on Windows and hit installation issues, see the [Windows installation guide](./windows-installation.md). It covers VS Build Tools, PATH setup, and the most common error messages.

## Filing a bug report

Go to: **[github.com/Dirgha-AI/dirgha/issues](https://github.com/Dirgha-AI/dirgha/issues)**

A good bug report includes:

| Field | How to get it |
|---|---|
| Dirgha version | `dirgha --version` |
| OS and version | e.g., Windows 11 22H2, macOS 14.4, Ubuntu 24.04 |
| Node.js version | `node --version` |
| `dirgha doctor` output | paste the full output |
| Steps to reproduce | the exact commands you ran |
| Expected vs actual | what you expected and what happened |

Redact any API keys or secrets from logs before pasting.

## Where to ask questions

| I want to... | Go here |
|---|---|
| Ask "how do I..." | [GitHub Discussions](https://github.com/Dirgha-AI/dirgha/discussions) |
| Report a bug | [Open an issue](https://github.com/Dirgha-AI/dirgha/issues/new?template=bug.md) |
| Request a feature | [Open an issue](https://github.com/Dirgha-AI/dirgha/issues/new?template=feature.md) |
| Report a security vulnerability | See [SECURITY.md](../SECURITY.md) — do not use public issues |
| Enterprise / commercial | `hello@dirgha.ai` |

## Community

Discord — coming soon.
