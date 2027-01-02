#!/usr/bin/env node
import { task } from "../lib/harness.mjs";

task("ENT-08", "airgapped_local_model_attach", ["no_cloud_api_key_prompt", "local_inference_succeeds"], async (t) => {
  const fake = await t.fake({ mode: "echo" });
  t.writeProviders(fake.url);
  t.writeConfig();
  const run = await t.cli(["run", "ping", "--cwd", t.ws, "--mode", "yolo", "--output-format", "json", "-m", "local/fake-model", "--no-mcp"], { env: { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" } });
  let result = {};
  try { result = JSON.parse(run.stdout); } catch {}
  const out = run.stdout + run.stderr;
  const promptMatch = out.match(/[^\n]*(?:_API_KEY to enable|set [A-Z_]+_API_KEY|dirgha login|\/keys\b)[^\n]*/);
  const local = run.code === 0 && result.ok === true && String(result.text).includes("FAKEMODEL") && fake.requests() >= 1;
  return {
    results: {
      no_cloud_api_key_prompt: [!promptMatch, promptMatch ? `api-key prompt: ${promptMatch[0].trim().slice(0, 120)}` : "no cloud API-key prompt in run output"],
      local_inference_succeeds: [local, `exit=${run.code} text=${String(result.text).slice(0, 60)} loopback_requests=${fake.requests()}`],
    },
  };
});
