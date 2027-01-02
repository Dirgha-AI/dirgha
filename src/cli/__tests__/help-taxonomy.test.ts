import { describe, expect, it } from "vitest";
import { CLI_HELP } from "../help-text.js";

function section(name: string): string {
  const start = CLI_HELP.indexOf(`\n${name}:`);
  if (start < 0) throw new Error(`Missing help section ${name}`);
  const rest = CLI_HELP.slice(start + 1);
  const next = rest.slice(1).search(/\n[A-Z][A-Za-z &]*:/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe("primary CLI command taxonomy", () => {
  it("uses Run, Train & serve and Govern with six composed groups", () => {
    expect(section("Run")).toContain("coding and automation");
    expect(section("Govern")).toContain("control, approvals, policy and connections");
    expect(section("Train & serve")).toContain("models, servers and integrations");
    for (const legacy of ["Work", "Control", "Automation", "Connect", "Inference"]) {
      expect(CLI_HELP).not.toMatch(new RegExp(`^${legacy}:$`, "m"));
    }
  });

  it("places commands by workflow without removing entry points", () => {
    const run = section("Run");
    const govern = section("Govern");
    const train = section("Train & serve");
    for (const command of ["agents <status", "automations <list", "loop <plan", "fleet <launch"]) {
      expect(run).toContain(command);
    }
    for (const command of ["policy <keygen", "approvals <list", "keys <list", "connect [options]"]) {
      expect(govern).toContain(command);
    }
    for (const command of [
      "kiln <recipe",
      "serve <probe",
      "server [--port <n>]",
      "models <list",
      "gateway [--port <n>]",
      "mcp serve",
      "integrations <command>",
    ]) {
      expect(train).toContain(command);
    }
    expect(run).not.toContain("kiln <recipe");
    expect(govern).not.toContain("server [--port <n>]");
    for (const command of ["keys <list", "identity <show", "login / logout", "connect [options]"]) {
      expect(govern).toContain(command);
    }
    for (const legacyEvidence of ["keys <list", "identity <show"]) {
      expect(section("Evidence")).not.toContain(legacyEvidence);
    }
  });
});
