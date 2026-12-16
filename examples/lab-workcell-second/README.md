# Second Workcell Image

A second, fully simulated workcell proving that one compiler and runtime serve a different instrument mix. It has two liquid handlers with different volume limits and one plate reader, all with distinct instrument IDs.

Nothing here contacts hardware or the network.

## Files

| File | Purpose |
| --- | --- |
| `workcell.json` | `dirgha.lab.workcell/1` with `prep-liquid-handler`, `reagent-dispenser`, and `reader-a`. |
| `protocol.json` | Six-step dual-dispense and read protocol for two samples. |
| `plan.json` | Multi-assay scheduling request for `dirgha lab schedule`. |

## Run

```bash
node bin/dirgha.mjs lab check examples/lab-workcell-second/workcell.json examples/lab-workcell-second/protocol.json
node bin/dirgha.mjs lab schedule examples/lab-workcell-second/workcell.json examples/lab-workcell-second/plan.json
npx vitest run --config vitest.offline.config.ts examples/lab-workcell-second/reference-pack.test.ts
```

The integration test also runs the shadow and supervised paths in code. Expected: six compiled actions, four simulated observations, passing assay QC, valid development evidence, and four non-overlapping reservations.

## Boundary

The example approval is not a production authorization. This workcell demonstrates contract integration, not scientific validity or hardware readiness.
