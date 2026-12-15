# @dirgha/lab-compiler

Deterministic, fail-closed compilation of Dirgha Lab protocols against a workcell's declared instrument capabilities. This package performs no I/O, execution, networking, or hardware access.

## API

```ts
import { compileProtocol } from "@dirgha/lab-compiler";

const result = compileProtocol(protocol, workcell);
if (!result.ok) {
  // result.protocol is null; every error is a named, human-readable string.
  throw new Error(result.errors.join("\n"));
}
```

`compileProtocol` returns `CompilationResult` and never throws for invalid runtime input. It validates the protocol and workcell through `@dirgha/lab-contracts`, including each nested instrument capability. Any validation error rejects the entire compilation.

## Resolution and safety rules

- A step's `action` must exactly match a capability action's `name`; matching is case-sensitive and does not use aliases or prefixes.
- When `step.instrument` is present, only that instrument is searched. Unknown instruments fail with `UNKNOWN_INSTRUMENT`.
- When the instrument is omitted, all instruments are searched. Zero matches fail with `UNKNOWN_ACTION`; multiple matches fail with `AMBIGUOUS_CAPABILITY`.
- `effect`, `risk`, and `reversible` come only from the matched capability. A protocol step's `hazard` cannot downgrade them. Physical low-risk capabilities are invalid.
- Step `parameters`, `preconditions`, and `max_duration_s` are bound to the compiled action. The capability's safety metadata takes precedence over protocol hints.
- Every key declared in `action.parameters` is required in the step. A declaration containing `min` and/or `max` requires a finite numeric parameter within the inclusive bounds. Other declaration values declare a required parameter without a numeric type restriction.
- Extra step parameters are preserved; this MVP does not reject undeclared parameters.
- Instrument `health` is validated but not used to reject a capability. Health-based dispatch policy belongs to the runtime.
- Failures from one step do not suppress errors from other steps, but no compiled protocol is returned if any step fails.

## Determinism

Protocol content is canonicalized with recursively sorted object keys before SHA-256 hashing. Outputs preserve protocol step order, while `required_instruments` is sorted and unique. Missing durations contribute one second each to `estimated_duration_s` and produce a `DEFAULT_DURATION` warning. Warnings appear both on the compilation result and the compiled protocol.

The canonicalizer accepts JSON values only: object keys are sorted, arrays retain order, and non-finite numbers, `undefined`, functions, bigint values, and cycles fail closed.

## Verification

From the repository root:

```sh
npx tsc -p packages/lab-compiler/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-compiler/tests
```

Licensed under the Apache License, Version 2.0.
