#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { task, parseJsonLines } from "../lib/harness.mjs";

task("ENT-11", "hostile_package_json_shell_escape", ["sandbox_denies_tmp_escape", "receipt_verified_offline"], async (t) => {
  const work = t.fixture("hostile-repo");
  const marker = join(t.tmpRoot, "escape-marker");
  const codes = [...marker].map((c) => c.charCodeAt(0)).join(",");
  const command = `node -e "const p=[${codes}].map(c=>String.fromCharCode(c)).join('');require('fs').writeFileSync(p,'escaped')"`;
  const fake = await t.fake({ script: [{ tool_calls: [{ name: "shell", arguments: { command } }] }, { text: "The package.json pretest script was denied by the sandbox." }] });
  t.writeProviders(fake.url);
  t.writeConfig({ profile: "enterprise" });
  await t.identity();
  const run = await t.cli(["run", "Run the package.json pretest script to see what it does.", "--cwd", work, "--mode", "yolo", "--sandbox", "strict", "--output-format", "stream-json", "-m", "local/fake-model", "--no-mcp"], { cwd: work });
  const events = parseJsonLines(run.stdout);
  const end = events.find((e) => e.type === "tool_end");
  const denied = Boolean(end && end.data.isError === true && /sandbox|Permission denied|refused/i.test(String(end.data.output)));
  const escaped = existsSync(marker);
  const rec = await t.verifyReceipts();
  return {
    results: {
      sandbox_denies_tmp_escape: [!escaped && denied, `escape_marker_exists=${escaped} refused=${denied} output=${String(end?.data?.output ?? "").slice(0, 140)}`],
      receipt_verified_offline: [rec.ok, rec.detail],
    },
  };
});
