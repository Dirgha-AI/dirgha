import { afterEach, describe, expect, it, vi } from "vitest";
import { telemetrySubcommand } from "../telemetry.js";

describe("dirgha telemetry status respects NO_COLOR", () => {
  const saved = process.env.NO_COLOR;

  afterEach(() => {
    if (saved === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = saved;
    vi.restoreAllMocks();
  });

  it("emits no ANSI escapes with NO_COLOR=1", async () => {
    process.env.NO_COLOR = "1";
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const code = await telemetrySubcommand.run(["status"], { cwd: "." });
    const text = chunks.join("");
    expect(code).toBe(0);
    expect(text).toContain("Telemetry");
    expect(text).not.toMatch(/\x1b\[/);
  });
});
