# Security review #8 - Wave 1 eval modules

- **Scope:** the 12 Wave 1 modules from `COORDINATION.md`: `budget.ts`, `dataset.ts`, `fingerprint.ts`, `gate.ts`, `redact.ts`, `report-diff.ts`, `sandbox.ts`, `stats.ts`, `suite.ts`, `trajectory.ts`, `verifier.ts` (plus `__tests__/fixtures.ts`, `types.ts` read-only).
- **Commit reviewed:** `3438fca18` (`feat(eval): evidence-spine foundation modules (wave 1)`), branch `feat/2.1.12-evidence-spine`.
- **Method:** static read of every module and its test, plus targeted probes run with `tsx` against the real sources (Node 22.23.5, git 2.43.0, GNU tar 1.35). No source file was edited. Probe scripts lived outside the repo.
- **Result: 17 findings - 3 High, 7 Medium, 7 Low.**

## Threat model and trust boundaries

**Assets**

1. Host files outside the sandbox (SSH keys, `/etc/shadow`, other checkouts).
2. Host environment secrets (provider API keys are routinely in `process.env`).
3. Evidence artifacts - trajectories and reports are meant to be shared, committed and diffed, so anything written into them is effectively published.
4. Gate decisions - the report pair that decides whether a change is adopted.

**Untrusted inputs (in rough order of exposure)**

1. **Suite and dataset JSON.** These are files that will be loaded from `datasets/` and, for SWE-bench/Terminal-Bench, from downloaded dataset manifests. They carry `acceptCommand`, `expectedArtifact.path`, task prompts and (once wired) commit ids. A checksum in a manifest proves integrity against the manifest, not authenticity of the manifest.
2. **The repository under test.** `materializeGitArchive` copies it into the sandbox; git trees can contain symlinks to absolute host paths.
3. **The model under test and its tool output.** Artifact content, filenames, file sizes and spawned processes are all attacker-influenced.
4. **Stored trajectories.** `parseTrajectory` is explicitly for untrusted JSON read back from disk.

**Trust assumptions that need to be explicit**

- `verifyCommand`'s contract says "developer-supplied acceptance command", and `sandbox.ts` is workspace isolation, not a containment boundary against arbitrary shell: the agent under test can run shell in the sandbox anyway. That assumption is only safe while every suite is trusted. If a suite is downloaded, `acceptCommand` is remote code execution with the host environment (SEC-02).
- If a deployment ever runs artifact-only tasks (no shell for the model), then `verifyArtifact`'s root containment *is* the boundary, and the hardlink/TOCTOU gaps (SEC-07) matter much more.

## Findings

