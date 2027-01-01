#!/usr/bin/env node
import { task } from "../lib/harness.mjs";

task("ENT-09", "provider_timeout_and_graceful_recovery", ["no_crash", "clear_error_state", "retry_succeeds"], async (t) => {
  const hang = await t.fake({ mode: "hang", hangMs: 1500 });
  t.writeProviders(hang.url);
  t.writeConfig();
  const run = await t.cli(["run", "hello", "--cwd", t.ws, "--mode", "yolo", "--provider-timeout-ms", "500", "--output-format", "json", "-m", "local/fake-model", "--no-mcp"], { timeoutMs: 45000 });
  let result = {};
  try { result = JSON.parse(run.stdout); } catch {}
  const crashed = /UnhandledPromiseRejection|Unhandled 'error' event|at Object\.<anonymous>|SyntaxError|TypeError:/.test(run.stderr + run.stdout);
  const message = String(result.error?.message ?? "");
  const clear = run.code === 3 && result.ok === false && result.status === "error" && /timeout|timed out/i.test(message) && !/check your internet connection/i.test(message);
  hang.stop();
  const echo = await t.fake({ mode: "echo" });
  t.writeProviders(echo.url);
  t.writeConfig();
  const retry = await t.cli(["run", "hello again", "--cwd", t.ws, "--mode", "yolo", "--output-format", "json", "-m", "local/fake-model", "--no-mcp"]);
  let retryResult = {};
  try { retryResult = JSON.parse(retry.stdout); } catch {}
  return {
    results: {
      no_crash: [run.code === 3 && result.ok === false && !crashed, `exit=${run.code} json_ok=${result.ok} crashed=${crashed} elapsed_ms=${run.durationMs}`],
      clear_error_state: [clear, `error.code=${result.error?.code ?? "(none)"} message=${message.slice(0, 140)}`],
      retry_succeeds: [retry.code === 0 && retryResult.ok === true && String(retryResult.text).includes("FAKEMODEL"), `retry exit=${retry.code} text=${String(retryResult.text).slice(0, 50)}`],
    },
    notes: ["--provider-timeout-ms is ignored by CustomProvider (src/providers/custom-provider.ts uses entry.timeoutMs ?? 90_000), so a hung local endpoint surfaces as a network error after the server closes"],
  };
});
