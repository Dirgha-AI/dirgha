# O121 dirgha-M37 — desktop science inspector slice

Milestone: `dirgha-M37-desktop-science-capability`
Branch: `mlai/dirgha-M37-desktop-science-capability` (base `60f46a8`, M33)
Status: local commit only — **nothing pushed, tagged or published.**
No version bump.

## 1. Capability decision: narrow first-party commands, not a plugin-fs scope

The commodity candidate is `tauri-plugin-fs` v2 (upstream, MIT/Apache-2.0,
maintained as part of Tauri). It passes the license, maintenance and fit
questions, and its runtime scope **can** be pinned to the user-picked folder
(`FsExt::allow_directory`). That means "an arbitrary root" is not by itself a
reason to refuse it.

It is still the wrong shape for this contract, for two reasons:

1. **fs scope cannot express "fixed filenames only".** Once a read permission
   covers the picked root, the webview may read `attempts/`, `evidence/`,
   `paper/` or any other file under it. The science inspector contract
   (`inspector.py:safe_run` in the standalone science-kit, and
   `docs/DESKTOP-INSPECTOR.md`) is stricter: every path stays under the picked
   root **and** only `manifest.json`, `receipt.json`, `events.jsonl` are ever
   opened. A whole-root read grant is broader than the design contract.
2. **It widens the webview's capability surface for a read-mostly page.** The
   panel needs three fixed reads and one allowlisted verify call. Shipping
   `fs:*` permissions plus a mutable scope buys a general filesystem API the
   page has no use for.

`POLICY.md` classifies the gate/control-plane glue as ours to build. The
confinement below is exactly that glue: small, testable, and narrower than the
commodity. **No new dependency, no `fs:*` permission, no capability change.**
If a later milestone needs general file browsing, that is a separate decision
to adopt plugin-fs there; it should not retroactively widen this inspector.

## 2. Confinement design vs `safe_run`

| `safe_run` rule | Desktop implementation (`science_runs.rs`) |
|---|---|
| canonicalize the picked root once | `canonical_root()` canonicalizes once per command |
| every resolved path stays under the root | every candidate is canonicalized and checked with component-aware `starts_with` (`/root-evil` cannot pass as a child of `/root`) |
| symlink escape is refused | canonicalization resolves the link; outside → `SCIENCE_PATH_ESCAPE` |
| fixed filenames only | `RunFile::ALL` is the only filename surface; no command parameter carries a name |
| fixed depth | list walks exactly `<root>/<task>/<run>/receipt.json`, two directory levels, no recursion |
| named refusals | `SCIENCE_*` codes below; a malformed receipt is one named row, not a failed list |

Task and run ids are single path components: 1–128 characters of
`A-Z a-z 0-9 . _ - +`, not `.`/`..`, not dot-prefixed. Anything with a
separator, NUL, drive colon, or traversal is `SCIENCE_INVALID_COMPONENT`.

List policy: a directory without `receipt.json` is not a run and is skipped
(the kit writes the receipt last); a receipt that is invalid JSON becomes a row
with `error: "SCIENCE_MALFORMED_JSON"`; a symlinked task or run that leaves the
root becomes a row with `error: "SCIENCE_PATH_ESCAPE"` (task rows carry
`run: ""` because the run names are outside the root and are not listed).

Detail policy: `manifest.json`, `receipt.json` and `events.jsonl` are required;
events are parsed per line, capped at 50,000 events and 1 MiB per line, and
returned in `seq` order. Missing files are `SCIENCE_FILE_MISSING`; bad JSON is
`SCIENCE_MALFORMED_JSON`.

Error codes (values, not panics): `SCIENCE_INVALID_ROOT`,
`SCIENCE_ROOT_NOT_FOUND`, `SCIENCE_INVALID_COMPONENT`, `SCIENCE_PATH_ESCAPE`,
`SCIENCE_RUN_NOT_FOUND`, `SCIENCE_FILE_MISSING`, `SCIENCE_MALFORMED_JSON`,
`SCIENCE_READ_FAILED`, `SCIENCE_RUN_TOO_LARGE`, `SCIENCE_CLI_BAD_ARGV`,
`SCIENCE_CLI_NOT_FOUND`, `SCIENCE_CLI_FAILED`. The TS transport adds
`SCIENCE_DESKTOP_ONLY`, `SCIENCE_MALFORMED_OUTPUT`, `SCIENCE_CLI_EXITED`.

