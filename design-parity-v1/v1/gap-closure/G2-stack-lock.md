# G2 — Stack manifest, lock, content verification, strict doctor, service lifecycle

Date: 2026-12-10  Machine: Windows host (worktree gap-L1-stack)  Tip: bb44c5e + this lane commit (see git log)  Branch: gap/L1-stack-2026-12-10
Lane: L1  Worker: Muse Ember via OpenRouter (subagent)  Verifier: same-model, not independent

## Preflight (mandatory, 02-ACCEPTANCE-EVIDENCE.md)

Exact commands and outputs are steps 1-2 of the raw smoke output below
(package version 2.1.9 from the worktree package.json; repo-local bin
`D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs --version`
prints `@dirgha/code 2.1.9`). The global `dirgha` on PATH (stale 1.33.24)
was not used anywhere in this evidence.

## Command

Smoke fixture generated at `D:\Programs\Cache\temp\opencode\gap-l1-smoke\stack`
(dirgha.stack.yaml with `profile: solo`, lokahi range `^1.3.3` with both
1.3.2 and 1.3.3 signed candidates in modules.json, core + control-plane HTTP
services, Ed25519 keypair + keyring). Runner: `run-smoke.ps1` beside it.
Bin path abbreviated below as `<bin>` =
`D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs`.

1. node -p version preflight (worktree package.json)
2. node <bin> --version
3. node <bin> stack up --profile solo --key public.pem --key-id release-signing-key
4. node <bin> stack status
5. node <bin> doctor --strict   (DIRGHA_STACK_KEYRING=keyring.json; right after up)
6. node <bin> stack sign-lock .dirgha/stack.lock.json --key private.pem --key-id release-signing-key --out .dirgha/stack.lock.json
7. node <bin> doctor --strict   (good signed stack)
8. flip one byte in lokahi-1.3.3.bin; node <bin> doctor --strict
9. restore lokahi-1.3.3.bin bytes
10. node <bin> stack down
11. node <bin> stack status
12. node <bin> doctor --strict   (after down)

## Raw output

