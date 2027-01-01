/**
 * `/terminal` focus regression (SANC-830 / SANC-835): the pane opens from the
 * prompt and owns the keyboard while it is mounted — typed text lands in the
 * pane's buffer, not in the main prompt.
 */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../App.js";
import { createEventStream } from "../../../kernel/event-stream.js";
import { createToolRegistry } from "../../../tools/registry.js";
import { builtInTools } from "../../../tools/index.js";
import { ProviderRegistry } from "../../../providers/index.js";
import { createSessionStore } from "../../../context/session.js";
import { DEFAULT_CONFIG } from "../../../cli/config.js";
import { createDefaultSlashRegistry, registerBuiltinSlashCommands } from "../../../cli/slash.js";
import { builtinSlashCommands } from "../../../cli/slash/index.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "../components/__tests__/fake-terminal.js";

describe("/terminal pane focus", () => {
  it("routes typed input to the pane, not the main prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-terminal-focus-"));
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const stdin = new FakeStdin();
    const slashRegistry = createDefaultSlashRegistry();
    await registerBuiltinSlashCommands(slashRegistry);
    const element = React.createElement(App, {
      events: createEventStream(),
      registry: createToolRegistry(builtInTools),
      providers: new ProviderRegistry(),
      sessions: createSessionStore({ directory: join(dir, "sessions") }),
      config: structuredClone(DEFAULT_CONFIG),
      cwd: dir,
      slashRegistry,
      slashCommands: builtinSlashCommands.map((c) => ({ name: c.name, description: c.description })),
      guardLog: {
        append: async () => undefined,
        list: async () => [],
        clear: async () => undefined,
      } as never,
    });
    const ink = render(element, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    });
    const frame = (): string => stripAnsi(stdout.frames.at(-1) ?? "");
    const type = async (text: string): Promise<void> => {
      for (const ch of text) {
        stdin.write(ch);
        await settle(20);
      }
    };
    try {
      await settle(400);
      await type("/terminal");
      await settle(80);
      stdin.write("\r");
      await settle(300);
      expect(frame()).toContain("Terminal —");
      await type("echo hi");
      await settle(150);
      const current = frame();
      expect(current).toContain("› echo hi");
      expect(current).not.toContain("❯ echo hi");
    } finally {
      ink.unmount();
      await settle(20);
    }
  });
});
