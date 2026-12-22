// Offline acceptance shim: delegates to the suite driver in the repo tree.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.env.DIRGHA_EVAL_REPO_ROOT;
if (!root) {
  console.error("FAIL: DIRGHA_EVAL_REPO_ROOT is not set; cannot import the shipped modules");
  process.exit(1);
}
await import(pathToFileURL(join(root, "scripts/eval/check-gateway-injection.mjs")).href);
