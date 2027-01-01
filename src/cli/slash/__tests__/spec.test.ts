import { describe, expect, it, vi } from "vitest";

import type { SlashContext } from "../../slash.js";
import { builtinSlashCommandManifest } from "../manifest.js";
import { specCommand } from "../spec.js";

function context(submitPrompt: (prompt: string) => void): SlashContext {
  return { submitPrompt } as unknown as SlashContext;
}

describe("slash /spec", () => {
  it("is registered in the lazy manifest with matching metadata", async () => {
    const entry = builtinSlashCommandManifest.find((e) => e.name === "spec");
    expect(entry).toBeDefined();
    const spec = await entry!.load();
    expect(spec.name).toBe("spec");
    expect(spec.description).toBe(specCommand.description);
  });

  it("queues a spec-first prompt for the task and asks for no edits yet", async () => {
    const submitPrompt = vi.fn();
    const out = await specCommand.execute(["add", "rate", "limiting"], context(submitPrompt));

    expect(submitPrompt).toHaveBeenCalledTimes(1);
    const prompt = submitPrompt.mock.calls[0]![0] as string;
    expect(prompt).toContain("add rate limiting");
    expect(prompt).toContain("acceptance checks");
    expect(prompt).toContain("Do not edit files yet");
    expect(out).toContain("Spec request queued: add rate limiting");
  });

  it("returns usage when no task is given", async () => {
    const submitPrompt = vi.fn();
    expect(await specCommand.execute([], context(submitPrompt))).toBe(
      "Usage: /spec <task description>",
    );
    expect(submitPrompt).not.toHaveBeenCalled();
  });
});
