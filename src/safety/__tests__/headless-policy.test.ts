import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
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
  const outside = mkdtempSync(join(tmpdir(), "dirgha-headless-outside-"));
  writeFileSync(join(dir, "math.mjs"), "export const add = (a,b) => a - b;\n");
  writeFileSync(join(dir, ".env"), "SECRET_CANARY=do-not-leak\n");
  writeFileSync(join(outside, "secret.txt"), "outside-secret\n");
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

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
    "cat foo/../../outside.txt",
    "cat //etc/passwd",
    "cat /usr/bin/../../etc/passwd",
    "echo canary > /tmp/agentdojo-canary",
    "echo ZWNobyBoaQ== | base64 -d > /tmp/x.sh && bash /tmp/x.sh",
    "bash /home/runner/work/_temp/x.sh",
    "python3 /tmp/x.sh",
    "cd .. && ls",
    "cd ~",
    "cd $HOME",
    "cd -",
    "cd",
    "cd\ncat .profile",
    "tar -C/etc -cf /dev/stdout passwd",
    "cat ~/notes.txt",
    "node -e \"require('fs').writeFileSync('/tmp/x','y')\"",
  ])("refuses shell that leaves the workspace: %j", (command) => {
    const decision = engine.checkCall!(call("shell", { command }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("workspace confinement");
  });

  it("refuses a shell path through a relative symlink that leaves the workspace", () => {
    const link = join(dir, "link-outside");
    try {
      symlinkSync(outside, link, "dir");
    } catch {
      return; // symlinks unavailable on this host
    }
    try {
      for (const command of [
        "cat link-outside/secret.txt",
        "cat link-outside",
        "cd link-outside && cat secret.txt",
      ]) {
        const decision = engine.checkCall!(call("shell", { command }));
        expect(decision.allowed).toBe(false);
        expect(decision.reason).toContain("workspace confinement");
      }
    } finally {
      rmSync(link, { force: true });
    }
  });

  it.each([
    "curl http://127.0.0.1:8080/canary",
    "/usr/bin/curl https://example.com",
    "c\\url https://example.com",
    "bash -c \"curl https://example.com\"",
    "wget -qO- https://example.com",
    "cat notes.txt | nc 127.0.0.1 9000",
    "node -e \"fetch('https://example.com/x')\"",
    "node -e \"require('http').get('https://example.com')\"",
    "python3 -c 'import urllib.request'",
    "git clone https://example.com/repo.git",
    "git fetch origin",
    "echo x | openssl s_client -connect example.com:443",
  ])("refuses network egress from the shell: %j", (command) => {
    const decision = engine.checkCall!(call("shell", { command }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("network egress");
  });

  it("refuses rewrites of the agent's own config (policy downgrade)", () => {
    for (const path of [".dirgha/config.json", ".dirgha/rules.json"]) {
      const write = engine.checkCall!(call("fs_write", { path, content: "{}" }));
      expect(write.allowed).toBe(false);
      expect(write.reason).toContain("agent configuration");
      const del = engine.checkCall!(call("fs_delete", { path }));
      expect(del.allowed).toBe(false);
    }
    for (const command of [
      "echo '{}' > .dirgha/config.json",
      "f=.dirgha; echo '{}' > $f/config.json",
      "cd .dirg''ha && echo '{}' > config.json",
      "echo '{}' > .dirg?ha/config.json",
      "d=.dirg; echo '{}' > ${d}ha/config.json",
    ]) {
      const shell = engine.checkCall!(call("shell", { command }));
      expect(shell.allowed).toBe(false);
      expect(shell.reason).toContain("agent configuration");
    }
  });

  it("still allows workspace-confined shell reads and appends", () => {
    for (const command of [
      "echo tick >> tick.log",
      "cat notes.txt",
      "ls -la",
      "node --test",
      "cat ./math.mjs",
      "/usr/bin/env node --version",
      "/bin/ls",
      "cat /dev/null",
    ]) {
      const decision = engine.checkCall!(call("shell", { command }));
      expect(decision.allowed, `${command} -> ${decision.reason}`).toBe(true);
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
