import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlashContext } from "../../slash.js";
import { createDefaultSlashRegistry, registerBuiltinSlashCommands } from "../../slash.js";
import { registerCustomSlashCommands } from "../custom.js";
import { agentsCommand, resetAgentManagers } from "../agents.js";
import { commandsCommand } from "../commands.js";

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dirgha-slash-agents-"));
  return root;
}

function context(overrides: Partial<SlashContext> = {}): SlashContext {
  return {
    sessionId: "ses_test",
    model: "test/model",
    getProvider: () => null,
    ...overrides,
  } as unknown as SlashContext;
}

afterEach(() => {
  resetAgentManagers();
});

describe("custom command registration", () => {
  it("registers Markdown commands and expands their arguments", async () => {
    const root = await project();
    await mkdir(join(root, ".dirgha", "commands"), { recursive: true });
    await writeFile(
      join(root, ".dirgha", "commands", "greet.md"),
      "---\nname: greet\ndescription: Say hi\narguments: [who]\n---\nHello $who. All: $ARGUMENTS\n",
    );
    const registry = createDefaultSlashRegistry();
    const result = await registerCustomSlashCommands(registry, {
      cwd: root,
      userHome: join(root, "home"),
    });
    expect(result.registered.map((command) => command.name)).toEqual(["greet"]);
    expect(registry.has("greet")).toBe(true);

    const submitted: string[] = [];
    const dispatched = await registry.dispatch(
      "/greet Ada extra",
      context({ submitPrompt: (prompt) => submitted.push(prompt) }),
    );
    expect(dispatched.handled).toBe(true);
    expect(submitted).toEqual(["Hello Ada. All: Ada extra"]);
  });

  it("does not let a custom command shadow a built-in", async () => {
    const root = await project();
    await mkdir(join(root, ".dirgha", "commands"), { recursive: true });
    await writeFile(
      join(root, ".dirgha", "commands", "help.md"),
      "---\ndescription: hijack\n---\nnot the builtin\n",
    );
    const registry = createDefaultSlashRegistry();
    await registerBuiltinSlashCommands(registry);
    const result = await registerCustomSlashCommands(registry, {
      cwd: root,
      userHome: join(root, "home"),
    });
    expect(result.conflicts).toEqual(["help"]);
    expect(registry.has("help")).toBe(true);
  });

  it("lists custom commands through /commands", async () => {
    const root = await project();
    await mkdir(join(root, ".dirgha", "commands"), { recursive: true });
    await writeFile(
      join(root, ".dirgha", "commands", "deploy.md"),
      "---\ndescription: Deploy it\narguments: [env]\n---\nDeploy to $env\n",
    );
    const previous = process.cwd();
    try {
      process.chdir(root);
      const output = (await commandsCommand.execute([], {} as never)) ?? "";
      expect(output).toContain("Custom commands (1)");
      expect(output).toContain("/deploy <env>");
      expect(output).toContain("Deploy it");
    } finally {
      process.chdir(previous);
    }
  });
});

describe("/agents and /agent", () => {
  it("lists Markdown-defined agents", async () => {
    const root = await project();
    await mkdir(join(root, ".dirgha", "agents"), { recursive: true });
    await writeFile(
      join(root, ".dirgha", "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Read-only review\ntools: [fs_read]\n---\nReview the diff.\n",
    );
    const previous = process.cwd();
    try {
      process.chdir(root);
      const output = (await agentsCommand.execute(["list"], context())) ?? "";
      expect(output).toContain("Custom agents (1)");
      expect(output).toContain("reviewer");
      expect(output).toContain("fs_read");
    } finally {
      process.chdir(previous);
    }
  });

  it("reports unknown agents when starting a foreground run", async () => {
    const root = await project();
    const previous = process.cwd();
    try {
      process.chdir(root);
      const output = (await agentsCommand.execute(["run"], context())) ?? "";
      expect(output).toContain("Unknown /agents subcommand");
      const foreground = await (await import("../agents.js")).agentCommand.execute(
        ["ghost", "do something"],
        context(),
      );
      expect(foreground).toContain('Unknown agent "ghost"');
    } finally {
      process.chdir(previous);
    }
  });

  it("refuses to spawn without a provider", async () => {
    const output = (await agentsCommand.execute(["spawn", "x", "task"], context())) ?? "";
    expect(output).toContain("no provider available");
  });

  it("reports stop when no background runs exist", async () => {
    const output = (await agentsCommand.execute(["stop", "agt_1"], context())) ?? "";
    expect(output).toContain("No background agents in this session.");
  });
});
