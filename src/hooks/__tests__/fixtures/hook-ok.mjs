// Fixture lifecycle hook: records the stdin JSON payload to argv[2] and exits 0.
import { appendFileSync } from "node:fs";

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;

const out = process.argv[2];
if (out) {
  appendFileSync(out, `${input}\n`, "utf8");
}
process.exit(0);