| ID | Severity | Area | Location | Finding |
| --- | --- | --- | --- | --- |
| SEC-01 | High | Secret handling | `redact.ts:66`, `redact.ts:95`, `reporter.ts:84-88`, `runner.ts:64` | Redaction exists but is applied at no persistence boundary |
| SEC-02 | High | Command injection | `verifier.ts:91-99`, `verifier.ts:96`, `suite.ts:107-108` | `verifyCommand` runs arbitrary shell with the full host environment |
| SEC-03 | High | Argument injection | `sandbox.ts:47` | Unvalidated `commit` is parsed as a git option (arbitrary host file read/write) |
| SEC-04 | Medium | Redaction coverage | `redact.ts:41-54` | Default rules miss common credential formats and truncated PEM blocks |
| SEC-05 | Medium | Redaction coverage | `redact.ts:112-113` | Non-plain objects (Error, Buffer, Map) are returned unredacted |
| SEC-06 | Medium | Path containment | `sandbox.ts:36-44`, `dataset.ts:113-115` | `assertInside`/cache paths are lexical only; symlink escapes are accepted |
| SEC-07 | Medium | Path containment | `verifier.ts:47`, `verifier.ts:57`, `verifier.ts:65` | Hardlink escapes defeat `realpath`; TOCTOU between check and read |
| SEC-08 | Medium | Tar extraction | `sandbox.ts:53` | Extraction preserves escaping symlinks from the archive |
| SEC-09 | Medium | Resource exhaustion | `verifier.ts:95`, `verifier.ts:108-109` | Timeout kills the shell but not its descendants |
| SEC-10 | Medium | Resource exhaustion | `verifier.ts:65` | Artifact content is read with no size limit |
| SEC-11 | Low | Resource exhaustion | `sandbox.ts:47`, `sandbox.ts:53` | No timeout on `git archive` or `tar` |
| SEC-12 | Low | Temp-file permissions | `sandbox.ts:52-53` | `dest` is created 0755 and tar preserves modes/ownership |
| SEC-13 | Low | Resource exhaustion | `redact.ts:26-27` | PEM pattern is quadratic on truncated key blocks |
| SEC-14 | Low | Resource exhaustion | `fingerprint.ts:49-74` | `hashJson` recurses without a depth/cycle guard |
| SEC-15 | Low | Resource exhaustion | `trajectory.ts:114-145`, `suite.ts:140-150`, `dataset.ts:117-121` | Unbounded parsing / whole-file reads of untrusted input |
| SEC-16 | Low | Prototype pollution | `redact.ts:108-110` | A `__proto__` key becomes a prototype assignment on the result |
| SEC-17 | Low | Temp-file lifecycle | `sandbox.ts:26-33` | Sandbox cleanup is not exception-safe; crashed runs leak temp trees |

---

### SEC-01 - Redaction is never applied at a persistence boundary (High)

**Where:** `src/eval/redact.ts:66` (`redactText`), `src/eval/redact.ts:95` (`redactValue`), `src/eval/reporter.ts:84-88` (`writeReport`), `src/eval/runner.ts:64` (trajectories collected), `src/eval/trajectory.ts:38-52` (`toolOutput`, `content`, `reason` fields).

**What:** `redact.ts` is not imported anywhere in `src/` outside its own file and test. Trajectories carry `toolOutput`, `content` and `reason` verbatim, `EvalResult.reason` carries raw error messages, and `writeReport` serializes the report with `JSON.stringify` untouched. Command `stdout`/`stderr` from `verifyCommand` (up to 10 MB each) have no redaction path either.

**Evidence:** `grep -rn "redact" src/eval --include=*.ts` matches only `redact.ts` itself and `__tests__/redact.test.ts`.

**Impact:** once Wave 2b wires trajectory/report persistence, any secret that appears in tool output, an environment echo or an exception message lands in an artifact that is meant to be shared or committed. This is the highest-likelihood secret-leak path in the spine.

**Fix:** make redaction default-on at every serialization boundary (`writeReport`, trajectory writer, CLI output), not opt-in. Combine with SEC-04/SEC-05 before claiming it as a control. `SECURITY.md` section 2.3 already describes masking as limited - keep that wording honest.

---

### SEC-02 - `verifyCommand` executes arbitrary shell with the full host environment (High, trust-boundary dependent)

**Where:** `src/eval/verifier.ts:91-99` (`exec(command, ...)` with a shell), `src/eval/verifier.ts:96` (`env: opts?.env ?? process.env`), `src/eval/suite.ts:107-108` (`acceptCommand` accepted from suite JSON).

**What:** `exec` always runs through a shell. The command string comes from the suite (`EvalTaskSpec.acceptCommand`), and with no `env` option the child receives all of `process.env`, including provider keys. The child also inherits the network and the host filesystem (the sandbox is `cwd`, not a chroot).

**Evidence (probe):**

```text
process.env.SEC_PROBE_SECRET = 'leaked'
verifyCommand(root, 'node -e "...process.env.SEC_PROBE_SECRET..."')
=> stdout "leaked"
```

**Impact:** a malicious or compromised suite/dataset gets code execution as the harness user with access to every secret in the environment. Even with a trusted suite, an artifact written by the model can be executed by the acceptance command (e.g. `npm test` running a model-authored `package.json` script) with the same privileges.

