# Offline protocol pack example

`protocol-pack.json` is the stable example manifest path for SDK and package
integration. It embeds the reference thermostability protocol from
[`../lab-workcell/protocol.json`](../lab-workcell/protocol.json) and is designed
for the simulated workcell in
[`../lab-workcell/workcell.json`](../lab-workcell/workcell.json).

The pack is Apache-2.0 licensed and contains synthetic reference data. It is not
a validated scientific protocol and does not authorize hardware execution.

## Load, review, and bundle

From the repository root:

```ts
import {
  createProtocolPackSubmission,
  loadProtocolPack,
  reviewProtocolPack,
} from "@dirgha/lab-packs";

const manifest = loadProtocolPack("examples/lab-protocol-pack/protocol-pack.json");
const structuralReview = reviewProtocolPack(manifest);
const workcell = JSON.parse(await import("node:fs/promises").then(({ readFile }) =>
  readFile("examples/lab-workcell/workcell.json", "utf8")));
const bundle = createProtocolPackSubmission(manifest, { workcells: [workcell] });
```

Both review functions are deterministic and offline. A bundle with
`status: "ready-for-review"` has passed structural and requested compilation
checks; it has not been submitted anywhere.

Run the integration test:

```sh
npx vitest run --config vitest.offline.config.ts examples/lab-protocol-pack
```

See [`docs/lab/PROTOCOL-PACKS.md`](../../docs/lab/PROTOCOL-PACKS.md) for the full
manifest contract and safety boundaries.
