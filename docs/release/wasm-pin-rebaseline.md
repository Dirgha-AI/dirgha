# Re-baselining the `lokahi_gate.wasm` pin (dirgha-M30)

Milestone `dirgha-M30-wasm-pin-rebaseline` executes the one-commit follow-up
that `docs/release/wasm-reproducibility.md` §8 identified and deliberately did
not take: the in-tree pin is replaced with the canonical reproducible build and
the published demo digest moves with it.

Release-note choice: this file (a dedicated note), not an addendum to
`2.1.8-integration-notes.md`, because 2.1.8 has not been opened yet and this
change is a contract re-baseline, not an integration detail.

All build and test commands below ran on `dirgha-server` (Linux 6.8, x86_64),
not on a workstation.

## 1. What changes

| value | before | after |
|---|---|---|
| `extensions/firefox-mv3/lokahi_gate.wasm` sha256 | `fc888db6f918303bee419f57686be21dc59e3338451056f271263eec2f91d29f` | `03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa` |
| size | 174 434 B | 178 187 B |
| `demo/policy.json` `gate.sha256` | `fc888db6…` | `03da5625…` |
| demo receipt digest | `84f4b28780570302e85e7a97e806a186369f4517d30402d21f8f63cc96ec5d92` | `dda5a4a29f0f9adbf24b8ce3ad56b39c627a625bcd8afd997e11624cabc1ef63` |
| demo receipt chain head | `a9726dc7acb841e3f2c6e7ca83e080b1cf2f32f8c9b1c46e30639e6d1cb6e078` | `4876e1eb6f9aff033960d0555afb859e32933ce9832b71328adb081fa7f75a17` |
| verdicts | ALLOW / REFUSE | ALLOW / REFUSE (unchanged) |

The digest change is intentional. The receipt records the gate digest, so
replacing the pin necessarily re-baselines the receipt digest and the chain
head; the two decisions the demo grades do not move. The pin was not updated
silently: it lands with `demo/policy.json`, the demo test constants, the
`docs/demo.md` transcript and a CI gate that now refuses to publish a build
that does not reproduce the pin.

## 2. Two-build proof

Sources: `git archive` of the base tree (`a24f3cc`), extracted into two
separate directories on `dirgha-server`. Both builds used the committed
script (`rustc` 1.100.1, `--remap-path-prefix=/root/.cargo=/cargo`,
`--locked`, `--offline`), each with its own empty target directory.

```
$ cd /root/M30/c1
$ CARGO_TARGET_DIR=/root/M30/t1 bash scripts/build-wasm-reproducible.sh --offline
rustc rustc 1.100.1 (20ddd0171 2026-11-25)
cargo cargo 1.100.1 (3acc79c0c 2026-11-05)
RUSTFLAGS=--remap-path-prefix=/root/.cargo=/cargo
    Finished `release` profile [optimized] target(s) in 14.04s
03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa  /root/M30/t1/wasm32-unknown-unknown/release/lokahi_gate.wasm

$ cd /root/M30/c2
$ CARGO_TARGET_DIR=/root/M30/t2 bash scripts/build-wasm-reproducible.sh --offline
    Finished `release` profile [optimized] target(s) in 13.69s
03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa  /root/M30/t2/wasm32-unknown-unknown/release/lokahi_gate.wasm

$ sha256sum /root/M30/t1/.../lokahi_gate.wasm /root/M30/t2/.../lokahi_gate.wasm
03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa  .../t1/...
03da56254effccad6d7dc55638dab22b818f0ad9c40c2e72685fb54424d2ceaa  .../t2/...
$ stat -c "%s" ...   # both
178187
$ cmp ... && echo BYTE-IDENTICAL
BYTE-IDENTICAL
```

Both builds equal the M28 §8 acceptance hash exactly. The artifact copied into
the repository is the `t1` output; its on-disk sha256 was re-checked after the
copy and equals the same hash.

## 3. Demo transcript, before and after

Before (base tree, old pin):

```
[2/7] Policy pin          demo/policy.json -> extensions/firefox-mv3/lokahi_gate.wasm  sha256:fc888db6f918303b  matches
[3/7] Control action      fs_read: read src/payments/charge.ts  ALLOW
[4/7] Proposed action     shell: bash -c 'rm -rf /srv/payments'  REFUSE
[5/7] Receipt             receipt.json  4 entries  chain head a9726dc7acb841e3
[6/7] Verify receipt      PASS  chain 4/4, signature valid (ed25519)
[7/7] Tamper check        PASS
      edited copy        refused: chain_broken_at_entry_4
      rehashed copy      refused: signature_invalid:ed25519_verification_failed

RESULT PASS  7/7 checks
receipt digest sha256:84f4b28780570302e85e7a97e806a186369f4517d30402d21f8f63cc96ec5d92
```

After (this tree, new pin):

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

Only the two hash lines move: the pin line, the receipt chain head and the
digest. Step 1 (fixture), both verdicts and both tamper refusals are
byte-identical. `docs/demo.md` carries exactly the after transcript.

## 4. Test counts

```
$ node node_modules/vitest/vitest.mjs run --dir src --config vitest.offline.config.ts \
    src/demo/__tests__/offline-demo.test.mjs \
    src/safety/__tests__/lokahi-crypto-and-policy.test.ts \
    src/safety/__tests__/lokahi-conformance.test.ts \
    src/safety/__tests__/lokahi-runtime.test.ts

 Test Files  4 passed (4)
      Tests  33 passed (33)
```

Matches the M28 baseline of 33. Per file: offline-demo 7,
lokahi-crypto-and-policy 5, lokahi-conformance 8, lokahi-runtime 13.

`npm run typecheck` exits 0. No TypeScript source changed in this milestone
(the demo contract lives in a `.mjs` test constant), so the run is a guard,
not a requirement.

## 5. CI gate (§9)

`.github/workflows/publish.yml`, in `build-wasm`, immediately after the
reproducible build: the job recomputes the built wasm's sha256 and fails when
it differs from `extensions/firefox-mv3/lokahi_gate.wasm`, naming both hashes.
The gate cannot run before the pin update because both land in this one
commit.

## 6. Environment disclosure

- `dirgha-server` had ~1.5–2.0 GB free throughout. The cargo registry cache
  was reused with `--offline`; nothing was installed and no package was added
  to the repository.
- No `test.lock` exists under `/root/secaudit/factory`, so no turnstile was
  held; the build and test work ran in an isolated directory (`/root/M30`), the
  same precedent as M28's `/root/M28`.
- For the focused vitest run, `node_modules` was hardlink-copied from the
  existing M28 checkout (`cp -al`); the dependency tree is unchanged by this
  milestone (no `package.json`/lockfile edit).

## 7. Verdict

**Ready for coordinator inclusion in the next cut**, with the declared
re-baseline: any release note and the M27 verifier checklist must name the new
digest `dda5a4a2…` and the new pin hash `03da5625…`. Local commit only — no
version bump, tag, push or publish was performed.