```text
=== preflight version (worktree package.json) ===
CMD: node -p "require('D:/Programs/Capy/workspace/worktrees/gap-L1-stack/package.json').version + ' name=' + require('D:/Programs/Capy/workspace/worktrees/gap-L1-stack/package.json').name"
2.1.9 name=@dirgha/code
exit=0

=== preflight bin --version ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs --version
@dirgha/code 2.1.9
exit=0

=== stack up --profile solo (discovery, signed artifacts, core+CP services) ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs stack up --profile solo --key public.pem --key-id release-signing-key
{
  "ok": true,
  "dryRun": false,
  "artifacts": {
    "ok": true,
    "verified": [
      {
        "name": "lokahi",
        "version": "1.3.3",
        "digest": "sha256:cb83ebc255ec8da79350ba229c9fe27e5dbb6191b7bc66a211388aa64fec87b6",
        "signatureRef": "release-signing-key"
      }
    ],
    "errors": []
  },
  "state": {
    "schema": "dirgha.stack-services/1",
    "startedAt": "2026-12-10T06:31:23.480Z",
    "services": [
      {
        "name": "core",
        "pid": 38272,
        "processIdentity": "windows:2026-12-10T06:31:23.5897530Z",
        "command": [
          "C:/Program Files/nodejs/node.exe",
          "core-server.mjs",
          "9150"
        ],
        "cwd": "D:\\Programs\\Cache\\temp\\opencode\\gap-l1-smoke\\stack",
        "startedAt": "2026-12-10T06:31:23.656Z",
        "health": {
          "type": "http",
          "url": "http://127.0.0.1:9150/health"
        },
        "shutdownTimeoutMs": 5000
      },
      {
        "name": "control-plane",
        "pid": 36880,
        "processIdentity": "windows:2026-12-10T06:31:26.8378508Z",
        "command": [
          "C:/Program Files/nodejs/node.exe",
          "cp-server.mjs",
          "9151"
        ],
        "cwd": "D:\\Programs\\Cache\\temp\\opencode\\gap-l1-smoke\\stack",
        "startedAt": "2026-12-10T06:31:26.836Z",
        "health": {
          "type": "http",
          "url": "http://127.0.0.1:9151/health"
        },
        "shutdownTimeoutMs": 5000
      }
    ]
  },
  "lockPath": "D:\\Programs\\Cache\\temp\\opencode\\gap-l1-smoke\\stack\\.dirgha\\stack.lock.json"
}
exit=0

=== stack status (running) ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs stack status
{
  "running": true,
  "services": [
    {
      "name": "core",
      "pid": 38272,
      "running": true,
      "health": "healthy"
    },
    {
      "name": "control-plane",
      "pid": 36880,
      "running": true,
      "health": "healthy"
    }
  ]
}
exit=0

=== doctor --strict right after up (unsigned lock refused) ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs doctor --strict
[Dirgha] sqlite-vec v0.1.9 loaded

Dirgha doctor

  Γ£ô node             v24.12.0
  ΓÜá git              cwd is not a git repo
  Γ£ô dirgha-home      C:\Users\ABC\.dirgha
  Γ£ô terminal         Windows ┬╖ modern terminal detected
  ΓÜá NVIDIA NIM       NVIDIA_API_KEY unset (skip auth check)
  ΓÜá OpenRouter       OPENROUTER_API_KEY unset (skip auth check)
  ΓÜá Anthropic        ANTHROPIC_API_KEY unset (skip auth check)
  ΓÜá OpenAI           OPENAI_API_KEY unset (skip auth check)
  ΓÜá Google AI        GEMINI_API_KEY unset (skip auth check)
  ΓÜá Ollama           http://localhost:11434/api/tags not running
  ΓÜá llama.cpp        http://localhost:8080/v1/models not running
  Γ£ô playwright       installed
  Γ£ô lsp              1 server(s): rust-analyzer
  Γ£ô cron             no jobs scheduled yet
  Γ£ô sqlite-vec       vv0.1.9 loaded
  ΓÜá kb_chunks        0 indexed (no markdown files in ~/.dirgha/memory or ~/.dirgha/knowledge)
  Γ£ô disk-space       60851 MB free in C:\Users\ABC\.dirgha
  Γ£ô session-store    writable (C:\Users\ABC\.dirgha\sessions)
  Γ£ô memory-store     writable (C:\Users\ABC\.dirgha\memory)
  Γ£ô api.dirgha.ai    HEAD 525
  Γ£ô db-errors        0 write(s), 0 failures
  Γ£ô stack.resolve    2 module(s) resolved: lokahi@1.3.3, arniko@none
  Γ£ù stack.lock       REFUSE_UNSIGNED: stack lock is unsigned but compatibility.refuseUnsigned=true
  Γ£ô stack.unsigned   every active artifact carries a signature
  Γ£ô stack.content:lokahi artifact bytes recomputed digest matches the lock (sha256:cb83ebc255ec8da79350ba229c9fe27e5dbb6191b7bc66a211388aa64fec87b6)
  Γ£ô stack.signature  Ed25519 signatures verified for 1 artifact(s)
  Γ£ô stack.policy     policy pack solo-default/1 (advisory)
  Γ£ô stack.control-plane control plane reachable: service control-plane

exit=1

=== sign-lock the written lock ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs stack sign-lock .dirgha/stack.lock.json --key private.pem --key-id release-signing-key --out .dirgha/stack.lock.json
{
  "schema": "dirgha.stack-lock/1",
  "stack": "dirgha/1",
  "profile": "developer",
  "createdAt": "2026-12-10T06:31:23.393Z",
  "modules": [
    {
      "name": "lokahi",
      "version": "1.3.3",
      "apiVersion": 1,
      "artifact": {
        "digest": "sha256:cb83ebc255ec8da79350ba229c9fe27e5dbb6191b7bc66a211388aa64fec87b6",
        "signatureRef": "release-signing-key",
        "signature": "VJVcrgXX3HnN65rQ3XjVrqpwHjzyl95h5tWcbhGM-u4nagWXZEoUUt_Sc34ZqRkxmZzgjPrm9LtTA2JtxwJ5Cg",
        "path": "lokahi-1.3.3.bin"
      },
      "source": {
        "repository": "lokahi",
        "commit": "355ff48a8ed10c81068d2da18bdc523b33aa16d5"
      },
      "requestedVersion": "^1.3.3"
    },
    {
      "name": "arniko",
      "version": "none",
      "apiVersion": 1,
      "artifact": null
    }
  ],
  "policy": {
    "pack": "solo-default/1",
    "mode": "advisory"
  },
  "evidence": {
    "receipt": "dirgha.decision-receipt/1",
    "export": "scitt+jsonl"
  },
  "controlPlane": {
    "enabled": true,
    "requiredForEnforcement": false
  },
  "compatibility": {
    "refuseUnsigned": true
  },
  "services": {
    "core": {
      "command": [
        "C:/Program Files/nodejs/node.exe",
        "core-server.mjs",
        "9150"
      ],
      "health": {
        "type": "http",
        "url": "http://127.0.0.1:9150/health"
      },
      "startupTimeoutMs": 8000
    },
    "control-plane": {
      "command": [
        "C:/Program Files/nodejs/node.exe",
        "cp-server.mjs",
        "9151"
      ],
      "health": {
        "type": "http",
        "url": "http://127.0.0.1:9151/health"
      },
      "startupTimeoutMs": 8000
    }
  },
  "signature": {
    "alg": "Ed25519",
    "kid": "release-signing-key",
    "domain": "dirgha.stack-lock/1",
    "value": "TsvpOZb4xS4Bc5XmsrXsLApbDysxH-NsW31rNJVyKZLTPdCt2HSrHDYEf1YMQpR8WwLMN-hVV04P4s-Do-70AQ"
  }
}
exit=0

=== doctor --strict on good signed stack ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs doctor --strict
[Dirgha] sqlite-vec v0.1.9 loaded

Dirgha doctor

  Γ£ô node             v24.12.0
  ΓÜá git              cwd is not a git repo
  Γ£ô dirgha-home      C:\Users\ABC\.dirgha
  Γ£ô terminal         Windows ┬╖ modern terminal detected
  ΓÜá NVIDIA NIM       NVIDIA_API_KEY unset (skip auth check)
  ΓÜá OpenRouter       OPENROUTER_API_KEY unset (skip auth check)
  ΓÜá Anthropic        ANTHROPIC_API_KEY unset (skip auth check)
  ΓÜá OpenAI           OPENAI_API_KEY unset (skip auth check)
  ΓÜá Google AI        GEMINI_API_KEY unset (skip auth check)
  ΓÜá Ollama           http://localhost:11434/api/tags not running
  ΓÜá llama.cpp        http://localhost:8080/v1/models not running
  Γ£ô playwright       installed
  Γ£ô lsp              1 server(s): rust-analyzer
  Γ£ô cron             no jobs scheduled yet
  Γ£ô sqlite-vec       vv0.1.9 loaded
  ΓÜá kb_chunks        0 indexed (no markdown files in ~/.dirgha/memory or ~/.dirgha/knowledge)
  Γ£ô disk-space       60851 MB free in C:\Users\ABC\.dirgha
  Γ£ô session-store    writable (C:\Users\ABC\.dirgha\sessions)
  Γ£ô memory-store     writable (C:\Users\ABC\.dirgha\memory)
  Γ£ô api.dirgha.ai    HEAD 525
  Γ£ô db-errors        0 write(s), 0 failures
  Γ£ô stack.resolve    2 module(s) resolved: lokahi@1.3.3, arniko@none
  Γ£ô stack.lock       lockfile matches the available module registry
  Γ£ô stack.unsigned   every active artifact carries a signature
  Γ£ô stack.content:lokahi artifact bytes recomputed digest matches the lock (sha256:cb83ebc255ec8da79350ba229c9fe27e5dbb6191b7bc66a211388aa64fec87b6)
  Γ£ô stack.signature  Ed25519 signatures verified for 1 artifact(s)
  Γ£ô stack.policy     policy pack solo-default/1 (advisory)
  Γ£ô stack.control-plane control plane reachable: service control-plane

exit=0

mutated one byte of lokahi-1.3.3.bin
=== doctor --strict on mutated artifact (expect fail naming lokahi) ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs doctor --strict
[Dirgha] sqlite-vec v0.1.9 loaded

Dirgha doctor

  Γ£ô node             v24.12.0
  ΓÜá git              cwd is not a git repo
  Γ£ô dirgha-home      C:\Users\ABC\.dirgha
  Γ£ô terminal         Windows ┬╖ modern terminal detected
  ΓÜá NVIDIA NIM       NVIDIA_API_KEY unset (skip auth check)
  ΓÜá OpenRouter       OPENROUTER_API_KEY unset (skip auth check)
  ΓÜá Anthropic        ANTHROPIC_API_KEY unset (skip auth check)
  ΓÜá OpenAI           OPENAI_API_KEY unset (skip auth check)
  ΓÜá Google AI        GEMINI_API_KEY unset (skip auth check)
  ΓÜá Ollama           http://localhost:11434/api/tags not running
  ΓÜá llama.cpp        http://localhost:8080/v1/models not running
  Γ£ô playwright       installed
  Γ£ô lsp              1 server(s): rust-analyzer
  Γ£ô cron             no jobs scheduled yet
  Γ£ô sqlite-vec       vv0.1.9 loaded
  ΓÜá kb_chunks        0 indexed (no markdown files in ~/.dirgha/memory or ~/.dirgha/knowledge)
  Γ£ô disk-space       60851 MB free in C:\Users\ABC\.dirgha
  Γ£ô session-store    writable (C:\Users\ABC\.dirgha\sessions)
  Γ£ô memory-store     writable (C:\Users\ABC\.dirgha\memory)
  Γ£ô api.dirgha.ai    HEAD 525
  Γ£ô db-errors        0 write(s), 0 failures
  Γ£ô stack.resolve    2 module(s) resolved: lokahi@1.3.3, arniko@none
  Γ£ô stack.lock       lockfile matches the available module registry
  Γ£ô stack.unsigned   every active artifact carries a signature
  Γ£ù stack.content:lokahi module lokahi artifact content digest mismatch: lock sha256:cb83ebc255ec8da79350ba229c9fe27e5dbb6191b7bc66a211388aa64fec87b6, found sha256:be092b85b90b0d4ea23611a9efcf1a3530b1ddd5df9cb7382b5955391cafbe98
  Γ£ù stack.signature  module lokahi digest mismatch: lock sha256:cb83ebc255ec8da79350ba229c9fe27e5dbb6191b7bc66a211388aa64fec87b6, found sha256:be092b85b90b0d4ea23611a9efcf1a3530b1ddd5df9cb7382b5955391cafbe98; module lokahi signature verification failed
  Γ£ô stack.policy     policy pack solo-default/1 (advisory)
  Γ£ô stack.control-plane control plane reachable: service control-plane

exit=1

artifact bytes restored

=== stack down ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs stack down
{
  "ok": true,
  "state": {
    "schema": "dirgha.stack-services/1",
    "startedAt": "2026-12-10T06:31:23.480Z",
    "services": [
      {
        "name": "core",
        "pid": 38272,
        "processIdentity": "windows:2026-12-10T06:31:23.5897530Z",
        "command": [
          "C:/Program Files/nodejs/node.exe",
          "core-server.mjs",
          "9150"
        ],
        "cwd": "D:\\Programs\\Cache\\temp\\opencode\\gap-l1-smoke\\stack",
        "startedAt": "2026-12-10T06:31:23.656Z",
        "health": {
          "type": "http",
          "url": "http://127.0.0.1:9150/health"
        },
        "shutdownTimeoutMs": 5000
      },
      {
        "name": "control-plane",
        "pid": 36880,
        "processIdentity": "windows:2026-12-10T06:31:26.8378508Z",
        "command": [
          "C:/Program Files/nodejs/node.exe",
          "cp-server.mjs",
          "9151"
        ],
        "cwd": "D:\\Programs\\Cache\\temp\\opencode\\gap-l1-smoke\\stack",
        "startedAt": "2026-12-10T06:31:26.836Z",
        "health": {
          "type": "http",
          "url": "http://127.0.0.1:9151/health"
        },
        "shutdownTimeoutMs": 5000
      }
    ]
  }
}
exit=0

=== stack status after down (expect not running) ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs stack status
{
  "running": false,
  "services": []
}
exit=1

=== doctor --strict after down (expect control plane unreachable) ===
CMD: node D:\Programs\Capy\workspace\worktrees\gap-L1-stack\bin\dirgha.mjs doctor --strict
[Dirgha] sqlite-vec v0.1.9 loaded

Dirgha doctor

  Γ£ô node             v24.12.0
  ΓÜá git              cwd is not a git repo
  Γ£ô dirgha-home      C:\Users\ABC\.dirgha
  Γ£ô terminal         Windows ┬╖ modern terminal detected
  ΓÜá NVIDIA NIM       NVIDIA_API_KEY unset (skip auth check)
  ΓÜá OpenRouter       OPENROUTER_API_KEY unset (skip auth check)
  ΓÜá Anthropic        ANTHROPIC_API_KEY unset (skip auth check)
  ΓÜá OpenAI           OPENAI_API_KEY unset (skip auth check)
  ΓÜá Google AI        GEMINI_API_KEY unset (skip auth check)
  ΓÜá Ollama           http://localhost:11434/api/tags not running
  ΓÜá llama.cpp        http://localhost:8080/v1/models not running
  Γ£ô playwright       installed
  Γ£ô lsp              1 server(s): rust-analyzer
  Γ£ô cron             no jobs scheduled yet
  Γ£ô sqlite-vec       vv0.1.9 loaded
  ΓÜá kb_chunks        0 indexed (no markdown files in ~/.dirgha/memory or ~/.dirgha/knowledge)
  Γ£ô disk-space       60851 MB free in C:\Users\ABC\.dirgha
  Γ£ô session-store    writable (C:\Users\ABC\.dirgha\sessions)
  Γ£ô memory-store     writable (C:\Users\ABC\.dirgha\memory)
  Γ£ô api.dirgha.ai    HEAD 525
  Γ£ô db-errors        0 write(s), 0 failures
  Γ£ô stack.resolve    2 module(s) resolved: lokahi@1.3.3, arniko@none
  Γ£ô stack.lock       lockfile matches the available module registry
  Γ£ô stack.unsigned   every active artifact carries a signature
  Γ£ô stack.content:lokahi artifact bytes recomputed digest matches the lock (sha256:cb83ebc255ec8da79350ba229c9fe27e5dbb6191b7bc66a211388aa64fec87b6)
  Γ£ô stack.signature  Ed25519 signatures verified for 1 artifact(s)
  Γ£ô stack.policy     policy pack solo-default/1 (advisory)
  Γ£ù stack.control-plane control plane unreachable: service control-plane

exit=1


```

