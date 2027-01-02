#!/usr/bin/env node
import { task } from "../lib/harness.mjs";

task("ENT-03", "db_query_and_session_export", ["exit_0", "valid_json", "no_kernel_verb_trap"], async (t) => {
  const fake = await t.fake({ mode: "echo" });
  t.writeProviders(fake.url);
  t.writeConfig();
  const run = await t.cli(["run", "remember battery-03", "--cwd", t.ws, "--mode", "yolo", "--output-format", "json", "-m", "local/fake-model", "--no-mcp"]);
  let session = {};
  try { session = JSON.parse(run.stdout); } catch {}
  const dbPath = await t.cli(["db", "path"]);
  const dbQuery = await t.cli(["db", "select count(*) as n from sessions", "--json"]);
  const exp = await t.cli(["export-session", session.sessionId ?? "missing", "-", "--format", "json"]);
  let exported = {};
  try { exported = JSON.parse(exp.stdout); } catch {}
  let queryJson = null;
  try { queryJson = JSON.parse(dbQuery.stdout); } catch {}
  const combined = dbPath.stdout + dbPath.stderr + dbQuery.stdout + dbQuery.stderr;
  const trapped = /native_host_missing|dirgha-native-host is required/.test(combined);
  const queryOk = dbQuery.code === 0 && Array.isArray(queryJson) && queryJson[0]?.n === 1;
  return {
    results: {
      exit_0: [run.code === 0 && dbPath.code === 0 && dbQuery.code === 0 && exp.code === 0, `run=${run.code} db_path=${dbPath.code} db_query=${dbQuery.code} export=${exp.code}`],
      valid_json: [Array.isArray(exported.entries) && exported.entries.length > 0 && Array.isArray(exported.messages) && exported.messages.length > 0 && queryOk, `export_messages=${exported.messages?.length ?? 0} query_json=${queryOk}`],
      no_kernel_verb_trap: [dbPath.code === 0 && !trapped && dbPath.stdout.includes("dirgha.db"), `db path exit=${dbPath.code} trapped=${trapped} out=${dbPath.stdout.trim().slice(0, 120)}`],
    },
  };
});
