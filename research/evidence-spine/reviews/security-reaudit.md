# Security re-audit #2 - Wave 1 eval modules (final wave)

- **Scope:** the High/Medium findings from `security-wave1.md` (SEC-01 to SEC-10) against the current `src/eval/{sandbox,verifier,redact,trajectory-io}.ts` and their tests, plus the adjacent files each finding names (`reporter.ts`, `runner.ts`, `dataset.ts`, `fingerprint.ts`, `trajectory.ts`, `gate.ts`, `regression.ts`, `suite.ts`, CLI `eval.ts`).
- **Commit audited:** `252a1cb62` (`feat(eval): eval CLI, schemas, replay, compare and type unification`), branch `feat/2.1.12-evidence-spine`. Original review was of `3438fca18`.
- **Method:** read every current module and test, then ran independent bypass probes with `tsx` against the real sources. Node 22.23.5, git 2.43.0, GNU tar 1.35, Linux. Probe scripts lived under `/tmp/opencode/sec-reaudit/`, every fixture under `os.tmpdir()`, no network, no model calls. No source file was edited.
- **Targeted tests re-run:** `sandbox`, `verifier`, `redact`, `trajectory-io` and `security-regressions` - **5 files, 104 tests, all passing**.

## Status table

| ID | Severity | Area | Status | One-line evidence |
| --- | --- | --- | --- | --- |
| SEC-01 | High | Secret handling / persistence | **Partially fixed** | Trajectories now redact on write; reports (JSON + Markdown) and CLI stdout still persist secrets raw |
| SEC-02 | High | Command environment | **Partially fixed** | Host env no longer inherited; still a shell with host filesystem/network, and `/proc/<parent>/environ` exposes startup secrets |
| SEC-03 | High | Argument injection | **Fixed** | Full hex OID required before git runs; 14 option-like/rev inputs rejected, no file written |
| SEC-04 | Medium | Redaction coverage | **Partially fixed** | Every family named in the review is covered; ASIA keys, `npm_`, `pypi-`, `dckr_pat_`, bare AWS secrets and object keys still pass |
| SEC-05 | Medium | Non-plain carriers | **Partially fixed** | Error/Buffer/TypedArray/Map/Set/class instances redacted; an own `toJSON` member survives and leaks at `JSON.stringify` |
| SEC-06 | Medium | Path containment | **Partially fixed** | `assertInside` is now real-path aware; `datasetCachePath` still follows a symlinked cache dir outside the root |
| SEC-07 | Medium | Hardlink / TOCTOU | **Fixed** | Hardlink, symlink, dir-symlink, `/proc/self/fd`, FIFO all rejected; 0/300 leaks in a live swap race |
| SEC-08 | Medium | Tar extraction | **Fixed** | Escaping archive symlink removed and extraction fails loudly; inside link kept |
| SEC-09 | Medium | Descendant kill | **Partially fixed** | Same-group grandchildren die; a `setsid` descendant survives and can hang `verifyCommand` past its timeout |
| SEC-10 | Medium | Unbounded artifact read | **Fixed** | 10 MiB cap enforced by `stat` and by running total; 8 GiB sparse file rejected without buffering |

**High:** 1 fixed, 2 partially fixed, 0 open.
**Medium:** 3 fixed, 4 partially fixed, 0 open.
No High/Medium finding remains fully open; six are only partially closed (SEC-01, SEC-02, SEC-04, SEC-05, SEC-06, SEC-09 - see details).

---

## High findings

### SEC-01 - Redaction at persistence boundaries: Partially fixed

**What changed:** `trajectory-io.ts` is now the sanctioned trajectory writer and pipes every record through `redactValue` before `JSON.stringify` (`writeTrajectoriesJsonl`, line 27). `readTrajectoriesJsonl` validates each line through `parseTrajectory`. Tests: `trajectory-io.test.ts` and `security-regressions.test.ts` SEC-01.

**Probe (real modules, temp dir):**

```text
trajectory boundary contains secret: false
report JSON contains secret: true
report MD contains secret: true
```

