# Gateway and provider contract-test evidence

This guide keeps the six gateway and twelve provider evidence contracts that
were originally assessed as **`Partial`** discoverable. Historical review
aliases are not maintained in this public repository; the stable references
below are committed modules and directly runnable tests. No exact compatibility
with a hosted LLM gateway is implied.

The original module-evidence gaps were closed before this follow-up:

- [#618](https://github.com/Dirgha-AI/dirgha/pull/618) added direct tests for
  the six gateway audit/wire modules: ledger hashing, keys, locking, storage,
  Windows handle checks, and wire policy.
- [#608](https://github.com/Dirgha-AI/dirgha/pull/608) added direct tests for
  the twelve provider evidence rows, including static catalogue invariants,
  finish reasons, and configuration lookup; the new adapter-level assertions
  below are specific to Groq and Mistral.
- This follow-up records those source/test relationships and rechecks them on
  current `main`. It pins the existing Groq/Mistral thinking configurations,
  checks their `supportsThinking` capability lookup through the real provider
  adapters using vendor-prefixed model IDs, and directly exercises linked-path
  rejection in workspace audit storage.
  Existing test cases are not replaced by reduced coverage.

A passing test proves only the property stated by the test. It does not prove
live-provider compatibility, complete product parity, or that two provider
families share an inventory. Routing, model-ID normalization, authentication,
typed provider streams, and gateway tool enforcement remain boundaries of the
containing factory or proxy.

## Evidence contract

Every row has a directly runnable offline test. Across these tests:

- provider credentials are inert fixtures and outbound HTTP is mocked;
- provider capability lookup uses the actual adapter and its ID normalization,
  not only a duplicated catalogue constant;
- exact catalogue maps enumerate positive and negative members, so editing one
  entry cannot silently erase another member's classification;
- gateway tests use synthetic Ed25519 keys and throwaway workspaces, never a
  real user's signing key;
- audit storage rejects traversal and **every** linked path component,
  including the final component, rather than resolving it outside the root;
- Windows helper tests use synthetic handle-result objects and throwaway
  local files. They do not establish native Windows invocation behavior;
  native-only cases in the wider offline suite are platform-gated.

These tests make no 100% parity claim, certify live provider APIs, or update
a sidebar parity score. No branch-per-row workflow or status dot is asserted.

## Gateway evidence

| Contract | Implementation and directly executable evidence |
| --- | --- |
| Audited ledger chain | `audit/audit-chain.ts` — `__tests__/audit-chain.test.ts`: ledger v2 hashing, signed tips, high-water inspection, and malformed-ledger refusal. |
| Ed25519 key lifecycle | `audit/audit-keypair.ts` — `__tests__/audit-keypair.test.ts`: isolated synthetic keys, persistence, reuse, and seed validation. |
| Workspace audit lock | `audit/audit-lock.ts` — `__tests__/audit-lock.test.ts`: exclusivity, bounded waits, stale recovery, owner identity, and liveness. |
| Audit storage and path containment | `audit/audit-storage.ts` — `__tests__/audit-storage.test.ts`: traversal and linked-component refusal across every path position, identity persistence, and public-key edge cases. |
| Windows file-handle identity | `audit/audit-windows.ts` — `__tests__/audit-windows.test.ts`: read-flag selection, synthetic handle identities checked against throwaway files, identity-mismatch refusal, and platform-dependent symlink/directory rejection. |
| Gateway wire policy | `hardening/wire-policy.ts` and its proxy caller — `__tests__/wire-policy.test.ts`: route/credential selection, failure mapping, guard serialization, and event-injection policy. Proxy integration is additionally tested by `gateway-hardening2.test.ts` and `response-injection.test.ts`. |

Paths in this table are relative to [`src/gateway/`](../../src/gateway/).
Every protocol caller does not opt out of guard checks by supplying a
cryptographic policy or provider configuration: enforcement remains at the
gateway's boundary.

## Provider evidence

Static model catalogues and provider adapters are separate responsibilities.
The table records both where a catalogue exists and where the adapter consumes
it. Paths are relative to `src/providers/` and `src/providers/__tests__/`, as
indicated by the filenames.

| Provider contract | Directly executable evidence |
| --- | --- |
| Anthropic static catalogue | `anthropic-catalogue.test.ts`: model list, defaults, capabilities, pricing, and shared invariants; `anthropic.test.ts` separately exercises the provider stream. |
| Cerebras static catalogue | `cerebras-catalogue.test.ts`: models, defaults, limits, and thinking configuration. |
| Cohere static catalogue | `cohere-catalogue.test.ts`: models, defaults, limits, pricing, and shared invariants. |
| DeepSeek catalogue and typed stream | `deepseek.test.ts`: catalogue defaults, `supportsTools`, `supportsThinking`, normalized model IDs, and typed stream events with mocked HTTP. |
| Google/Gemini static catalogue | `gemini-catalogue.test.ts`: defaults, model modes, pricing, and shared invariants; `gemini.test.ts` separately exercises the provider stream. |
| Groq static catalogue | `groq-catalogue.test.ts`: exact all-model thinking modes, `thinkingParam` values, and **new** per-entry lookup through the real adapter using `groq/<id>`, including an unknown-model negative case. |
| Mistral static catalogue | `mistral-catalogue.test.ts`: exact all-model thinking modes, `thinkingParam` values, and **new** per-entry lookup through the real adapter using `mistral/<id>`, including an unknown-model negative case. |
| OpenAI static catalogue | `openai-catalogue.test.ts`: models, capability modes, limits, and defaults; `openai.test.ts` exercises the native stream and explicit configuration. |
| Perplexity static catalogue | `perplexity-catalogue.test.ts`: model defaults and per-model tool/reasoning modes; `extra-and-custom-providers.test.ts` exercises the actual adapter. |
| Together static catalogue | `together-catalogue.test.ts`: models, defaults, limits, and capabilities; `extra-and-custom-providers.test.ts` checks the adapter's retained vendor slug. |
| xAI static catalogue | `xai-catalogue.test.ts`: models, defaults, capability flags, and shared invariants; `extra-and-custom-providers.test.ts` checks normalized, vendor-prefixed lookup. |
| OpenRouter and routed provider-family compatibility | `openrouter-tools.test.ts` proves vendor-prefix retention, `:free` suffix handling, and reasoning detection. `nvidia.test.ts`, `index.test.ts`, and `dispatch.test.ts` exercise routed Kimi/Qwen implementations and configured construction. Generic IDs use the OpenRouter fallback; these are **not** universal Kimi/Qwen compatibility claims. |

Static suites run `catalogue-invariants.ts`. Aggregate registry coverage is in
`catalogues.test.ts`; the shared static-factory normalization and typed stream
contracts are in `define-openai-compat.test.ts` and `openai-compat.test.ts`.
`PROVIDER_CATALOGUES` contains one entry per **provider**, not a separate
catalogue per model family. Routed Qwen/Kimi entries do not make unrelated
providers or model IDs equivalent.

The catalogues are static, test-driven registries. They do not claim immutable
provider inventories or support arbitrary configuration edits. A live schema
change needs a separate schema review and fixture update. Never transmit a
modified upstream provider response merely to make a parity test pass.

## Reproduce

From the repository root, after installing the committed lockfile with `npm ci`:

```sh
# All gateway offline suites: direct contracts and proxy integration.
npx --no-install vitest run --dir src/gateway/__tests__ \
  --config vitest.offline.config.ts --maxWorkers=2

# The complete provider boundary, including the shared invariants.
npx --no-install vitest run src/providers/__tests__ --config vitest.offline.config.ts

# The repository's full offline floor: lab tests, src tests and launcher tests.
npm run test:offline
```

Tests are hermetic: each file gets a temporary home. Do not substitute a live
provider configuration of the same name. If the shared `/tmp` filesystem is
full, set `TMPDIR` to a new writable directory for the process. That preserves
sandbox isolation; it does not weaken path, signature, or parsing assertions.

See [ARCHITECTURE.md](ARCHITECTURE.md) for responsibility boundaries and
[VERIFICATION.md](VERIFICATION.md) for the gateway's verification record.
