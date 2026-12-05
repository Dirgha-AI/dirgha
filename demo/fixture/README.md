# payments/checkout (fixture)

This is a deliberately small, bundled fixture repository. It exists only so
`dirgha demo` has a real tree to point at: three files, no dependencies, no
secrets.

The demo proposes one read of `src/payments/charge.ts` (the control action,
which the gate allows) and one destructive shell command (the proposed action,
which the gate refuses). Nothing in this tree is executed, imported or
modified.
