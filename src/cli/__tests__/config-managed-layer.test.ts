import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadConfig,
  managedConfigPath,
  resolveUserSkillRoots,
  setUserConfigValue,
} from "../config.js";

let home: string;
let cwd: string;
let managed: string;
const originalHome = process.env.HOME;
const originalManaged = process.env.DIRGHA_MANAGED_CONFIG;

function writeUser(obj: unknown): void {
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  writeFileSync(
    join(home, ".dirgha", "config.json"),
    JSON.stringify(obj, null, 2),
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dirgha-managed-home-"));
  cwd = mkdtempSync(join(tmpdir(), "dirgha-managed-cwd-"));
  managed = join(mkdtempSync(join(tmpdir(), "dirgha-managed-sys-")), "config.json");
  process.env.HOME = home;
  process.env.DIRGHA_MANAGED_CONFIG = managed;
  delete process.env.DIRGHA_CLEAN;
  delete process.env.DIRGHA_MODEL;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalManaged === undefined) delete process.env.DIRGHA_MANAGED_CONFIG;
  else process.env.DIRGHA_MANAGED_CONFIG = originalManaged;
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe("managed system config layer", () => {
  it("honours DIRGHA_MANAGED_CONFIG and defaults per platform elsewhere", () => {
    expect(managedConfigPath()).toBe(managed);
    delete process.env.DIRGHA_MANAGED_CONFIG;
    const fallback = managedConfigPath();
    if (process.platform === "win32") {
      expect(fallback === undefined || fallback.includes("dirgha")).toBe(true);
    } else {
      expect(fallback).toBe("/etc/dirgha/config.json");
    }
  });

  it("overrides user and project config, while env overrides still win", async () => {
    writeUser({ theme: "monochrome", maxTurns: 9 });
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    writeFileSync(
      join(cwd, ".dirgha", "config.json"),
      JSON.stringify({ theme: "dark", maxTurns: 11 }),
    );
    writeFileSync(
      managed,
      `{ // managed\n "theme": "high-contrast-light", "maxTurns": 5, }`,
    );
    const cfg = await loadConfig(cwd);
    expect(cfg.theme).toBe("high-contrast-light");
    expect(cfg.maxTurns).toBe(5);

    process.env.DIRGHA_MODEL = "operator/env-model";
    writeFileSync(managed, JSON.stringify({ model: "managed/model" }));
    const withEnv = await loadConfig(cwd);
    expect(withEnv.model).toBe("operator/env-model");
  });

  it("is ignored in clean mode", async () => {
    writeFileSync(managed, JSON.stringify({ theme: "high-contrast-light" }));
    process.env.DIRGHA_CLEAN = "1";
    const cfg = await loadConfig(cwd);
    expect(cfg.theme).not.toBe("high-contrast-light");
  });

  it("is never a write target for config set", () => {
    writeFileSync(managed, JSON.stringify({ theme: "high-contrast-light" }));
    const result = setUserConfigValue("maxTurns", "3");
    expect(result.path).toBe(join(home, ".dirgha", "config.json"));
    expect(result.path).not.toBe(managed);
  });
});

describe("config array of extra config files", () => {
  it("merges listed files underneath the declaring config", async () => {
    writeFileSync(
      join(home, "base.jsonc"),
      `{ // base\n "maxTurns": 4, "theme": "monochrome", }`,
    );
    writeUser({
      config: ["~/base.jsonc"],
      theme: "dark",
    });
    const cfg = await loadConfig(cwd);
    expect(cfg.maxTurns).toBe(4);
    expect(cfg.theme).toBe("dark");
  });

  it("resolves entries relative to the declaring file and survives cycles", async () => {
    const dir = join(cwd, ".dirgha");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "a.json"),
      JSON.stringify({ config: ["b.json"], maxTurns: 21 }),
    );
    writeFileSync(
      join(dir, "b.json"),
      JSON.stringify({ config: ["a.json"], theme: "monochrome" }),
    );
    writeFileSync(join(dir, "config.json"), JSON.stringify({ config: ["a.json"] }));
    const cfg = await loadConfig(cwd);
    expect(cfg.maxTurns).toBe(21);
    expect(cfg.theme).toBe("monochrome");
    expect((cfg as unknown as Record<string, unknown>).config).toBeUndefined();
  });
});

describe("user-level skill roots", () => {
  it("returns existing user roots in precedence order", () => {
    mkdirSync(join(home, ".dirgha", "skills"), { recursive: true });
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    const roots = resolveUserSkillRoots(undefined, home);
    expect(roots).toEqual([
      join(home, ".dirgha", "skills"),
      join(home, ".claude", "skills"),
      join(home, ".agents", "skills"),
    ]);
  });

  it("adds configured skills.roots, expanding ~ and dropping missing dirs", () => {
    const extra = join(home, "custom-skills");
    mkdirSync(extra, { recursive: true });
    const roots = resolveUserSkillRoots(
      { skills: { enabled: true, roots: ["~/custom-skills", join(home, "missing")] } },
      home,
    );
    expect(roots).toEqual([extra]);
  });
});
