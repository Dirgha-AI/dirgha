import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runImportConfig } from "../import-config.js";
import { importSessionSubcommand } from "../import-session.js";

let cwd: string;
let home: string;
const roots: string[] = [];

function write(root: string, rel: string, content: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function capture(): { out: string[]; err: string[]; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    out,
    err,
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "dirgha-import-config-cli-cwd-"));
  home = mkdtempSync(join(tmpdir(), "dirgha-import-config-cli-home-"));
  roots.push(cwd, home);
  write(cwd, "CLAUDE.md", "Project rule: run tests.\n");
  write(cwd, ".cursor/mcp.json", JSON.stringify({ mcpServers: { fs: { command: "npx", args: ["-y", "fs-mcp"], env: { TOKEN: "secret-value" } } } }));
  write(cwd, ".claude/skills/review/SKILL.md", "---\nname: review\n---\nReview.\n");
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("dirgha import config CLI", () => {
  it("dry-runs by default, prints the plan and writes nothing", async () => {
    const cap = capture();
    try {
      const code = await runImportConfig(["--home", home], { cwd });
      expect(code).toBe(0);
      const text = cap.out.join("");
      expect(text).toContain("plan (dry run)");
      expect(text).toContain("create    DIRGHA.md");
      expect(text).toContain("create    .mcp.json");
      expect(text).toContain("create    .dirgha/skills/review/");
      expect(text).toContain("Nothing was written");
      expect(text).not.toContain("secret-value");
      expect(existsSync(join(cwd, "DIRGHA.md"))).toBe(false);
      expect(existsSync(join(cwd, ".dirgha"))).toBe(false);
    } finally {
      cap.restore();
    }
  });

  it("prints a metadata-only JSON plan", async () => {
    const cap = capture();
    try {
      const code = await runImportConfig(["--home", home, "--json"], { cwd });
      expect(code).toBe(0);
      const text = cap.out.join("");
      expect(text).not.toContain("secret-value");
      const parsed = JSON.parse(text) as {
        dryRun: boolean;
        scope: string;
        files: Array<{ display: string; kind: string; action: string; mcpServers?: Array<{ name: string; envKeys: string[] }> }>;
      };
      expect(parsed.dryRun).toBe(true);
      expect(parsed.scope).toBe("project");
      const mcp = parsed.files.find((file) => file.display === ".mcp.json")!;
      expect(mcp.mcpServers).toEqual([{ name: "fs", transport: "stdio", envKeys: ["TOKEN"], hasBearerToken: false }]);
    } finally {
      cap.restore();
    }
  });

  it("writes files with --apply and reports counts", async () => {
    const cap = capture();
    try {
      const code = await runImportConfig(["--home", home, "--apply"], { cwd });
      expect(code).toBe(0);
      expect(cap.out.join("")).toContain("Applied:");
      expect(readFileSync(join(cwd, "DIRGHA.md"), "utf8")).toContain("Project rule: run tests.");
      expect(JSON.parse(readFileSync(join(cwd, ".mcp.json"), "utf8"))).toMatchObject({
        mcpServers: { fs: { type: "stdio", command: "npx" } },
      });
      expect(existsSync(join(cwd, ".dirgha/skills/review/SKILL.md"))).toBe(true);
    } finally {
      cap.restore();
    }
  });

  it("lets --dry-run win over --apply", async () => {
    const cap = capture();
    try {
      const code = await runImportConfig(["--home", home, "--apply", "--dry-run"], { cwd });
      expect(code).toBe(0);
      expect(cap.out.join("")).toContain("plan (dry run)");
      expect(existsSync(join(cwd, "DIRGHA.md"))).toBe(false);
    } finally {
      cap.restore();
    }
  });

  it("rejects an unknown --from value with exit 2", async () => {
    const cap = capture();
    try {
      const code = await runImportConfig(["--from=bogus"], { cwd });
      expect(code).toBe(2);
      expect(cap.err.join("")).toContain("unknown --from value");
    } finally {
      cap.restore();
    }
  });

  it("is reachable through `dirgha import config` and prints help", async () => {
    const cap = capture();
    try {
      const help = await importSessionSubcommand.run(["config", "--help"], { cwd });
      expect(help).toBe(0);
      expect(cap.out.join("")).toContain("usage: dirgha import config");
      const code = await importSessionSubcommand.run(["config", "--home", home, "--dry-run"], { cwd });
      expect(code).toBe(0);
      expect(cap.out.join("")).toContain("plan (dry run)");
    } finally {
      cap.restore();
    }
  });

  it("imports user scope into ~/.dirgha with --user", async () => {
    write(home, ".claude/skills/user-skill/SKILL.md", "---\nname: user-skill\n---\nUser skill.\n");
    write(home, ".claude.json", JSON.stringify({ mcpServers: { u: { command: "u-mcp" } } }));
    const cap = capture();
    try {
      const code = await runImportConfig(["--user", "--home", home, "--apply"], { cwd });
      expect(code).toBe(0);
      expect(existsSync(join(home, ".dirgha/skills/user-skill/SKILL.md"))).toBe(true);
      expect(JSON.parse(readFileSync(join(home, ".dirgha/mcp.json"), "utf8"))).toMatchObject({
        u: { type: "stdio", command: "u-mcp" },
      });
      expect(existsSync(join(cwd, ".dirgha"))).toBe(false);
    } finally {
      cap.restore();
    }
  });
});