## 3. Verify runner and argv allowlist

The runner is a sibling command (`science_cli { root, argv }`) with its own
validator. `agent_cli`'s `validate_argv` is untouched and pinned by a test;
both call the same `spawn_cli` mechanics extracted from `agent_mailbox.rs`
(argv array, `Command::arg` per element, no shell; `.output()` exactly as the
existing runner, which has no timeout/output cap — none was invented here).

`root` is passed separately so the Rust side can confine the verify target; the
webview never supplies a filename.

| argv | effect |
|---|---|
| `["science","verify","<absolute run under root>"]` | allowed; target canonicalized and required under root |
| `["science","problems","list"]` | allowed (read-only registry listing) |
| `["science","verify","../../etc"]` | **refused** `SCIENCE_CLI_BAD_ARGV` at validation, before any spawn (relative path) |
| `["science","run", …]` | **refused** `SCIENCE_CLI_BAD_ARGV` — executes a sealed evaluator, CLI only |
| `["science","init" \| "pack" \| "paper" \| "import-robin" …]` | refused `SCIENCE_CLI_BAD_ARGV` |
| `["science","problems","board" \| "sign" …]` | refused `SCIENCE_CLI_BAD_ARGV` |
| any `--key-file` / `--pub-key-file` / extra argument | refused `SCIENCE_CLI_BAD_ARGV` |
| `argv[0] != "science"` | refused `SCIENCE_CLI_BAD_ARGV` |
| absolute verify target outside root | refused `SCIENCE_PATH_ESCAPE` |
| absolute verify target that does not exist | `SCIENCE_RUN_NOT_FOUND` |

## 4. Desktop UI

New `science` destination and lazy page under `desktop/src/features/science/`:

- **Picker-required root.** The folder comes from `@tauri-apps/plugin-dialog`;
  there is no default path. The empty state says the folder must be chosen.
- **Runs list.** `task / run`, scheme, short head, and a badge whose text is
  `Unknown` until an actual verify result exists (`Verified` / `Verification
  failed` afterwards). Malformed/escaped rows show their named code.
- **Detail.** Manifest pinned hashes, receipt scheme/head/last_seq/issued/
  signature presence, last `budget` event payload, and the event timeline in
  `seq` order. Payloads are React text (no `dangerouslySetInnerHTML`).
- **Verify.** Invokes `science verify <run>` through the runner and renders
  the CLI report verbatim: verdict text, head hash, every named error in a
  `<code>` element, and a named bridge refusal (`SCIENCE_PATH_ESCAPE: …`) when
  the call itself is refused. Never colour alone.
- **No fake evidence viewer.** The detail pane says the evidence viewer is not
  in this slice; nothing is rendered for it.

## 5. Verification (dirgha-server, fresh archive, exact commit tree)

Fresh tree: `git archive HEAD` → `/root/dirgha-test/m37-verify` (no `.git`, no
local edits; `node_modules` symlinked to the existing base install for the
offline suite, the M35 precedent). Rust target on `/dev/shm/m37-target`
because the server root filesystem was at 99% during the run; the target was
discarded from `/root`. Environment-only setup: `mkdir -p
desktop/build/sidecar/dist/deepcode-app-server` because `tauri-build` asserts
the bundled sidecar resource path exists and `git archive` carries no build
outputs (same class of placeholder as earlier milestones; no source change).

Host: Linux 6.8.0-151-generic x86_64 · Node v22.23.5 · npm 10.9.9 ·
vitest 5.1.2 · rustc/cargo 1.100.1.

### Desktop

```
$ cd desktop && npm run typecheck
> tsc --noEmit
DESKTOP_TYPECHECK_EXIT:0

$ npm test
 Test Files  81 passed (81)
      Tests  609 passed (609)
DESKTOP_TEST_EXIT:0
```

M35 baseline (cited, not re-run): **79 files / 588 tests**. Final **81 / 609**,
i.e. +2 files / +21 tests:

| new test file | tests |
|---|---|
| `src/features/science/scienceTransport.test.ts` | 14 |
| `src/features/science/SciencePanelPage.test.tsx` | 7 |