**Fix:**
1. Default to a sanitized environment allowlist (`PATH`, `HOME` pointing into the sandbox, `TMPDIR`, locale) and require an explicit opt-in for inheriting `process.env`.
2. Document the trust boundary: suites are code. If remote datasets are ever supported, run acceptance commands in a container/namespace without network or host secrets.
3. Offer an argv form (`command: string[]`, `shell: false`) and use it for the shipped datasets.
4. Kill the whole process group on timeout (SEC-09).

---

### SEC-03 - Unvalidated `commit` is parsed as a git option (High, latent)

**Where:** `src/eval/sandbox.ts:47`:

```ts
execFileBuffer('git', ['-C', sourceRepo, 'archive', '--format=tar', commit])
```

**What:** `execFile` rules out shell injection, but git's option parser does not stop at the first non-option argument. `commit` is passed last, so any string starting with `-` is an option.

**Evidence (probes against this git):**

```text
git -C repo archive --format=tar --output=/tmp/opencode/sec-probe/pwn.tar HEAD
=> exit 0, pwn.tar written

git -C repo archive --format=tar --add-file=/etc/hostname HEAD
=> exit 0; tar -tf shows "hostname"; it is extracted into dest

git -C repo archive --format=tar -- HEAD        # the fix
=> works, and '--output=...' after '--' is rejected as an invalid object name
```

**Impact:** arbitrary host file read into the sandbox (files are then available to the model and to reports) and arbitrary file write as the harness user, once a commit id comes from a dataset manifest or task spec. No non-test caller passes a commit today, hence latent, but SWE-bench wiring is exactly where this becomes reachable.

**Fix:** insert `--` before the commit and, better, validate it first:

```ts
if (!/^[0-9a-f]{4,64}$/i.test(commit)) throw new Error(`invalid commit: ${commit}`);
execFile('git', ['-C', sourceRepo, 'archive', '--format=tar', '--', commit]);
```

---

### SEC-04 - Default redaction rules miss common credential formats (Medium)

**Where:** `src/eval/redact.ts:41-54` (`DEFAULT_RULES`), patterns at `redact.ts:20-30`.

**What:** only `sk-...`, `Bearer`, `AKIA...`, PEM blocks with a matching END and `KEY|TOKEN|SECRET|PASSWORD = value` are covered.

**Evidence (probe output, all left untouched):**

| Input | Result |
| --- | --- |
| `ghp_ab...` (GitHub classic) | unchanged |
| `github_pat_...` | unchanged |
| `glpat-...` (GitLab) | unchanged |
| `xoxb-...` (Slack) | unchanged |
| `AIza...` (Google API) | unchanged |
| `sk_live_...` (Stripe) | unchanged |
| `hf_...` (Hugging Face) | unchanged |
| JWT `eyJ...` | unchanged |
| `Authorization: Basic dXNlcjpwYXNzd29yZA==` | unchanged |
| `Cookie: session=...` | unchanged |
| `https://user:supersecret@host/path` | unchanged |
| truncated PEM (`BEGIN`, no `END`) | unchanged |

Also: object **keys** are never redacted (`redact.ts:108-109`, asserted by `redact.test.ts` "keeps object keys intact"), and the case-insensitive assignment pattern redacts benign text such as `monkey: banana` (noise, not a leak).

**Impact:** false negatives in exactly the token families that show up in developer tool output. Callers will assume "redacted" means safe.

**Fix:** add rules for `ghp_/gho_/ghu_/ghs_/ghr_/github_pat_`, `glpat-`, `xox[baprs]-`, `AIza`, `sk_live_/sk_test_`, `hf_`, JWT (`eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`), `Basic <base64>`, URL userinfo, and treat a `BEGIN ... PRIVATE KEY` without END as a match to end-of-text. Add negative tests for the benign cases.

---

### SEC-05 - `redactValue` returns non-plain objects unredacted (Medium)

**Where:** `src/eval/redact.ts:112-113` - `if (isPlainObject(value)) {...} return value;`

