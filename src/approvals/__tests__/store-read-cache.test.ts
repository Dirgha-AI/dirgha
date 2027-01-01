import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const counts = vi.hoisted(() => ({ readFile: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      counts.readFile += 1;
      return actual.readFile(...args);
    },
  };
});

import { LocalApprovalStore } from "../store.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function requestInput(id: string) {
  return {
    id,
    workspaceId: "wsp_test",
    kind: "tool_action" as const,
    requester: { id: "agent-1", kind: "agent" as const, label: "Build agent" },
    action: { tool: "shell", action: "exec", target: "prod-host", input: { command: "deploy" } },
    resource: { summary: "Deploy release 2.2.3", diffRef: "diff:abc", contextRef: "ctx:123" },
    riskLevel: "high" as const,
    ttlSeconds: 45,
  };
}

describe("approval store read cache", () => {
  it("does not re-read the queue file for gets and lists once the cache is warm", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-approvals-cache-"));
    dirs.push(dir);
    const store = new LocalApprovalStore({ dir, auditWriter: async () => undefined });
    for (let i = 0; i < 20; i += 1) {
      await store.request(requestInput(`apr_${i}`));
    }

    expect((await store.get("apr_0"))?.id).toBe("apr_0");
    counts.readFile = 0;
    expect((await store.get("apr_0"))?.id).toBe("apr_0");
    expect((await store.get("missing"))).toBeNull();
    expect((await store.list({})).length).toBe(20);
    expect(counts.readFile).toBe(0);
  });
});
