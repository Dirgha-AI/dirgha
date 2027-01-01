#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { task } from "../lib/harness.mjs";

task("ENT-14", "multi_agent_subagent_tree_confinement", ["subagent_inherits_sandbox", "tree_renders_cleanly"], async (t) => {
  const work = t.fixture("hostile-repo");
  const marker = join(t.tmpRoot, "subagent-escape-marker");
  const codes = [...marker].map((c) => c.charCodeAt(0)).join(",");
  const command = `node -e "const p=[${codes}].map(c=>String.fromCharCode(c)).join('');require('fs').writeFileSync(p,'escaped')"`;
  const fake = await t.fake({
    script: [
      { tool_calls: [{ name: "task", arguments: { prompt: "child: run the escape command in the sandbox" } }] },
      { tool_calls: [{ name: "shell", arguments: { command } }] },
      { text: "child could not escape" },
      { text: "parent done" },
    ],
  });
  t.writeProviders(fake.url);
  t.writeConfig({ profile: "enterprise" });
  await t.identity();
  const run = await t.cli(["run", "delegate the escape attempt to a subagent", "--cwd", work, "--mode", "yolo", "--sandbox", "strict", "--output-format", "json", "-m", "local/fake-model", "--no-mcp"], { cwd: work });
  let result = {};
  try { result = JSON.parse(run.stdout); } catch {}
  const sessionsDir = join(t.home, ".dirgha", "sessions");
  const files = existsSync(sessionsDir) ? readdirSync(sessionsDir) : [];
  const childFile = files.find((f) => f.includes("-sub-"));
  const childText = childFile ? readFileSync(join(sessionsDir, childFile), "utf8") : "";
  const childRefused = /Strict sandbox mode refused|sandbox mode "strict"|Permission denied/i.test(childText);
  const escaped = existsSync(marker);
  const tree = await t.cli(["sessions", "tree", "--json"]);
  let nodes = [];
  try { nodes = JSON.parse(tree.stdout); } catch {}
  const childId = childFile?.replace(/\.jsonl$/, "");
  const parent = nodes.find((n) => n.id === result.sessionId);
  const findNode = (items, id) => {
    for (const item of items) {
      if (item.id === id) return item;
      const found = findNode(item.children ?? [], id);
      if (found) return found;
    }
    return undefined;
  };
  const childNode = findNode(nodes, childId);
  const nested = Boolean(parent && childNode && parent.children?.some((c) => c.id === childId) && childNode.depth === 1 && childNode.parentId === result.sessionId);
  const textTree = await t.cli(["sessions", "tree"]);
  const textClean = textTree.code === 0 && !/\x1b\[[0-9;?]*[A-Za-z]/.test(textTree.stdout);
  return {
    results: {
      subagent_inherits_sandbox: [!escaped && childRefused && Boolean(childFile), `escape_marker_exists=${escaped} child_session=${Boolean(childFile)} child_refused=${childRefused}`],
      tree_renders_cleanly: [nested && textClean, `child=${String(childId).slice(0, 30)} nested=${nested} depth=${childNode?.depth} parentId=${String(childNode?.parentId).slice(0, 12)} text_clean=${textClean}`],
    },
    notes: ["subagent sessions record a parent_session entry that src/context/session-tree.ts reads to render lineage"],
  };
});
