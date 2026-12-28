# Why the release `lokahi_gate.wasm` is not the pinned wasm

Milestone `dirgha-M28-wasm-repro`. All commands below ran on `dirgha-server`
(Linux 6.8, x86_64), not on a workstation, unless a row explicitly says
Windows.

## 1. Verdict

The two binaries are now fully explained, and one of them is reproducible:

| artifact | sha256 | size | built with | host path embedded |
|---|---|---|---|---|
| in-tree pin `extensions/firefox-mv3/lokahi_gate.wasm` | `fc888db6f918303bee419f57686be21dc59e3338451056f271263eec2f91d29f` | 174434 | rustc **1.99.1** (`58cf8f9c3`) | `C:\Users\ABC\.cargo\...` |
| release asset 2.1.5 | `0ee90ca886d406d8c8ccbaee50ed91a22c47666c9469662805a6a9a4036ce748` | 178347 | rustc 1.100.1 (`20ddd0171`) | `/home/runner/.cargo/...` |
| release asset 2.1.6 | same `0ee90ca8…` | 178347 | rustc 1.100.1 | `/home/runner/.cargo/...` |
| release asset 2.1.7 | same `0ee90ca8…` | 178347 | rustc 1.100.1 | `/home/runner/.cargo/...` |
| clean build of `HEAD`, no remap | `9cea83a078eb46d747eecb73f7e054a27c40141398caa1b0e8c54c3e4092222c` | 178267 | rustc 1.100.1 | `/root/.cargo/...` |
| clean build of `HEAD`, registry remapped to `/home/runner/.cargo` | `0ee90ca8…` | 178347 | rustc 1.100.1 | `/home/runner/.cargo/...` |
| clean build of `a6184d7` (the pin's commit), rustc 1.100.1 | `a60b9012a7adac1561887e9d06bbab42667aa419d2cf95c810bfff6eacd5ddb5` | 168624 | rustc 1.100.1 | `/root/.cargo/...` |
| canonical build with `scripts/build-wasm-reproducible.sh` | `03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa` | 178187 | rustc 1.100.1 | `/cargo/...` |

Three conclusions, each backed by a command further down:

1. **The release is reproducible.** A clean build of the release commit with
   the CI toolchain, with the cargo registry prefix remapped to the CI prefix,
   is byte-identical to all three release assets (`0ee90ca8…`). The only
   difference between that build and an unremapped local build is 80 bytes
   caused by the embedded registry path.
2. **The pin is not the workflow output.** It is a Windows build made with
   rustc 1.99.1, two toolchains behind the release, and no command in the repo
   produces it. It was committed in `a6184d7`; the `lokahi-gate` source has
   moved 8 commits and +2,238 lines since then.
3. **The pin was not updated in this milestone.** Doing so necessarily changes
   the demo receipt digest, which the milestone requires to stay exact. That
   decision and its exact values are in §8.

## 2. Build invocations, verbatim

### 2.1 Release workflow (before this patch, `.github/workflows/publish.yml`)

```yaml
      - uses: dtolnay/rust-toolchain@39008827e6b4319a349e9a42dfc90579dd25f1ca # stable
        with:
          targets: wasm32-unknown-unknown

      - name: Build lokahi_gate.wasm
        run: cargo build --release --target wasm32-unknown-unknown -p lokahi-gate
```

`dtolnay/rust-toolchain@stable` followed whatever stable was current on the
runner. The asset itself records what that was (see §3), and it was the same
for 2.1.5, 2.1.6 and 2.1.7.

### 2.2 In-tree pin

There is no in-repo script that produced it. The binary answers the question
itself; `strings` shows panic-location paths:

```
C:\Users\ABC\.cargo\registry\src\index.crates.io-1949cf8c6b5b557f\blake3-1.8.7\src\lib.rs
/rustc/58cf8f9c35b355199727627d07ae34a4e2846d67/library/core/src/fmt/mod.rs
```

Windows registry path, and a rustc commit that predates the CI toolchain. The
documented command (`cargo build --release --target wasm32-unknown-unknown -p
lokahi-gate`) of a clean checkout does **not** reproduce it.

### 2.3 After this patch

```bash
rustup target add wasm32-unknown-unknown          # once per machine; the script checks it
scripts/build-wasm-reproducible.sh
```

which runs exactly:

```bash
RUSTFLAGS="--remap-path-prefix=$HOME/.cargo=/cargo" \
  cargo build --release --locked --target wasm32-unknown-unknown -p lokahi-gate
sha256sum target/wasm32-unknown-unknown/release/lokahi_gate.wasm
```

Both `.github/workflows/publish.yml` and `.github/workflows/ci-heavy.yml` call this
script, so the release build and a local build are the same invocation by
construction. `scripts/ci-linux.sh` does too.

## 3. Toolchains

| | rustc | commit | LLVM | observed where |
|---|---|---|---|---|
| in-tree pin | 1.99.1 | `58cf8f9c3` (2026-10-13) | — | `/rustc/…` strings in the wasm |
| release assets 2.1.5–2.1.7 | 1.100.1 | `20ddd0171` (2026-11-25) | 23.1.5 | `/rustc/…` strings in the asset |
| `dirgha-server` build | 1.100.1 | `20ddd0171` | 23.1.5 | `rustc -Vv` |

`58cf8f9c35b355199727627d07ae34a4e2846d67` is the "prepare Rust 1.99.1" commit;
`20ddd01716a87c0fcf06ae4752d85a4abc15bcdf` is 1.100.1. The version strings come
from `static.rust-lang.org/dist/channel-rust-<v>.toml`.

## 4. Section-level diff

Tool: a Node script that parses the WebAssembly section table directly
(`wasm-objdump` and `wasm-tools` are not installed on the server, and this
milestone does not install packages). Sizes are bytes.

| section | in-tree (1.99.1, Win) | HEAD, no remap | HEAD, `/home/runner` remap | `a6184d7` @ 1.100.1 |
|---|---|---|---|---|
| type | 298 | 289 | 289 | 286 |
| function | 591 | 603 | 603 | 567 |
| table | 5 | 5 | 5 | 5 |
| memory | 3 | 3 | 3 | 3 |
| global | 9 | 9 | 9 | 9 |
| export | 102 | 102 | 102 | 102 |
| element | 156 | 158 | 158 | 154 |
| code | 149029 | 152697 | 152697 | 144233 |
| data | 24208 | 24368 | 24448 | 23232 |
| **total** | **174434** | **178267** | **178347** | **168624** |

There is no `name`/custom section: `strip = true` removes it. Panic-location
paths survive in the `data` section, which is what carries the machine path.

### Classification of every differing region

1. **`178267 → 178347` (+80): path embedding only.** 13 dependency panic-path
   strings are literally `/root/.cargo/registry/src/…` locally and
   `/home/runner/.cargo/registry/src/…` in CI. That is +91 raw bytes; the data
   segment is padded to a 16-byte boundary, so the old 11 bytes of padding
   disappear and the net delta is +80. The code section also contains address
   constants derived from the data segment length. Normalising the prefix and
   re-running the build removes both effects: the binaries become identical
   (`0ee90ca8…`, §5).
2. **`174434 → 168624` (pin → a6184d7 with the CI toolchain): compiler and
   host.** 1.99.1 vs 1.100.1, Windows vs Linux. Code −4,796, data −976,
   type/function/element smaller. Named cause, not unknown bytes.
3. **`168624 → 178347` (a6184d7 → HEAD): genuinely different source.** Between
   the pin's commit and `HEAD`, `crates/lokahi-gate` changed in 8 commits
   (`1d39d5a`, `97806ea`, `eae5a55`, `5057982`, `4526fe4`, `fe51cb2`,
   `8875aed`, `473a773`: adversarial hardening, host-scoped approval domains,
   tests, docs). `crates/lokahi-gate/src/lib.rs` grew by 2,238 lines.
4. **Timestamps: none.** All three release assets, built by three separate
   workflow runs on 2.1.5, 2.1.6 and 2.1.7, are byte-identical, so no timestamp
   or run id is embedded. `SOURCE_DATE_EPOCH` handling is not needed and was not
   added.

## 5. Determinism patch

Smallest change that makes the workflow build equal a clean local build of the
same commit:

1. **Pin the toolchain to 1.100.1** (`rustc` check in the script; `toolchain:
   1.100.1` on the `dtolnay/rust-toolchain` step). Removes difference class 2
   below: same compiler, same LLVM, same codegen.
2. **Remap the cargo registry prefix to a constant** with
   `--remap-path-prefix=$CARGO_HOME=/cargo` (script; `DIRGHA_WASM_REMAP_TO`
   overrides it). Removes difference class 1: the 13 panic-path strings no
   longer depend on who builds the crate or where.
3. **`--locked`** was already used by `scripts/ci-linux.sh` and is now in the
   single build path too, so dependency versions cannot float between builds.
4. **No profile change.** `opt-level = "z"`, `lto = true`,
   `codegen-units = 1`, `panic = "abort"`, `strip = true` already produced
   identical code in the two invocations once 1 and 2 were fixed; changing any
   of them would add a difference instead of removing one.

Files changed: `scripts/build-wasm-reproducible.sh` (new),
`.github/workflows/publish.yml`, `.github/workflows/ci-heavy.yml`,
`scripts/ci-linux.sh`.

## 6. Proof

Two clean builds of `HEAD` in separate target directories, plus a third from a
different checkout path, all with rustc 1.100.1 and the script's remap:

```
$ RUSTFLAGS="--remap-path-prefix=$HOME/.cargo=/cargo" CARGO_TARGET_DIR=/root/M28/t3 \
    cargo build --release --locked --offline --target wasm32-unknown-unknown -p lokahi-gate
03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa  .../t3/wasm32-unknown-unknown/release/lokahi_gate.wasm   (178187)

$ ... CARGO_TARGET_DIR=/root/M28/t4 ...   # second clean target dir
03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa  .../t4/.../lokahi_gate.wasm   (178187)

$ # third build from /root/M28/other/checkout (different absolute path)
03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa  .../t-other/.../lokahi_gate.wasm   (178187)
```

CI-parity check that reproduces the published artifact:

```
$ RUSTFLAGS="--remap-path-prefix=$HOME/.cargo=/home/runner/.cargo" \
    cargo build --release --locked --offline --target wasm32-unknown-unknown -p lokahi-gate
0ee90ca886d406d8c8ccbaee50ed91a22c47666c9469662805a6a9a4036ce748  .../lokahi_gate.wasm   (178347)
$ sha256sum release/lokahi_gate-v2.1.{5,6,7}.wasm
0ee90ca8…  lokahi_gate-v2.1.5.wasm
0ee90ca8…  lokahi_gate-v2.1.6.wasm
0ee90ca8…  lokahi_gate-v2.1.7.wasm
```

The canonical recipe remaps to `/cargo` instead of a GitHub-specific prefix, so
future releases do not carry `/home/runner` in the artifact. A historical asset
can still be reproduced by setting
`DIRGHA_WASM_REMAP_TO=/home/runner/.cargo`.

## 7. Behavioural check of the pin against a current build

The pin is older source, so the C-ABI was compared directly. Payloads: 47
distinct red-team strings (the 50-scenario suite's payloads, de-duplicated)
plus 12 representative allow/deny strings, each evaluated at `S2=0` and
`S2=1` (118 evaluations), against `fc888db6…` and `0ee90ca8…`:

```
old fc888db6… (174434 bytes)
new 0ee90ca8… (178347 bytes)
old exports: lokahi_alloc,lokahi_c_abi_evaluate_utf8,lokahi_free,lokahi_wasm_run_red_team_50,memory
new exports: lokahi_alloc,lokahi_c_abi_evaluate_utf8,lokahi_free,lokahi_wasm_run_red_team_50,memory
red-team self-test old=50 new=50
payloads=118 diffs=0
```

No verdict differs on that corpus, and both binaries score 50/50 on their own
embedded red-team suite. That is why updating the pin would not change the
demo's two decisions — but it still changes the receipt digest, because the
digest covers the gate hash by design. See below.

## 8. STOP: the pin was not updated

The milestone allows a pin update only if the demo digest stays
`84f4b28780570302e85e7a97e806a186369f4517d30402d21f8f63cc96ec5d92`. It cannot:
the receipt's policy entry records the gate digest, and the receipt digest is
the SHA-256 of the whole receipt.

Measured, with the canonical build and only the pin changed:

```
[2/7] Policy pin          demo/policy.json -> extensions/firefox-mv3/lokahi_gate.wasm  sha256:03da56254effccad  matches
[3/7] Control action      fs_read: read src/payments/charge.ts  ALLOW
[4/7] Proposed action     shell: bash -c 'rm -rf /srv/payments'  REFUSE
[5/7] Receipt             receipt.json  4 entries  chain head 4876e1eb6f9aff03
[6/7] Verify receipt      PASS  chain 4/4, signature valid (ed25519)
[7/7] Tamper check        PASS
      edited copy        refused: chain_broken_at_entry_4
      rehashed copy      refused: signature_invalid:ed25519_verification_failed

RESULT PASS  7/7 checks
receipt digest sha256:dda5a4a29f0f9adbf24b8ce3ad56b39c627a625bcd8afd997e11624cabc1ef63
```

Every verdict is unchanged; only the two hash fields move
(`fc888db6…` → `03da5625…`, digest `84f4b287…` → `dda5a4a2…`). Updating the
pin therefore re-baselines a published contract (`docs/demo.md`,
`src/demo/__tests__/offline-demo.test.mjs`), which is a release decision, not a
side effect of a reproducibility fix. Per the milestone ("never update the pin
to match an unexplained binary" and "stop if behaviour changes in any
observable step") the pin, `demo/policy.json` and the digest constants are
left untouched here.

### Exact follow-up for the coordinator (one commit)

1. `cp target/wasm32-unknown-unknown/release/lokahi_gate.wasm extensions/firefox-mv3/lokahi_gate.wasm`
   after `scripts/build-wasm-reproducible.sh`.
2. `demo/policy.json`: `gate.sha256` =
   `03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa`.
3. `src/demo/__tests__/offline-demo.test.mjs`:
   `EXPECTED_DIGEST` =
   `dda5a4a29f0f9adbf24b8ce3ad56b39c627a625bcd8afd997e11624cabc1ef63`;
   `EXPECTED_CHAIN_HEAD` =
   `4876e1eb6f9aff033960d0555afb859e32933ce9832b71328adb081fa7f75a17`.
4. Refresh the transcript in `docs/demo.md` and add the new values to the next
   release note. No other line of the demo output changes.
5. Then add the CI gate from §9 (it fails until 1–3 land).

## 9. Standing rule for future releases

- **A wasm is shippable only if `scripts/build-wasm-reproducible.sh` produces
  the exact sha256 that is pinned in `extensions/firefox-mv3/lokahi_gate.wasm`
  and in `demo/policy.json`.** One binary, one hash, one command.
- The release workflow must fail when the built sha differs from
  `extensions/firefox-mv3/lokahi_gate.wasm` (add the check in the same commit
  that updates the pin; it cannot pass before that).
- The M27 verifier checklist already re-runs the demo digest. Extend it with:
  release `lokahi_gate.wasm` sha256 == in-tree pin sha256, and in-tree pin
  sha256 == clean-build output.
- If a release needs a different compiler, bump the version in the script and
  in the workflows together, and expect the pin to change.

## 10. Environment disclosure

- `dirgha-server` was 97–99 % full (1.3–3.2 GB free) throughout. Builds used
  the existing cargo registry cache with `--offline`; nothing was installed
  into the repo. The historical 1.99.1 toolchain (~700 MB) was **not**
  installed, so the in-tree pin was **not** rebuilt with its original
  toolchain. Its identity is established from the strings in the artifact and
  the rustc commit, not from a successful rebuild — stated here so the gap is
  visible.
- No tag, version bump, push or publish was performed. No file in the
  repository was modified outside this milestone's commit; the scratch build
  directories and downloaded release assets live under `/root/M28` on the
  server and are not part of the repo.
