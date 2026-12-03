# T-227: dtrack-rs macOS symlink test

**Date:** 2026-12-03
**Status:** already fixed before this verification. No code change in this commit.

## Failure

Publish/CI run `46870010306` failed at `crates/dtrack-rs/src/lib.rs:970` with
`DTRACK signing key unavailable: Not a directory (os error 20)`.

The test `external_signing_key_rejects_parent_symlink_substitution` built its
paths under the raw `$TMPDIR`. The loader walks every path component with
`O_NOFOLLOW`, so it rejected the path before the scenario under test ran. On
macOS `$TMPDIR` sits under `/var`, itself a symlink to `/private/var`, so the
test never exercised the substitution it was written for.

## Fix

`1f44a40` canonicalised the redirected key after writing it, matching what the
approved key and workspace already did:

```rust
let redirected_key = fs::canonicalize(&redirected_key).unwrap();
```

The test is guarded by `#[cfg(unix)]`, because it uses
`std::os::unix::fs::symlink`. Windows has its own
`external_signing_key_rejects_parent_junction_substitution` test for the
junction form.

## Verification

- The current test still canonicalises `redirected_key` before creating the
  symlink, so a symlinked `$TMPDIR` no longer short-circuits the assertion.
- `cargo test -p dtrack-rs` on Windows on 2026-12-03: 5 passed, 0 failed.
  The Unix symlink test is not compiled on Windows; the Windows junction
  substitution test passed.
- The macOS `/var -> /private/var` path cannot be exercised on Windows. The
  `cfg(unix)` guard is what keeps the test honest on both platforms.