`writeReport` (`reporter.ts:90-102`) still does a bare `JSON.stringify` / `renderMarkdown`, and the CLI prints `renderMarkdown(outcome.report)` to stdout when `--out` is absent (`src/cli/subcommands/eval.ts:279-286`). `runner.ts` still copies raw executor error text into `EvalResult.reason`. So a provider error message or tool output can still reach a report or terminal unredacted; only the trajectory file is protected.

**Residual:** wire `redactValue`/`redactText` into `writeReport` (both formats), CLI stdout and `EvalResult.reason`. SEC-04/SEC-05 gaps below also apply to that boundary.

### SEC-02 - `verifyCommand` environment: Partially fixed

**What changed:** `childEnv` (`verifier.ts:181-196`) now passes only `PATH`, `HOME`, `TMPDIR` plus explicit overrides; the trust boundary is documented in the module header (`verifier.ts:14-16`). Probe:

```text
direct env: "absent"                    # host secret not inherited
NODE_OPTIONS: "undefined"               # code-injection env var not inherited
override env: "leaked-value"            # documented caller override
HOME reachable: "/root true"            # host home still resolvable
```

**Residuals (probes):**

```text
parent startup environ via /proc: "PROBE_HOST_SECRET=leaked-at-launch"
```

A command can read `/proc/<parent>/environ` (same UID) even though its own environment is sanitized; I verified this by launching the probe process with the secret in its startup environment. `/proc` also gives `/proc/<ppid>/root`, `/proc/<ppid>/cwd` and `/proc/<ppid>/fd`, so the sanitized env is not a secret boundary. The child still runs through `shell: true`, with the host network and filesystem (the sandbox is `cwd`, not a chroot), and there is no argv/`shell: false` form. `terminal-bench.ts:157,171` feeds dataset `setup_command`/`test_command` through `verifyCommand`, so downloaded dataset commands are code execution by design.

**Residual:** keep the documented trust boundary; add the argv form for shipped datasets; only a container/namespace (no network, no host `/proc`, no host FS) actually contains a malicious suite. The env allowlist is a mitigation, not containment.

### SEC-03 - Option-like commit: Fixed

`sandbox.ts:25,59-61` requires a full 40/64 hex object id, and `gitArchive` passes `--end-of-options` (git >= 2.24) or `--` after validation. Independent probe with 14 inputs:

```text
rejected "--output=.../pwn.tar"  rejected "--add-file=/etc/hostname"
rejected "--"                   rejected "--end-of-options"
rejected "-c"                   rejected "HEAD" / "main" / ""
rejected "<oid>^" / "<oid>~1" / 39-hex / padded oid
ACCEPTED "C3B38A...0685" (uppercase hex, git resolves it)
ok: no pwn.tar written
```

No option-like string can reach git; the uppercase-oid acceptance is harmless. Repo tests also cover this (`sandbox.test.ts:174-188`, `security-regressions.test.ts:89-106`).

## Medium findings

### SEC-04 - Default redaction rules: Partially fixed

Every family named in the original finding is now covered and tested: GitHub classic/fine-grained, GitLab, Slack, Google, Stripe, Hugging Face, JWT, Basic auth, URL userinfo, cookie headers, truncated PEM (redacted to end of text), plus `sk-` and AWS `AKIA`. Probe of the remaining edges:

```text
line-wrapped token:  "[REDACTED]\n567890abcdef"   # first segment redacted, tail left
ASIA temporary AWS key:       LEFT AS-IS
npm token:                    LEFT AS-IS
PyPI token:                   LEFT AS-IS
Docker PAT (dckr_pat_):        LEFT AS-IS
AWS secret without assignment:LEFT AS-IS
object key:                   LEFT AS-IS (by design, asserted in redact.test.ts)
PEM with CRLF / split across leaves: redacted
```

**Residual:** add `ASIA`, `npm_`, `pypi-`, `dckr_pat_` families and a generic high-entropy secret pattern; consider redacting keys that themselves match a rule. The line-wrap case only leaks the tail of a token, but that tail can still be identifying material.

### SEC-05 - Non-plain objects: Partially fixed

`walkValue` now handles `Error` (name/message/stack/cause/aggregate/own props), `ArrayBuffer`/TypedArray (as UTF-8 text), `Map`, `Set`, `Date`, and walks class instances through own enumerable properties. Probe:

```text
Error: redacted    Buffer: redacted    Map: redacted
```

Residual, found this wave:

```text
own toJSON: LEAK -> "leaked sk-fake-1234567890abcdef"
class toJSON: redacted -> {"data":"harmless"}
nested: LEAK -> {"step":{"toolInput":"leaked sk-fake-1234567890abcdef"}, ...}
```

An **own enumerable** `toJSON` function property is copied unchanged by `walkObject`, and `JSON.stringify` then invokes it on the redacted result, emitting whatever it returns. This affects `writeTrajectoriesJsonl` too. Class-prototype `toJSON` is dropped and safe.

**Residual:** drop function-valued properties (or all `toJSON` keys) during the walk, or serialize first and redact the resulting string.

### SEC-06 - Containment: Partially fixed

`assertInside` (`sandbox.ts:44-53`) now checks the canonical path as well as the lexical one, resolving the nearest existing ancestor for paths that do not exist. Probe:

```text
FIXED absolute dir link / relative dir link / dangling link / file link / chain link
      -> path escapes sandbox root
FIXED archive escaping link -> "git archive contains symlinks escaping the destination: escape"
dataset cache path: <cache>/data/secret.txt
dataset read through symlink: "TOP SECRET"
verifyDatasetChecksum read outside content, match=false
```

`datasetCachePath` (`dataset.ts:113-115`) is still a lexical join, and `verifyDatasetChecksum` reads through a symlinked cache directory. The archive side is fixed under SEC-08.

**Residual:** `realpath(dirname(cachePath))` under `realpath(cacheRoot)` before reading, or make `assertInside` mandatory there. Note `assertInside` is a path guard only: a hardlink inside the root still points at outside content (rejected later by `verifyArtifact`, not by `assertInside`).

### SEC-07 - Hardlink escape and TOCTOU: Fixed

`verifyArtifact` now uses `lstat`, rejects non-files and `nlink > 1`, opens with `O_NOFOLLOW | O_NONBLOCK`, re-checks the opened inode (`isFile`, `nlink`, `dev`/`ino` against the lstat), re-resolves `realpath`, and reads from the handle. Probe:

```text
hardlink outside:      {"ok":false,"reason":"artifact has multiple hard links: hard.txt"}
symlink outside:       {"ok":false,"reason":"artifact path escapes root: sym.txt"}
dir symlink outside:   {"ok":false,"reason":"artifact has multiple hard links: dir-link/secret.txt"}
proc fd link:          {"ok":false,"reason":"artifact path escapes root: fd-link"}
fifo:                  {"ok":false,"reason":"artifact is not a file: pipe"}
swap race:             0/300 reads returned the outside secret
```

The race probe flipped the path between a harmless file and a symlink to the outside secret 300 times; no read returned the secret. One benign false positive: a hardlink to a file that is itself inside the root is also rejected (`hardlink inside: multiple hard links`). That is acceptable for an artifact check but should be documented.

### SEC-08 - Escaping archive symlinks: Fixed

`materializeGitArchive` calls `removeEscapingSymlinks` (`sandbox.ts:134-156`) after extraction: it walks the tree, canonicalizes every link target, deletes escaping links and throws naming them. Probe: an archive with `escape -> outside` and `inside-link -> kept.txt` failed with `git archive contains symlinks escaping the destination: escape`, the escaping link was gone, and the inside link still read `kept`. Tests: `sandbox.test.ts:201-216`, `security-regressions.test.ts:108-131`.

### SEC-09 - Descendant kill on timeout: Partially fixed

`verifyCommand` spawns detached and `killProcessGroup` kills `-pid` on POSIX (or `taskkill /T /F` on Windows). Ordinary grandchildren are killed (control probe: `ordinary grandchild alive: false`). But a descendant that calls `setsid` leaves the process group:

```text
hang probe: STILL PENDING after 3000ms          # timeoutMs was 300
escaped pid alive 3s after timeout: true
after cleanup: still pending                    # until the escaped process was killed externally
```

Because the escaped descendant inherits the stdout/stderr pipes, `verifyCommand`'s promise only settles on `close`; the timeout timer kills the group but does not settle the promise. A malicious acceptance command (`setsid sleep infinity &`) can therefore hang the eval indefinitely despite `timeoutMs`, and the escaped process is never reaped.

