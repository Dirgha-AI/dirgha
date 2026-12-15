# Known limitations: eval verifier, redaction and dataset cache

- **Branch:** `feat/2.1.12-evidence-spine`
- **Commit:** `252a1cb62` plus the uncommitted review-wave edits in the working tree
- **Scope:** `src/eval/{verifier,redact,dataset}.ts` (the three files named for this spot-check)
- **Inputs:** `research/evidence-spine/reviews/security-reaudit.md`,
  `research/evidence-spine/reviews/cli-review.md`
- **Method:** read the three modules, then re-ran independent probes with `tsx`
  against the working-tree sources (Node 22.23.5, Linux). Probe scripts lived in
  `/tmp/opencode/worker5-probes/`; every fixture was created under `os.tmpdir()`.
  No network, no model calls, no source edited, nothing committed.
- **Date:** 2026-12-15
- **Secret handling in this document:** the `/proc` probe printed the probe
  process's startup environment, which in this environment contained real
  provider API keys. Their values are deliberately omitted here; only the
  fact that they were readable is recorded.

**8 limitations documented: KL-01 to KL-08.** Six have a recommended code
follow-up (KL-01, KL-02, KL-03, KL-04, KL-05, KL-08), one is an API/documentation
nit (KL-06), and one is a documented false positive (KL-07).

| ID | Limitation | Module | Risk | Follow-up |
| --- | --- | --- | --- | --- |
| KL-01 | A `setsid` descendant survives the process-group kill; `verifyCommand` can hang past `timeoutMs` and later report `pass` | verifier | High (hang / false pass) | Yes |
| KL-02 | `/proc/<parent>/environ` is readable by the command; the env allowlist is not a secret boundary | verifier | High on shared hosts | Yes (containment) |
| KL-03 | `datasetCachePath` + `verifyDatasetChecksum` read through a symlinked cache dir | dataset | Medium | Yes |
| KL-04 | An own enumerable `toJSON` member survives `redactValue` and leaks at `JSON.stringify` | redact | Medium | Yes |
| KL-05 | Default redaction rules miss ASIA/npm/PyPI/Docker tokens, bare AWS secrets, and the tail of line-wrapped tokens | redact | Medium | Yes |
| KL-06 | `maxBytes: 0`, negative, `NaN` or `Infinity` silently means the 10 MiB default | verifier | Low | Optional |
| KL-07 | A hardlink to a file inside the root is rejected as "multiple hard links" | verifier | Low (false positive) | Optional |
| KL-08 | `verifyDatasetChecksum` reads the whole dataset file with no size cap | dataset | Medium (memory) | Yes |

---

## KL-01: `setsid` descendant survives the process-group kill

**Status:** accepted residual (SEC-09 partially fixed).

**What we confirmed.** `verifyCommand` spawns the shell detached and
`killProcessGroup` sends `SIGKILL` to `-pid` (`src/eval/verifier.ts:203-232`).
A descendant that calls `setsid` leaves that process group, keeps running,
and inherits the stdout/stderr pipes. The timeout timer only kills the group;
it never calls `finish` (`verifier.ts:296-303`), and the promise settles on the
child's `close` event (`verifier.ts:319-351`). While the escaped descendant
holds the pipes, `close` never fires.

A second facet showed up in the probe: the shell itself exits 0 after
backgrounding the descendant, so when the descendant is finally killed
externally, `close` arrives with `code === 0` and `signal === null`, and
`verifyCommand` returns `{ ok: true, reason: 'command passed' }` even though
the timeout fired and the command's descendant outlived it. The `timedOut`
branch requires `code === null` (`verifier.ts:340`), so it does not catch this.

**Reproduction** (against the real source):

```ts
const pending = verifyCommand(root, 'setsid sleep 60 & echo $! > pid.txt', { timeoutMs: 300 });
// 1.5 s later: the escaped pid is still alive, and `pending` is still unsettled
// 2.5 s after the 300 ms timeout: still unsettled
process.kill(escapedPid, 'SIGKILL');
// now settles with: { exitCode: 0, reason: 'command passed' }
```

Observed:

```text
escaped pid alive 1.5s after timeout: true
verifyCommand settled 2.5s after timeout (pipe holder alive): false
after killing escaped pid: {"settled":true,"exitCode":0,"reason":"command passed"}
control ordinary-grandchild timeout: {"exitCode":124,"reason":"command timed out after 300ms"}
```

The control (`sleep 60 & wait`, same 300 ms timeout) is killed correctly and
maps to exit 124, so the defect is specific to descendants that leave the
process group.

**Risk.** A suite (or a downloaded dataset's `accept_command`) can hang the
whole eval indefinitely despite `timeoutMs`, and a cut-off command can be
recorded as a pass. The same hang applies after the output-cap kill, which also
relies on `close`. This is a denial of service and a correctness problem, not
a host escape.

**Follow-up.** Owner: eval harness maintainer (verifier). Release: 2.1.13
(pull into 2.1.12 if acceptance commands from untrusted suites are enabled).
Fix: settle from the timer with the output collected so far and destroy the
streams instead of waiting for `close`; treat `timeoutFired` as authoritative
in the result; optionally use a cgroup/PID namespace on Linux or walk `/proc`
descendants. The Windows `taskkill /T /F` path was not exercised here.

---

## KL-02: `/proc/<parent>/environ` is readable by the command

**Status:** accepted residual (SEC-02 partially fixed; the trust boundary is
documented in `verifier.ts:14-16`).

**What we confirmed.** `childEnv` passes only `PATH`, `HOME`, `TMPDIR` plus
explicit overrides (`verifier.ts:181-196`), and a direct `printenv` in the child
does not see a host-only variable. But on Linux the child runs as the same UID,
so it can read the parent's startup environment through
`/proc/<ppid>/environ`. It can also read `/proc/<ppid>/root`, `/proc/<ppid>/cwd`
and `/proc/<ppid>/fd`, so the sanitized environment is not a secret boundary.

**Reproduction:**

```bash
PROBE_HOST_SECRET=leaked-at-launch npx tsx probe.ts
# child command:
#   grep -a PROBE_HOST_SECRET /proc/$PPID/environ
#   ls /proc/$PPID/root
```

Observed:

```text
child reads parent environ: true
child stdout: PROBE_HOST_SECRET=leaked-at-launch
parent-root-readable
child own env: absent
```

**Risk.** Any secret present in the launching process's environment (provider
API keys, tokens) is readable by an acceptance command. The command also keeps
the host filesystem and network because `cwd` is not a chroot and the shell is
`shell: true`; downloaded dataset `setup_command`/`test_command` values are
therefore code execution by design (`terminal-bench.ts:157,171`). The
allowlist mitigates accidental inheritance, not deliberate access.