### Rust (desktop crate)

```
$ cd desktop/src-tauri
$ CARGO_TARGET_DIR=/dev/shm/m37-target CARGO_PROFILE_{DEV,TEST}_DEBUG=0 \
    CARGO_INCREMENTAL=0 cargo test --offline --lib -- --test-threads=1
running 16 tests
...
test result: ok. 16 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
CARGO_TEST_EXIT:0
```

Existing test functions in the same tree (counted): 5 (`sidecar` 3,
`diagnostics` 2). Final 16 = **+11**: `science_runs` 10 (confinement, fixed
allowlist, symlink escape, malformed JSON, missing file, argv table) and
`agent_mailbox` 1 (agent argv behaviour unchanged).

### Root (diff-empty areas, still run)

```
$ npm run typecheck  → ROOT_TYPECHECK_EXIT:0
$ npm run lint       → ROOT_LINT_EXIT:0

$ npx vitest run --dir src --config vitest.offline.config.ts \
    src/__tests__/agent-mailbox.test.ts src/__tests__/fleet-dag-ask.test.ts \
    src/__tests__/fleet-dag.test.ts src/__tests__/agent-a2a.test.ts
 Test Files  4 passed (4)
      Tests  40 passed (40)          # mailbox 11 / dag-ask 5 / dag 4 / a2a 20

$ node bin/dirgha.mjs demo
[2/7] Policy pin  sha256:03da56254effccad  matches
[6/7] Verify receipt  PASS  chain 4/4, signature valid (ed25519)
[7/7] Tamper check  PASS
RESULT PASS  7/7 checks
receipt digest sha256:dda5a4a29f0f9adbf24b8ce3ad56b39c627a625bcd8afd997e11624cabc1ef63
```

## 6. Diff surface

Code surface (`git diff --stat 60f46a8 HEAD -- desktop/`):

```
 desktop/src-tauri/src/agent_mailbox.rs             |  39 +-
 desktop/src-tauri/src/lib.rs                       |  57 ++
 desktop/src-tauri/src/science_runs.rs              | 831 +++++++++
 desktop/src/app/useDesktopUi.ts                    |   1 +
 .../features/management/ManagementWorkspace.tsx    |   4 +
 desktop/src/features/navigation/DesktopSidebar.tsx |   9 +
 desktop/src/features/science/SciencePanel.module.css        |  71 +
 desktop/src/features/science/SciencePanelPage.test.tsx      | 252 +
 desktop/src/features/science/SciencePanelPage.tsx           | 641 +
 desktop/src/features/science/scienceTransport.test.ts       | 265 +
 desktop/src/features/science/scienceTransport.ts           | 386 +
 11 files changed, 2554 insertions(+), 2 deletions(-)
```

`git diff --name-only 60f46a8 HEAD` lists those 11 `desktop/` paths plus this
note (`docs/release/desktop-science-inspector-m37.md`) — nothing else.
**0 paths** in `packages/`, `src/cli`, `.github`/workflows, or the wasm pin.
**Capabilities diff is empty** (`git diff 60f46a8 HEAD --
desktop/src-tauri/capabilities` prints nothing). App commands registered with
`generate_handler!` need no ACL entry; no new permission was added.

## 7. Limitations

- No evidence viewer (deferred; stated in-panel, not faked).
- No persisted root and no default root: the user picks the folder each session.
- No filesystem watch: the list refreshes on demand.
- Read-only: no run/init/pack/paper/import-robin, no writes, no key handling.
- Local machine only. The page makes no claim about a remote host or a
  Codex-style host bridge; it reads the local folder named by the picker.
- One environment workaround, disclosed above (empty sidecar resource
  directory for `tauri-build`); it is not part of the diff.

## 8. Ready / not ready

Ready to sequence after M34/M36: the change is a pure `desktop/` Rust+TS slice
plus this note, with no `packages/`, `src/cli`, workflow, pin or dependency
edits, so it does not contend with those merges. Not ready for release by
itself: no evidence viewer, no root persistence, no live refresh.

Not run: `npm run test:pack`, `npm run test:e2e`, root build, cargo build of the
desktop binary, any push/tag/publish. No baseline failure was observed; the
two failures seen during development were this milestone's own test bugs and
were fixed before the final run.