**Residual:** settle on timeout independently of `close` (e.g. `finish()` from the timer with the output collected so far, then destroy the streams), and optionally use a PID namespace/cgroup on Linux or walk `/proc` descendants. At minimum, document that timeout is best effort against daemonizing children.

### SEC-10 - Unbounded artifact read: Fixed

`verifyArtifact` enforces `MAX_ARTIFACT_BYTES` (10 MiB) twice: `stat` before reading and a running total during `readCapped`, so a growing file cannot exceed the cap. Probe:

```text
oversized default: {"ok":false,"reason":"artifact exceeds 10485760 byte limit: big.bin"}
8GiB sparse:       {"ok":false,"reason":"artifact exceeds 10485760 byte limit: sparse.bin"}
maxBytes=4 on 10-byte file: rejected (test)
```

Minor API nit, not a vulnerability: `maxBytes: 0`, negative, `NaN` or `Infinity` silently means the 10 MiB default (`resolveMaxBytes`), so a caller asking for 0 bytes gets 10 MiB; a huge `maxBytes` is honoured but the read is chunked.

---

## Low findings (appendix)

| ID | Status | Evidence |
| --- | --- | --- |
| SEC-11 | **Open** | `execFileBuffer`/`execFileText` still pass no `timeout` to git/tar (`sandbox.ts:187-208`) |
| SEC-12 | **Partially fixed** | Fresh dest is 0700 (probe), but a pre-existing dest keeps its mode (`755` probe) and tar runs without `--no-same-owner --no-same-permissions` |
| SEC-13 | **Fixed** | Linear PEM scan: 10 MiB truncated PEM redacted in 11 ms (was minutes at quadratic growth) |
| SEC-14 | **Open** | `hashJson`: 5,000-deep array and a cyclic object both throw `RangeError: Maximum call stack size exceeded` |
| SEC-15 | **Open** | `parseTrajectory` accepted 200,000 steps in 115 ms with no cap; `verifyDatasetChecksum` still reads the whole file |
| SEC-16 | **Fixed** | `__proto__`/`constructor`/`prototype` keys are dropped (`UNSAFE_KEYS`), asserted in `redact.test.ts:286-296` |
| SEC-17 | **Partially fixed** | `cleanup` is idempotent and never throws; there is still no `withSandbox(fn)` helper and a failed `rm` is silently swallowed |

## Adjacent observations

- `regression.ts` now verifies through `verifyArtifact` and cleans its sandbox in `finally` - the two wave-1 adjacent observations are fixed.
- `gate.ts:117` delegates significance to `pairedComparison` from `stats.ts`, so the McNemar underflow is fixed.
- `supportsEndOfOptions` caches a git-version probe for the process lifetime; harmless, but a test that swaps `PATH` mid-process could see a stale answer.

## Positive controls observed

- `materializeGitArchive` validates the commit, keeps the archive temp dir and `dest` private, removes escaping links, and cleans the temp dir in `finally` (tests prove the failure path leaves TMPDIR empty).
- `verifyArtifact` is fd-based with `O_NOFOLLOW`, inode revalidation and a size cap; the swap race did not leak.
- `verifyCommand` uses a minimal environment by default, caps both output streams at 10 MiB, kills the process group on output overflow and timeout, and maps timeout to exit 124.
- `redactValue` handles Error/Buffer/Map/Set/class instances, bounds depth, drops prototype-mutating keys and does not mutate its input.
- `writeTrajectoriesJsonl` is a redacting, validating persistence boundary, and `readTrajectoriesJsonl` names the failing line.

## Remaining risk before 2.1.12

Ordered by exposure once reports are shared or remote datasets are used:

1. **SEC-01/SEC-05:** redact `writeReport` (JSON and Markdown), CLI stdout and `EvalResult.reason`; drop `toJSON` members during the walk.
2. **SEC-09:** settle `verifyCommand` on timeout even when a `setsid` descendant holds the pipes.
3. **SEC-06:** real-path containment for dataset cache reads.
4. **SEC-02:** argv form for acceptance commands; treat the env allowlist as a mitigation, not containment (see `/proc`).
5. **SEC-04:** the remaining token families.