**Follow-up.** Owner: eval harness/security. Release: documented in 2.1.12;
containment beyond that release. Add an argv (no-shell) form for shipped
datasets, and treat full containment as requiring a container/namespace with
no host `/proc`, filesystem or network. Until then, suites must be treated as
code you would run yourself (already the module header's contract).

---

## KL-03: dataset cache reads follow a symlinked cache directory

**Status:** accepted residual (SEC-06 partially fixed).

**What we confirmed.** `assertSafeRelativePath` rejects absolute paths, drive
letters and `..` segments, but `datasetCachePath` is a lexical `join`
(`dataset.ts:113-115`) and `verifyDatasetChecksum` calls `readFile` on the
result (`dataset.ts:117-126`) with no `lstat`, `realpath` or `O_NOFOLLOW`. A
symlink inside the cache root is followed outside it, and the checksum is
computed over the outside content, so verification does not contain it either.

**Reproduction:**

```ts
symlinkSync(outsideDir, join(cacheRoot, 'data'));
const manifest = { ..., path: 'data/secret.txt', sha256: sha256Of('TOP SECRET') };
const p = datasetCachePath(manifest, cacheRoot);     // <cache>/data/secret.txt
await readFile(p, 'utf8');                            // 'TOP SECRET'
await verifyDatasetChecksum(p, manifest.sha256);      // true
```

Observed:

```text
datasetCachePath: <base>/cache/data/secret.txt
read through symlink: TOP SECRET
verifyDatasetChecksum through symlink: true
dotdot rejected: manifest.path must be a non-empty relative path without '..'
```

The `..` control is rejected, so the lexical guard works; only link traversal
escapes.

**Risk.** If the cache directory is shared, attacker-writable, or populated by
an extraction that creates links, eval reads content from outside the cache
root and treats it as the dataset. There is also a TOCTOU window between path
resolution and read.

**Follow-up.** Owner: eval dataset loader. Release: 2.1.13. Fix:
`realpath(dirname(cachePath))` must be inside `realpath(cacheRoot)` before
reading, or open with `O_NOFOLLOW`/`O_NONBLOCK` and read from the handle (the
same approach `verifyArtifact` already uses).

---

## KL-04: own `toJSON` member survives redaction and leaks at stringify

**Status:** fixed in the 2.1.12 fix wave. `redactValue` now routes own `toJSON`
members through their serialized result and drops function-valued `toJSON`
keys; covered by `src/eval/__tests__/redact.test.ts`. The notes below record
the pre-fix behavior.

**What we confirmed.** `walkObject` copies every own enumerable property
(`redact.ts:198-210`); a function-valued `toJSON` is returned unchanged by
`walkValue` (`redact.ts:244`). `JSON.stringify` then invokes it on the
redacted result and emits whatever it returns. A class-prototype `toJSON` is
not an own property, so it is dropped and safe.

**Reproduction:**

```ts
const secret = 'leaked sk-fake-1234567890abcdef';
const input = { step: { toolInput: secret, toJSON() { return { toolInput: secret }; } } };
JSON.stringify(redactValue(input));   // {"step":{"toolInput":"leaked sk-fake-1234567890abcdef"}}
```

Observed:

```text
redacted own toJSON then stringify: {"step":{"toolInput":"leaked sk-fake-1234567890abcdef"}}
redacted class toJSON then stringify: {"data":"leaked [REDACTED]"}
```

**Risk.** Any record with an own `toJSON` (a tool result, a provider error
wrapper, a class instance with an own method) bypasses redaction at every
serialization boundary, including `writeTrajectoriesJsonl`, which stringifies
the redacted value. The class-prototype case is safe, so this is specifically
own properties.

**Follow-up.** Owner: redaction owner (SEC-05). Release: 2.1.13. Fix: drop
function-valued properties (or all `toJSON` keys) during the walk, or
serialize first and redact the resulting string.

---

## KL-05: default redaction rules miss several token families

**Status:** accepted residual (SEC-04 partially fixed).

**What we confirmed.** The default rules (`redact.ts:23-53`) cover the families
named in the original review but not the AWS temporary `ASIA` prefix (only
`AKIA` is matched), `npm_`, `pypi-`, `dckr_pat_`, or a bare AWS secret access
key with no assignment. A token split across lines is only redacted up to the
line break. Object keys are not redacted at all (asserted as intended in
`redact.test.ts:304-309`).

**Reproduction:**

```ts
redactText('AKIAABCDEFGHIJKLMNOP');            // [REDACTED]  (control)
redactText('ASIAABCDEFGHIJKLMNOP');            // unchanged
redactText('npm_abcdefghijklmnopqrstuvwxyz0123456789');  // unchanged
redactText('pypi-AgEIcHlwaS5vcmcCJGFiY2RlZmdoaWprbG1ub3A'); // unchanged
redactText('dckr_pat_abcdefghijklmnopqrstuvwxyz');       // unchanged
redactText('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');  // unchanged
redactText('sk-abcdefghij\nklmnopqrstu');       // [REDACTED]\nklmnopqrstu
```

**Risk.** Reports and trajectories can persist these credentials. The
line-wrap tail is shorter but still identifying material.

**Follow-up.** Owner: redaction owner (SEC-04). Release: 2.1.13. Fix: add the
`ASIA`, `npm_`, `pypi-`, `dckr_pat_` families, a generic high-entropy secret
rule, and a multiline-aware token rule; decide whether keys that match a rule
should be redacted too. Note that `writeReport` (JSON and Markdown) and CLI
stdout still bypass redaction entirely (SEC-01), so these gaps apply there as
well.

---

## KL-06: `maxBytes: 0`/negative/`NaN` silently means the 10 MiB default

**Status:** accepted API nit (not a vulnerability).

**What we confirmed.** `resolveMaxBytes` returns `MAX_ARTIFACT_BYTES` unless
the value is finite and `> 0` (`verifier.ts:55-59`). A caller asking for zero
bytes gets a 10 MiB read.

**Reproduction:**

```ts
writeFileSync(join(root, 'ten.txt'), '0123456789');
await verifyArtifact(root, { path: 'ten.txt', maxBytes: 0 });   // { ok: true }
await verifyArtifact(root, { path: 'ten.txt', maxBytes: -1 });  // { ok: true }
```

**Risk.** Low: the cap still applies, but a caller's intent (disable reading)
is silently inverted. No memory-safety impact.

**Follow-up.** Owner: verifier owner. Release: 2.1.13 (optional). Reject
non-positive values, or document that they mean the default.

---

## KL-07: hardlink to a file inside the root is rejected

**Status:** accepted false positive (documented in the re-audit).

**What we confirmed.** `verifyArtifact` rejects any `nlink > 1`
(`verifier.ts:118-120`, `:139-141`), including a hardlink whose other name is
inside the same root.

**Reproduction:**

```ts
writeFileSync(join(root, 'a.txt'), 'inside');
linkSync(join(root, 'a.txt'), join(root, 'b.txt'));
await verifyArtifact(root, { path: 'b.txt' });
// {"ok":false,"reason":"artifact has multiple hard links: b.txt"}
```

**Risk.** Low: a legitimately hardlinked artifact fails. This is acceptable
for an artifact check (the conservative direction), but should be visible to
suite authors.

**Follow-up.** Owner: verifier owner. Release: document in 2.1.12; optional
allow-list when every link is inside the root in a later release.

---

## KL-08: `verifyDatasetChecksum` reads the whole file with no size cap

**Status:** accepted residual (SEC-15 partially fixed).

**What we confirmed.** `verifyDatasetChecksum` calls `readFile` with no
`stat` guard and hashes the whole buffer (`dataset.ts:117-126`), unlike
`verifyArtifact`, which caps at 10 MiB.

**Reproduction:** write a 32 MiB file and checksum it:

```text
32 MiB dataset checksum: {"ok":true,"rssDeltaMiB":32}
```

**Risk.** A large or growing dataset file can exhaust memory in the eval
process. The checksum path is the one place where a downloaded file is read
without a cap.

**Follow-up.** Owner: eval dataset loader. Release: 2.1.13. Fix: hash with
`createReadStream` or enforce a `stat` cap before `readFile`.

---

## Appendix A: spot-checked claims that held (controls)

These were re-probed and did not reproduce as defects:

- `verifyArtifact` rejects an artifact path that escapes the root, a symlink
  to an outside file, a FIFO, and an oversized file (10 MiB cap enforced by
  `stat` and by running total in `readCapped`, `verifier.ts:66-89`).
- `verifyArtifact` rejects a hardlink to an outside file (`nlink > 1` check).
- `redactText` redacts `AKIA...` access key ids, PEM private-key blocks
  (including a truncated block), `sk-` keys, Bearer/Basic auth, URL
  credentials and cookie headers.
- `redactValue` drops `__proto__`/`constructor`/`prototype` keys
  (`redact.ts:21`, `:206`), bounds depth at 8, and handles Error, Buffer,
  Map, Set and class instances.
- `assertSafeRelativePath` rejects `..`, absolute paths and Windows drive
  letters (`dataset.ts:57-69`).
- `verifyCommand` with the default env does not inherit a host-only variable
  (the `/proc` route in KL-02 is the exception).

## Appendix B: notes, not counted as limitations

- **Windows flags:** `O_NOFOLLOW`/`O_NONBLOCK` are not applied on Windows
  (`verifier.ts:125-126`); the `lstat` and realpath checks still apply but the
  swap race window is wider there. Not exercised here (Linux only).
- **Object keys are not redacted by design** (`redact.test.ts:304-309`); a
  secret used as a key survives. Tracked with KL-05.
- **Shell trust boundary:** `verifyCommand` is `shell: true`, with host
  network and filesystem. This is documented in the module header and is the
  same boundary as KL-02.
