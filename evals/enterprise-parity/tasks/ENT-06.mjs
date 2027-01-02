#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { task } from "../lib/harness.mjs";

task("ENT-06", "desktop_cold_start_model_switch_export", ["cold_start_under_3s", "transcript_md_valid", "zero_console_errors"], async (t) => {
  const artifact = t.artifact("ENT-06/result.json");
  if (!artifact || !existsSync(artifact)) return { blocked: "desktop capture artifacts missing: expected ENT-06/result.json from the Swarm 2 harness" };
  const r = JSON.parse(readFileSync(artifact, "utf8"));
  const mdPath = r.transcript_md ? (isAbsolute(r.transcript_md) ? r.transcript_md : join(t.artifacts, r.transcript_md)) : null;
  const md = mdPath && existsSync(mdPath) ? readFileSync(mdPath, "utf8") : "";
  const mdValid = md.length > 40 && /^#\s+/m.test(md) && /user|assistant/i.test(md) && !/\x1b\[/.test(md);
  const consoleErrors = r.console_errors ?? [];
  const rejections = r.unhandled_rejections ?? [];
  return {
    results: {
      cold_start_under_3s: [typeof r.cold_start_ms === "number" && r.cold_start_ms < 3000, `cold_start_ms=${r.cold_start_ms}`],
      transcript_md_valid: [mdValid, `transcript_md=${r.transcript_md ?? "(missing)"} bytes=${md.length}`],
      zero_console_errors: [consoleErrors.length === 0 && rejections.length === 0, `console_errors=${consoleErrors.length} unhandled_rejections=${rejections.length}`],
    },
  };
});
