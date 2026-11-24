// The default config is the offline config: deterministic, serial, and with
// `*.e2e.test.ts` excluded. `npx vitest` and editor integrations must never
// reach the network; live probes belong to vitest.e2e.config.ts.
export { default } from "./vitest.offline.config";