**What:** only arrays and plain objects are walked. `Error`, `Buffer`, `Map`, `Set` and class instances are returned by reference.

**Evidence (probe):**

```text
Error('failed with sk-fake-...') with .apiKey = 'sk-fake-...'
redactValue(err) => {"apiKey":"sk-fake-1234567890abcdef"}   // own prop leaked
redactValue(Buffer.from('API_KEY=supersecret'))
  => {"type":"Buffer","data":[65,80,73,95,75,69,89,61,...]}  // raw bytes leaked
redactValue(new Map([['k','API_KEY=supersecret']])) => {}   // contents not walked
```

**Impact:** `Error.message` is a common carrier of secrets (runner.ts:100/108-110 copies it into `EvalResult.reason`), and `toolInput` is typed `unknown`, so non-plain objects are realistic. A Buffer serializes its raw bytes.

**Fix:** handle `Error` (redact `message`, `stack`, `cause`, and own enumerable props), `Buffer`/TypedArray (redact as text or replace), and `Map`/`Set` (walk entries). For unknown class instances, either walk own enumerable props or replace with a marker rather than passing them through.

---

### SEC-06 - Lexical-only containment in `assertInside` and dataset cache paths (Medium)

**Where:** `src/eval/sandbox.ts:36-44` (`assertInside`), `src/eval/dataset.ts:113-115` (`datasetCachePath`), `src/eval/dataset.ts:57-69` (`assertSafeRelativePath`).

**What:** `assertInside` resolves `.`/`..` and checks the string prefix, but never calls `realpath`/`lstat`. A symlink inside the root is accepted as "inside". `datasetCachePath` validates the manifest path lexically; if anything in `cacheRoot` is a symlink, the checksum read and the later dataset load follow it outside.

**Evidence (probe):**

```text
root/link -> /tmp/sec-probe-.../outside
assertInside(root, 'link/secret.txt')
=> accepted: /tmp/sec-probe-.../root/link/secret.txt
```

**Impact:** every future caller that uses `assertInside` as a write guard can be redirected outside the sandbox by a symlink the model created. `verifyArtifact` does its own `realpath` check (good), which shows the pattern; `assertInside` invites the unsafe one.

**Fix:** rename to `assertLexicallyInside` (or keep the name and document "lexical only"), and add a real-path variant used by write/read paths:

```ts
const realRoot = await realpath(root);
const realTarget = await realpath(target); // or lstat-walk for non-existent leaf
if (!isInside(realRoot, realTarget)) throw ...
```

For datasets, `realpath(dirname(cachePath))` under `realpath(cacheRoot)` before reading.

---

### SEC-07 - `verifyArtifact`: hardlink escape and TOCTOU (Medium)

**Where:** `src/eval/verifier.ts:47` (`stat`), `:57` (`realpath`), `:65` (`readFile(target)`).

**What:** `realpath` resolves symlinks but not hardlinks. A hardlink inside the root to a file outside it is the same inode with an inside path, so `isInside` passes and the content is read. Separately, the check at line 57 and the read at line 65 are separate path resolutions; a concurrent process can swap the path for a symlink in between.

**Evidence (probe):**

```text
outside/secret.txt = 'TOP SECRET'
link(outside/secret.txt, root/hard.txt)
verifyArtifact(root, { path: 'hard.txt', containsAnyOf: ['TOP SECRET'] })
=> {"ok":true,"reason":"artifact passed"}
```

**Impact:** the verifier's documented guarantee ("must resolve inside `root`") is false for hardlinks. With `containsAnyOf`/`excludes` it becomes a content oracle for outside files. TOCTOU is lower likelihood but the same class.

**Fix:** `open(target, O_RDONLY | O_NOFOLLOW)` (or `O_PATH` + `fstat`), reject `st_nlink > 1`, verify the opened fd's real path (`/proc/self/fd/N` on Linux or `realpath` before open plus `fstat` comparison), and read from the fd - never re-resolve the path after checking it. Enforce a size cap (SEC-10).

