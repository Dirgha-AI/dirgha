// Fixture lifecycle hook: records payload (if argv[2] given), writes stderr, exits 7.
import { appendFileSync } from "node:fs";

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;

const out = process.argv[2];
if (out) {
  appendFileSync(out, `${input}\n`, "utf8");
}
process.stderr.write("fixture hook failure boom\n");
process.exit(7);
