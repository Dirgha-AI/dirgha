import { describe, expect, it } from "vitest";
import { CLI_HELP } from "../help-text.js";

describe("primary CLI command taxonomy", () => {
  it("uses Run, Train & serve and Govern with explicit Server naming", () => {
    expect(CLI_HELP).toContain("\nRun: coding and automation\n");
    expect(CLI_HELP).toContain("\nGovern: control, approvals and policy\n");
    expect(CLI_HELP).toContain("\nTrain & serve: server, models and service integrations\n");
    expect(CLI_HELP).toContain("\n  server [--port <n>] [--host 127.0.0.1]\n");
    expect(CLI_HELP).not.toMatch(/^Work:$/m);
    expect(CLI_HELP).not.toMatch(/^Control:$/m);
    expect(CLI_HELP).not.toMatch(/^Connect:$/m);
    expect(CLI_HELP).not.toMatch(/^Inference:$/m);
  });

  it("preserves the train, serve and automation command entry points", () => {
    for (const command of ["kiln <recipe", "serve <probe", "agents <status"] as const) {
      expect(CLI_HELP).toContain(command);
    }
  });
});