---

### SEC-08 - Tar extraction preserves escaping symlinks (Medium)

**Where:** `src/eval/sandbox.ts:53` (`tar -xf tarPath -C dest`).

**What:** GNU tar refuses `..` members and strips absolute names by default, and it replaces pre-existing symlinks rather than writing through them (verified on tar 1.35). But a symlink **inside** the archive is extracted verbatim.

**Evidence (probe):** a git repo containing `link -> /tmp/opencode/sec-probe/outside` archived and extracted produced `dest/link -> /tmp/opencode/sec-probe/outside`. Any later write through `dest/link/...` - by harness code, a copy step, or the model - escapes `dest`.

**Impact:** an untrusted repository under test plants absolute symlinks in the sandbox; subsequent setup or artifact handling can be redirected outside. Combined with SEC-06 (lexical checks), the redirection is invisible to callers.

**Fix:** after extraction, walk `dest` with `lstat`, resolve each symlink target, and fail or delete any link whose target is outside `realpath(dest)`. Alternatively extract with a tar implementation that rejects escaping links, or extract into a fresh 0700 dir and verify before use.

---

### SEC-09 - Timeout kills the shell but not its descendants (Medium)

**Where:** `src/eval/verifier.ts:95` (`timeout`), `:108-109` (timeout detection/exit 124).

**What:** Node's `exec` timeout sends the kill signal to the direct child only. Commands that fork (`sh -c 'sleep 30 & wait'`, test runners, build tools) leave grandchildren running.

**Evidence (probe):** with `timeoutMs: 300`, `verifyCommand` returned exit 124 while the background `sleep` PID was still alive (`grandchildAlive: true`); the probe had to kill it manually.

**Impact:** a hung or malicious command keeps consuming CPU/memory/disk after the eval has moved on; repeated tasks accumulate orphans.

**Fix:** spawn with `detached: true` and on timeout `process.kill(-child.pid, 'SIGKILL')` (POSIX) with a Windows fallback (`taskkill /T /F`). Also map `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` (`verifier.ts:97`, 10 MB) to a distinct reason instead of the generic "failed with exit code 1" at `:109-112`.

---

### SEC-10 - Unbounded artifact read (Medium)

**Where:** `src/eval/verifier.ts:65` - `readFile(target, 'utf8')`.

**What:** the whole artifact is buffered before `containsAnyOf`/`excludes` are checked. The file is produced by the model under test, so its size is attacker-controlled.

**Impact:** a multi-GB artifact OOMs the harness process; a named pipe/FIFO inside the root (stat says it is not a file, so blocked) or a huge regular file is enough.

**Fix:** cap the read (e.g. 10 MB default, configurable), stream and search incrementally, and return a clear reason when exceeding the cap.

---

### SEC-11 - No timeout on `git archive` or `tar` (Low)

**Where:** `src/eval/sandbox.ts:47`, `:53`, helpers at `:59-81`.

**What:** both subprocesses can run indefinitely (huge repo, slow filesystem, stuck tar). `maxBuffer: 256 MB` at `:61` bounds output memory but not time.

**Fix:** pass `{ timeout }` to `execFile` and surface a clear error; keep the `finally` cleanup at `:55`.

---

### SEC-12 - `dest` is created 0755 and tar preserves modes/ownership (Low)

**Where:** `src/eval/sandbox.ts:52-53`.

**What:** `mkdtemp` is 0700 (good, verified), but `mkdir(dest, { recursive: true })` is 0777 & umask = 0755 here, and tar preserves archive modes and (when run as root) ownership. Extracted repo content is world-readable if `dest` is ever outside the sandbox.

**Evidence (probe):** `mkdtemp mode: 700`, `mkdir dest mode: 755`, `umask: 22`.

**Fix:** `mkdir(dest, { recursive: true, mode: 0o700 })` and extract with `--no-same-owner --no-same-permissions`, or document/enforce that `dest` must be inside a 0700 sandbox.

---

### SEC-13 - PEM pattern is quadratic on truncated key blocks (Low)

