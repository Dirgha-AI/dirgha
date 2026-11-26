import { logActivityAsync } from "../../interceptor.js";

const cwd = process.argv[2];
const count = Number(process.argv[3]);
if (!cwd || !Number.isSafeInteger(count) || count < 1) throw new Error("Usage: audit-append.ts <cwd> <count>");
for (let i = 0; i < count; i++) {
  await logActivityAsync({ tool: "concurrent_append", action: "read", target: String(i), verdict: "ALLOW", reason: "concurrency test" }, cwd);
}