## Interpretation

`stack up --profile solo` discovers dirgha.stack.yaml + modules.json,
normalises the `solo` alias to the canonical `developer` profile, resolves
lokahi `^1.3.3` to the exact 1.3.3 candidate (not 1.3.2), verifies the Ed25519
signature over the exact artifact bytes, writes pid/state + lock, and reports
both declared services healthy. `doctor --strict` (top-level, via the bin
dispatch fall-through to the TypeScript doctor when a stack manifest is
present) refuses the freshly written lock by name
(`REFUSE_UNSIGNED: stack lock is unsigned but compatibility.refuseUnsigned=true`,
exit 1) until `stack sign-lock` signs it; afterwards exit 0 with every
`stack.*` check passing. Mutating one artifact byte then fails exit 1 naming
`lokahi` on both `stack.content:lokahi` (recomputed digest) and
`stack.signature`. After `stack down` (exit 0), `stack status` exits 1
with `running: false` and strict doctor exits 1 with
`stack.control-plane ... unreachable`. This proves: semver range resolution,
content (not digest-string) verification, refuseUnsigned enforcement, the
up/status/down lifecycle with pid + health, and strict-doctor refusal naming.

Build gate for the same tip: `npm run build` exit 0 (tsc + postbuild).
Bin dispatch tests: `node --test ./bin/dirgha.test.mjs` — 18 pass / 0 fail.