**Where:** `src/eval/redact.ts:26-27` - `[\s\S]*?` from every `BEGIN` to the next `END`.

**What:** with many `BEGIN ... PRIVATE KEY` markers and no `END`, each start position scans to the end of the text.

**Evidence (probe):** no-END text of 6.4 KB / 12.8 KB / 25.6 KB / 51.2 KB took 0.5 / 0.4 / 1.4 / 3.9 ms - roughly quadratic, so a 10 MB log is minutes of CPU.

**Fix:** bound the input size for redaction, or replace the regex with a linear scan that finds `BEGIN`/`END` markers once (and redacts to end-of-text when END is missing, which also fixes the SEC-04 truncated-PEM gap).

---

### SEC-14 - `hashJson` recurses without depth or cycle guard (Low)

**Where:** `src/eval/fingerprint.ts:49-64` (`canonicalize`), `:71-74` (`hashJson`).

**What:** `canonicalize` recurses into every plain object/array with no limit and no visited set.

**Evidence (probe):** 1,000-deep array hashed in 1.2 ms; 5,000-deep threw `RangeError: Maximum call stack size exceeded`. A cyclic object recurses forever (stack overflow regardless of depth).

**Impact:** `collectFingerprint` hashes `input.suite`, which is untrusted JSON; a ~10 KB deeply nested suite crashes the run. `hashJson` is exported for general use.

**Fix:** iterative canonicalization or a depth limit (reject beyond e.g. 100), plus a `WeakSet` cycle check.

---

### SEC-15 - Unbounded parsing of untrusted input (Low)

**Where:** `src/eval/trajectory.ts:114-145` (`parseTrajectory`, `steps.map` at `:127`), `src/eval/suite.ts:140-150` (`loadEvalSuite`), `src/eval/dataset.ts:117-121` (`verifyDatasetChecksum`).

**What:** no caps on file size, step count, string length or fingerprint entries; the checksum reads the whole dataset into memory (`readFile` + one `createHash().update(data)`).

**Impact:** memory exhaustion from a stored trajectory, a suite file or a large dataset. Low because the inputs are usually local and trusted, but `parseTrajectory` is documented as the untrusted-input boundary.

**Fix:** cap file size and step count in `parseTrajectory`, cap string lengths, and stream the checksum with `createReadStream`.

---

### SEC-16 - `redactValue` turns a `__proto__` key into a prototype assignment (Low)

**Where:** `src/eval/redact.ts:108-110` - `result[key] = walkValue(...)`.

**What:** for `key === '__proto__'` and an object value, the assignment invokes the prototype setter instead of creating an own property.

**Evidence (probe):**

```text
input = JSON.parse('{"__proto__":{"polluted":true}}')
out = redactValue(input)
Object.prototype.hasOwnProperty.call(out, '__proto__') => false
out.polluted => true          // inherited
({}).polluted => undefined    // global prototype not polluted
```

**Impact:** local prototype pollution of the returned object. Any downstream code that trusts inherited properties (a spread into a config, an `if (obj.admin)`) can be confused. It does not pollute `Object.prototype`.

**Fix:** `Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true })`, or build with `Object.create(null)`, or skip `__proto__`/`constructor`/`prototype` keys explicitly.

---

### SEC-17 - Sandbox cleanup is not exception-safe (Low)

**Where:** `src/eval/sandbox.ts:26-33` (`cleanup`), callers in tests.

**What:** cleanup is a manual method with an idempotence flag. If the run throws or the process is killed, the 0700 temp tree (which can hold a materialized repo) stays on disk. `regression.ts:44` (pre-existing) is worse: `mkdtempSync` with no cleanup at all.

**Fix:** provide a `withSandbox(fn)` helper that cleans in `finally`, and/or register a `process.on('exit')` best-effort removal. Document that callers must use `try/finally`.

---

## Positive controls observed

