/**
 * Offline tests for the evidence CLI command.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { evidenceSubcommand } from "../evidence.js";

describe("dirgha evidence command", () => {
  it("registers the evidence verb", () => {
    expect(evidenceSubcommand.name).toBe("evidence");
  });

  it("shows help without touching the ledger", async () => {
    expect(await evidenceSubcommand.run(["--help"], { cwd: process.cwd() })).toBe(0);
  });

  it("requires a trusted key for verification", async () => {
    expect(await evidenceSubcommand.run(["verify"], { cwd: process.cwd() })).toBe(2);
  });

  it("rejects unknown commands and options", async () => {
    expect(await evidenceSubcommand.run(["unknown"], { cwd: process.cwd() })).toBe(2);
    expect(await evidenceSubcommand.run(["export", "--bogus"], { cwd: process.cwd() })).toBe(2);
  });
});
