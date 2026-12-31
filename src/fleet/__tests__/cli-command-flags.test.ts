import { afterEach, describe, expect, it, vi } from "vitest";

import { fleetCommand } from "../cli-command.js";

describe("fleetCommand global switches", () => {
  afterEach(() => vi.restoreAllMocks());

  it("dispatches the subcommand when --verbose or --json sits before it", async () => {
    const out = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const err = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const code = await fleetCommand(["--verbose", "--json", "help"], {
      verbose: true,
      json: true,
    });
    expect(code).toBe(0);
    expect(err).not.toHaveBeenCalled();
    expect(String(out.mock.calls[0]?.[0] ?? "")).toContain("--verbose");
  });
});