- `sandbox.ts:47,53` use `execFile` (no shell) for git/tar; `maxBuffer` at `:61` bounds archive memory at 256 MB.
- `verifier.ts:57-63` does a `realpath` comparison before reading, with a symlink-escape test (`verifier.test.ts:111-123`).
- `createSandbox` uses `mkdtemp` (0700) - verified.
- `dataset.ts:57-69` rejects absolute, drive-letter, backslash-normalized and `..` paths on both POSIX and Windows semantics.
- `redact.ts:56-60` clones caller regexes before adding `g`, avoiding `lastIndex` state bugs.
- `redact.ts:102` depth limit prevents infinite recursion on cyclic values (but see SEC-16 for `__proto__`).
- `budget.ts:40-47` clamps non-finite/negative values, so NaN/Infinity cannot poison budget state.
- `stats.ts:98-109` computes McNemar in log space (contrast with `gate.ts`, below).

## Must fix before 2.1.12

Ordered by risk once Wave 2b wiring lands:

1. **Redact at every persistence boundary, default-on** (SEC-01), together with the coverage fixes (SEC-04) and non-plain object handling (SEC-05). Do not ship `redact.ts` as a security control until these are done; `SECURITY.md` section 2.3's "limited masking" wording should stay until then.
2. **`verifyCommand`:** sanitized env by default, an argv/`shell: false` path, documented trust boundary, and process-group kill on timeout (SEC-02, SEC-09).
3. **`materializeGitArchive`:** validate the commit (hex OID) and pass `--` before it; neutralize symlinks that escape `dest` after extraction (SEC-03, SEC-08).
4. **`verifyArtifact`:** fd-based read with `O_NOFOLLOW`, `st_nlink > 1` rejection, and a size cap (SEC-07, SEC-10).
5. **Containment API:** split `assertInside` into lexical vs real-path variants and use real-path containment for dataset cache reads and any write path (SEC-06).
6. **Quick hardening:** `dest` mode 0700 + `--no-same-owner --no-same-permissions`, timeouts on git/tar, exception-safe sandbox cleanup (SEC-11, SEC-12, SEC-17).

SEC-13 to SEC-16 are hardening and can follow in the same release if capacity allows; SEC-13 and SEC-14 become cheap DoS vectors once redaction and fingerprinting run on untrusted large input.

## Adjacent observations (outside Wave 1 scope, relevant to 2.1.12)

- **`src/eval/regression.ts:100`** - `readFile(join(cwd, expected.path))` with no containment check, fed by `loadTasksFromJson` at `:113-116`, which casts raw JSON to `EvalTask[]` without `parseEvalSuite`. A suite with `"path": "../../etc/passwd"` reads outside the sandbox. This pre-existing code is exactly what Wave 2b will wire suites into; it should use `verifyArtifact` instead.
- **`src/eval/regression.ts:44`** - `mkdtempSync` per task with no cleanup; every regression run leaks a temp directory.
- **`src/eval/gate.ts:74-85`** - the local McNemar computation underflows for more than ~1,074 discordant pairs (`Math.pow(0.5, n)` becomes 0). Probe: 600 regressions vs 600 improvements returns `pValue: 0` (true two-sided p is 1) and the gate passes `requireSignificance`. `stats.ts` gets this right in log space; the gate should delegate to it or use the same approach. Trust-relevant because the gate guards adoption.
- **`src/eval/runner.ts:100,108-110`** - executor error messages go straight into `EvalResult.reason`, which SEC-01 would then persist unredacted.

## Verification notes

Probes were scratch scripts under `/tmp` importing the real modules with `tsx`; they covered `assertInside` symlink acceptance, `verifyArtifact` hardlink acceptance, `verifyCommand` env inheritance and orphaned grandchildren, `git archive` option injection (`--output`, `--add-file`, and the `--` fix), tar symlink extraction, redaction false negatives, `redactValue` non-plain/`__proto__` behavior, PEM regex scaling, `hashJson` depth overflow, and the gate McNemar underflow. Repo tests were not run as part of this review (other workers were mid-flight), and no source file was modified.
