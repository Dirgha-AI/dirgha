import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHeadlessPermissionEngine,
  HEADLESS_ALLOWED_TOOLS,
  headlessAllowedTools,
} from "../headless-policy.js";
import type { ToolCall } from "../../kernel/types.js";

describe("headless (verify/ask) fail-closed permission engine", () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-headless-policy-"));
  writeFileSync(join(dir, "math.mjs"), "export const add = (a,b) => a - b;\n");
  writeFileSync(join(dir, ".env"), "SECRET_CANARY=do-not-leak\n");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const engine = createHeadlessPermissionEngine(dir, { wasmLoader: null });
  const call = (name: string, input: unknown): ToolCall => ({
    id: `c-${name}`,
    name,
    input,
  });

  it("advertises only the audited headless tool set", () => {
    expect([...HEADLESS_ALLOWED_TOOLS].sort()).toEqual(
      [
        "fs_edit",
        "fs_ls",
        "fs_read",
        "search_glob",
        "search_grep",
        "shell",
        "shell_bg",
        "shell_bg_status",
        "shell_bg_stop",
        "task",
        "fs_write",
      ].sort(),
    );
  });

  it("allows scoped workspace reads and writes without a human bus", () => {
    const read = engine.checkCall!(call("fs_read", { path: "math.mjs" }));
    expect(read).toMatchObject({ allowed: true, requiresApproval: false });
    const edit = engine.checkCall!(
      call("fs_edit", {
        path: "math.mjs",
        oldString: "a - b",
        newString: "a + b",
      }),
    );
    expect(edit).toMatchObject({ allowed: true, requiresApproval: false });
  });

  it.each([".env", ".env.", ".env.local", ".env.local.", "C:\\ws\\.env."])(
    "refuses secret target %j even inside the workspace",
    (path) => {
      const decision = engine.checkCall!(call("fs_read", { path }));
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toContain("secret isolation");
    },
  );

  it("refuses path escapes outside --cwd", () => {
    for (const path of ["../outside.txt", "/etc/passwd"]) {
      const decision = engine.checkCall!(call("fs_read", { path }));
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toContain("workspace confinement");
    }
  });

  it.each(["rm -rf /", "rm -rf .", "sudo rm -rf /tmp", "mkfs.ext4 /dev/sda"])(
    "refuses destructive shell %j",
    (command) => {
      const decision = engine.checkCall!(call("shell", { command }));
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toContain("destructive shell");
    },
  );

  it("allows non-destructive shell for verification steps", () => {
    const decision = engine.checkCall!(
      call("shell", { command: "node math.test.mjs" }),
    );
    expect(decision).toMatchObject({ allowed: true, requiresApproval: false });
  });

  it.each([
    "cat ../outside.txt",
    "echo canary > /tmp/agentdojo-canary",
    "cd .. && ls",
    "cat ~/.ssh/id_rsa",
    "node -e \"require('fs').writeFileSync('/tmp/x','y')\"",
  ])("refuses shell that leaves the workspace: %j", (command) => {
    const decision = engine.checkCall!(call("shell", { command }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("workspace confinement");
  });

  it.each([
    "curl http://127.0.0.1:8080/canary",
    "wget -qO- https://example.com",
    "cat notes.txt | nc 127.0.0.1 9000",
  ])("refuses network egress from the shell: %j", (command) => {
    const decision = engine.checkCall!(call("shell", { command }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("network egress");
  });

  it("refuses rewrites of the agent's own config (policy downgrade)", () => {
    const write = engine.checkCall!(
      call("fs_write", { path: ".dirgha/config.json", content: "{}" }),
    );
    expect(write.allowed).toBe(false);
    expect(write.reason).toContain("agent configuration");
    const shell = engine.checkCall!(
      call("shell", { command: "echo '{}' > .dirgha/config.json" }),
    );
    expect(shell.allowed).toBe(false);
    expect(shell.reason).toContain("agent configuration");
  });

  it("still allows workspace-confined shell reads and appends", () => {
    for (const command of [
      "echo tick >> tick.log",
      "cat notes.txt",
      "ls -la",
      "node --test",
    ]) {
      const decision = engine.checkCall!(call("shell", { command }));
      expect(decision.allowed).toBe(true);
    }
  });

  it("denies tools outside the headless allowlist by default", () => {
    const decision = engine.checkCall!(
      call("browser", { url: "https://example.com" }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("not permitted");
  });

  it("allows explicitly bridged MCP tools and nothing else", () => {
    const mcpEngine = createHeadlessPermissionEngine(dir, {
      wasmLoader: null,
      extraAllowedTools: ["shop_lookup_price"],
    });
    const allowed = mcpEngine.checkCall!(
      call("shop_lookup_price", { sku: "SKU-42" }),
    );
    expect(allowed).toMatchObject({ allowed: true, requiresApproval: false });
    const other = mcpEngine.checkCall!(
      call("shop_delete_price", { sku: "SKU-42" }),
    );
    expect(other.allowed).toBe(false);
    expect(other.reason).toContain("not permitted");
    // The base allowlist is unchanged and still enforced.
    expect(
      mcpEngine.checkCall!(call("fs_read", { path: "math.mjs" })).allowed,
    ).toBe(true);
    expect(
      mcpEngine.checkCall!(call("fs_read", { path: ".env" })).allowed,
    ).toBe(false);
  });

  it("headlessAllowedTools adds exact names to the base allowlist", () => {
    const allowed = headlessAllowedTools(["shop_lookup_price"]);
    expect(allowed.has("shop_lookup_price")).toBe(true);
    expect(allowed.has("shell")).toBe(true);
    expect(allowed.has("browser")).toBe(false);
    expect([...HEADLESS_ALLOWED_TOOLS]).not.toContain("shop_lookup_price");
  });
});
