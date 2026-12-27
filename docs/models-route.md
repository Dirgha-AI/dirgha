# Model routing

`dirgha models route` is a deterministic router over the provider catalogues.
It ranks the models for a task and a budget, filters out the ones that cannot
do the job, and explains the choice. It is pure: it reads the catalogues and
the environment (for `--configured-only`) and never calls a provider or writes
config, so the same request always returns the same model.

```bash
dirgha models route --task code --budget balanced
dirgha models route --task vision --needs tools --configured-only --json
dirgha models route --task long-context --max-input-price 5 --limit 3
```

## Options

| Flag | Meaning |
| --- | --- |
| `--task <kind>` | `code` (default), `review`, `plan`, `chat`, `vision`, `long-context` or `tools`. |
| `--budget <name>` | `cheap`, `balanced` (default) or `best`: how the score weighs capability, context and cost. |
| `--needs <list>` | Extra hard requirements, comma-separated: `tools`, `vision`, `thinking`, `long-context`. |
| `--max-input-price <n>` | Reject models priced above `n` USD per million input tokens. |
| `--max-output-price <n>` | Reject models priced above `n` USD per million output tokens. |
| `--provider <id>` | Only consider one provider. |
| `--configured-only` | Only providers whose key environment variable is set (or that need no key). `--configured-only=false` turns it off. |
| `--limit <n>` | Ranked candidates to print (1–50, default 5; a larger value is a usage error). |
| `--json` | Print the decision in the CLI JSON envelope (`{ "ok": true, "data": ... }`). |

## How the choice is made

1. **Hard requirements filter the list.** `code`, `review`, `plan` and `tools`
   require tool calling; `vision` requires vision; `long-context` requires a
   context window of at least 200,000 tokens; `--needs` adds any of the four.
   Deprecated catalogue entries are never candidates, even when the price
   table still carries a row for the same id. Price caps (which also reject
   models whose price is unknown), `--provider` and `--configured-only` are
   hard filters too. Every rejected model is listed with its reason.
2. **Each survivor is scored 0–1 on three axes.**
   - *capability*: 0.80 base; +0.10 for a thinking model and +0.05 for a
     `flagship` tag on `code`/`review`/`plan`; +0.10 for a `fast` tag on `chat`.
   - *context*: `min(1, contextWindow / 200000)`.
   - *cost*: `1 / (1 + inputPerM + outputPerM)` — free models score 1. A
     model with no price in its catalogue entry or the price table is not
     treated as free: it scores 0.5 (neutral), is labelled `price unknown`,
     and is rejected when a price cap is set. The same holds for a price
     table row marked `estimated: true` whose price is 0/0: an estimate with
     no number behind it is unknown, not free. Rows priced 0/0 without
     `estimated` are genuine free tiers (for example NVIDIA NIM serverless
     endpoints, which the price table records as free) and score 1.
3. **The budget sets the weights.**

   | Budget | capability | context | cost |
   | --- | --- | --- | --- |
   | `cheap` | 0.35 | 0.15 | 0.50 |
   | `balanced` | 0.45 | 0.25 | 0.30 |
   | `best` | 0.60 | 0.30 | 0.10 |

4. **Ties break on price, then model id**, so the ranking is stable.

Candidates come from the provider catalogues plus any price-table row that is
not already in a catalogue. A price-table-only row takes its context window
from `contextWindowFor` (the row override, the context-window map, the
models.dev cache, then the 64,000-token default), supports tools unless the
row sets `supportsTools: false` (the provider preset convention), claims
vision only when the row sets `supportsVision: true`, and claims thinking only
when it sets `supportsThinking: true`.

The decision is `{ task, budget, needs, chosen, ranked, rejected, reason }`;
each ranked entry carries its `score`, `breakdown` (`capability`, `context`,
`cost`), prices, context window, capability flags, configuration state and the
`reasons` that fed the score. The command exits `0` with a chosen model, `1`
when no candidate meets the requirements, and `2` on a usage error.

With `--json` the decision is wrapped in the CLI JSON envelope
(`{ "ok": true, "data": ... }`). A no-match decision still exits `1` with
`ok: true` and `data.chosen: null`, because the request was valid and the
router answered it; a usage error exits `2` with
`{ "ok": false, "error": { "code": "INVALID_ARGUMENT", "message": ..., "hint": ... } }`
on stdout instead of the plain-text usage block.

## Text output

```
route: task=code budget=cheap
needs: tools
chosen: <model> (<provider>)  score 0.662  $0.15/$0.60 per M  ctx 128,000  tools=yes vision=no thinking=no  configured
  breakdown: capability 0.80  context 0.64  cost 0.57
  reasons: tools; $0.15/$0.60 per M; provider configured
ranked:
  1. <model> (<provider>)  score 0.662  $0.15/$0.60 per M
  ...
rejected: 2 model(s)
  - <model> (<provider>): missing tools
```

## Library

`src/intelligence/model-router.ts` exports `routeModel(request, candidates?)`,
`catalogueCandidates(env?, catalogues?, prices?)`, `taskRequirements(task, needs?)`,
`renderRouteDecision(decision)`, the `ROUTE_TASKS`, `ROUTE_BUDGETS` and
`ROUTE_NEEDS` lists, `LONG_CONTEXT_TOKENS` and `MAX_ROUTE_LIMIT`. The catalogue
aggregate lives in `src/providers/catalogues.ts` (`PROVIDER_CATALOGUES`,
`PROVIDER_ENV`, `PROVIDER_ENV_FALLBACKS`, `isProviderConfigured`), shared with
the `/models` picker and `dirgha models list`/`info`. `isProviderConfigured`
returns false for a provider that is not in `PROVIDER_ENV`, accepts the
fallback variables in `PROVIDER_ENV_FALLBACKS` (for example `GLM_API_KEY` for
`zai`), and treats an empty variable name as keyless (`ollama`, `llamacpp`).
