import { afterEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import { integrationsPackagePresent, integrationsSubcommand } from "../integrations.js";

function captureStdout(): { text(): string; restore(): void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join(""), restore: () => spy.mockRestore() };
}

describe("dirgha integrations subcommand", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is registered and its package catalog is present", async () => {
    expect((await findSubcommand("integrations"))?.name).toBe("integrations");
    expect(integrationsPackagePresent()).toBe(true);
  });

  it("help is key-free and exits 0", async () => {
    const out = captureStdout();
    const code = await integrationsSubcommand.run(["--help"], { cwd: process.cwd() });
    out.restore();
    expect(code).toBe(0);
    expect(out.text()).toContain("dirgha integrations");
    expect(out.text()).toContain("DIRGHA_INTEGRATIONS_KEY");
  });

  it("providers lists the Tier-0 catalog without a vault key", async () => {
    const saved = process.env.DIRGHA_INTEGRATIONS_KEY;
    delete process.env.DIRGHA_INTEGRATIONS_KEY;
    try {
      const out = captureStdout();
      const code = await integrationsSubcommand.run(["providers"], { cwd: process.cwd() });
      out.restore();
      expect(code).toBe(0);
      const parsed = JSON.parse(out.text()) as { providers: Array<{ id: string }>; tools: number };
      expect(parsed.providers.map((p) => p.id)).toContain("github");
      expect(parsed.providers.map((p) => p.id)).toContain("instabox");
      expect(parsed.providers.length).toBe(20);
      expect(parsed.tools).toBeGreaterThanOrEqual(50);
    } finally {
      if (saved !== undefined) process.env.DIRGHA_INTEGRATIONS_KEY = saved;
    }
  });

  it("search finds the send-email write tools without a vault key", async () => {
    const out = captureStdout();
    const code = await integrationsSubcommand.run(["search", "send", "email"], { cwd: process.cwd() });
    out.restore();
    expect(code).toBe(0);
    const parsed = JSON.parse(out.text()) as { results: Array<{ providerId: string; access: string }> };
    expect(parsed.results.some((r) => r.providerId === "gmail" && r.access === "write")).toBe(true);
  });

  it("unknown commands exit 2 with usage", async () => {
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const out = captureStdout();
    const code = await integrationsSubcommand.run(["bogus"], { cwd: process.cwd() });
    out.restore();
    errSpy.mockRestore();
    expect(code).toBe(2);
  });
});