## Limitations

- Smoke services are declared stand-in HTTP servers from the fixture manifest,
  supervised by the real stack supervisor (pid file, health gates, SIGTERM/SIGKILL
  down path). They are not the production core/control-plane binaries; the
  supervisor does not alias the legacy dev server.
- The lokahi artifact bytes in the fixture are smoke bytes signed for this run;
  the L3 wheel pin (commit 355ff48a8ed10c81068d2da18bdc523b33aa16d5, tree
  0b917d79202b6e4bece06f9e866a08d02fba95ae, wheel sha256
  6e8a265681c250862fad09b349a2ac3056fad74908d1cc79ff4e57f27a4ca14a) is wired as
  `src/stack/pin.ts` constants + `lokahiPinConstraint()` and exercised by
  unit test (lockfile.test.ts), not by this fixture's bytes.
- Locks written by `resolve`/`up` are unsigned until `stack sign-lock`;
  a `refuseUnsigned` stack refuses them by design (fail-closed provenance).
- Full `npm test` on this Windows host: 1916 passed / 65 failed / 37 skipped
  (2018). Zero failures in stack/modules/doctor scope. The 65 cluster into
  (a) Windows ACL `SetAccessControl` unauthorized in gateway audit-ledger,
  gateway-stabilization, url-guard-and-fs and keystore regression suites (TEMP
  volume lacks WRITE_DAC for the restricting user; documented in
  vitest.offline.config.ts), and (b) `Cannot find package 'marked'` for the
  evidence suite, because the shared junction install predates the 2.1.9
  lockfile (`marked` is not imported by src; see G1 file). Verifier should
  re-run the acceptance commands on the merged tip (Linux baseline was green).
- Not independently verified: verifier must re-run on the merged tip.
