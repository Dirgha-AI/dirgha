/**
 * Desktop RPC contract inventory (see docs/PROTOCOL.md).
 *
 * The generated types in ../generated/app-server.ts now come from the
 * committed JSON Schema and are byte-checked by `npm run protocol:check`.
 * This test is the independent coverage guard: if the declared method set
 * changes, or the UI starts calling a previously uncalled method, it fails
 * until a human updates the lists below and records the change in
 * docs/PROTOCOL.md.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

/** Every method declared in MethodParams/MethodResults (sorted). */
const EXPECTED_DECLARED: readonly string[] = [
  "approval/respond",
  "artifact/list",
  "artifact/read",
  "automation/create",
  "automation/list",
  "automation/remove",
  "automation/run",
  "automation/runs",
  "automation/update",
  "checkpoint/delete",
  "checkpoint/list",
  "checkpoint/read",
  "checkpoint/restore",
  "browser/proof/list",
  "browser/proof/read",
  "diagnostics/read",
  "dictation/status",
  "dictation/transcribe",
  "directory/list",
  "editor/complete",
  "event/replay",
  "file/list",
  "file/read",
  "file/write",
  "git/diff",
  "git/discard",
  "gate/check",
  "git/apply-hunk",
  "git/branch/checkout",
  "git/branch/list",
  "git/pull-request/files",
  "git/pull-request/list",
  "git/status",
  "git/worktree/create",
  "git/worktree/list",
  "git/worktree/remove",
  "hooks/approve",
  "hooks/list",
  "mcp/list",
  "mcp/oauth/cancel",
  "mcp/oauth/logout",
  "mcp/oauth/start",
  "mcp/preset/add",
  "mcp/presets",
  "mcp/probe",
  "mcp/remove",
  "mcp/set-enabled",
  "mcp/upsert",
  "marketplace/command",
  "marketplace/disputes",
  "marketplace/job",
  "marketplace/jobs",
  "marketplace/receipts",
  "marketplace/reputation",
  "marketplace/status",
  "marketplace/wallet",
  "marketplace/workers",
  "model/list",
  "model/reasoning",
  "plugins/add",
  "plugins/list",
  "plugins/remove",
  "plugins/set-enabled",
  "preset/current",
  "preset/list",
  "preset/select",
  "project/add",
  "project/list",
  "project/read",
  "project/remove",
  "project/update",
  "provider/discover",
  "provider/list",
  "provider/login/cancel",
  "provider/login/poll",
  "provider/login/start",
  "provider/logout",
  "provider/remove",
  "provider/test",
  "provider/upsert",
  "savvy/set-enabled",
  "savvy/setup",
  "savvy/status",
  "savvy/task",
  "settings/read",
  "settings/update",
  "skill/read",
  "skills/delete",
  "skills/import",
  "skills/list",
  "skills/reload",
  "skills/set-enabled",
  "telemetry/consent/get",
  "telemetry/consent/set",
  "terminal/close",
  "terminal/create",
  "terminal/list",
  "terminal/read",
  "terminal/resize",
  "terminal/write",
  "test/discover",
  "test/run",
  "thread/archive",
  "thread/context/clear",
  "thread/context/compact",
  "thread/delete",
  "thread/execution/read",
  "thread/execution/update",
  "thread/fork",
  "thread/goal/checks/confirm",
  "thread/goal/checks/dismiss",
  "thread/goal/clear",
  "thread/goal/continue",
  "thread/goal/get",
  "thread/goal/pause",
  "thread/goal/resume",
  "thread/goal/set",
  "thread/list",
  "thread/model",
  "thread/permission/update",
  "thread/read",
  "thread/rename",
  "thread/resume",
  "thread/start",
  "turn/enqueue",
  "turn/input/read",
  "turn/interrupt",
  "turn/list",
  "turn/read",
  "turn/retry",
  "turn/start",
  "turn/steer",
  "workflow/interrupt",
  "workflow/list",
  "workflow/read",
  "workflow/respond",
  "workflow/retry",
  "workflow/start",
];

/** Declared methods the desktop UI does not call yet (sorted). */
const EXPECTED_UNCALLED: readonly string[] = [
  "browser/proof/list",
  "browser/proof/read",
  "gate/check",
  "git/branch/checkout",
  "git/branch/list",
  "git/pull-request/files",
  "git/pull-request/list",
  "git/worktree/create",
  "git/worktree/list",
  "git/worktree/remove",
  "hooks/approve",
  "mcp/oauth/cancel",
  "mcp/oauth/logout",
  "mcp/oauth/start",
  "mcp/preset/add",
  "model/reasoning",
  "project/read",
  "project/remove",
  "provider/login/cancel",
  "provider/login/poll",
  "provider/login/start",
  "savvy/task",
  "skills/reload",
  "thread/context/clear",
  "thread/context/compact",
  "thread/execution/read",
  "thread/execution/update",
  "thread/goal/checks/confirm",
  "thread/goal/checks/dismiss",
  "thread/goal/clear",
  "thread/goal/continue",
  "thread/goal/get",
  "thread/goal/pause",
  "thread/goal/resume",
  "telemetry/consent/get",
  "telemetry/consent/set",
  "thread/goal/set",
  "thread/permission/update",
  "thread/read",
  "turn/input/read",
  "turn/list",
  "workflow/list",
  "workflow/read",
];

function declaredMethods(): { params: string[]; results: string[] } {
  const source = readFileSync(join(here, "..", "generated", "app-server.ts"), "utf8");
  const keysOf = (iface: string): string[] => {
    const start = source.indexOf("export interface " + iface);
    if (start < 0) throw new Error(iface + " not found in generated contract");
    const bodyStart = source.indexOf("{", start);
    const rest = source.slice(bodyStart);
    const end = rest.indexOf("\nexport interface");
    const body = end < 0 ? rest : rest.slice(0, end);
    return [...new Set([...body.matchAll(/^\s+"([^"]+)":/gm)].map((m) => m[1]!))].sort();
  };
  return { params: keysOf("MethodParams"), results: keysOf("MethodResults") };
}

function calledMethods(declared: readonly string[]): string[] {
  const srcRoot = join(here, "..");
  const called = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry !== "generated") walk(full);
        continue;
      }
      if (!/\.tsx?$/.test(entry) || entry.includes(".test.")) continue;
      const text = readFileSync(full, "utf8");
      for (const match of text.matchAll(/"([a-z][a-z0-9-]*\/[a-z][a-z0-9-]*)"/g)) {
        if (declared.includes(match[1]!)) called.add(match[1]!);
      }
    }
  };
  walk(srcRoot);
  return [...called].sort();
}

describe("desktop RPC contract inventory", () => {
  it("MethodParams and MethodResults declare exactly the inventoried set", () => {
    const { params, results } = declaredMethods();
    expect(params).toEqual([...EXPECTED_DECLARED].sort());
    expect(results).toEqual([...EXPECTED_DECLARED].sort());
  });

  it("every method the UI calls is declared, and the uncalled set matches the inventory", () => {
    const called = calledMethods(EXPECTED_DECLARED);
    const uncalled = EXPECTED_DECLARED.filter((m) => !called.includes(m));
    expect(uncalled).toEqual([...EXPECTED_UNCALLED].sort());
  });
});
