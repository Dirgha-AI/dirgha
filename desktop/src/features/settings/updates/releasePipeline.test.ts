// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { RELEASE_PLATFORMS } from "./releaseManifest";

const desktopRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

function readJson(relativePath: string): Record<string, any> {
  return JSON.parse(readFileSync(join(desktopRoot, relativePath), "utf8"));
}

function runRepoScript(script: string, args: string[] = [], env = process.env) {
  return spawnSync(process.execPath, [join(repoRoot, "scripts", script), ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env,
  });
}

function runScript(script: string, args: string[] = [], env = process.env) {
  return spawnSync(process.execPath, [join(desktopRoot, "scripts", script), ...args], {
    cwd: desktopRoot,
    encoding: "utf8",
    env,
  });
}

describe("desktop release config", () => {
  it("aligns productName, identifier and version across all metadata", () => {
    const pkg = readJson("package.json");
    const root = readJson("../package.json");
    const conf = readJson("src-tauri/tauri.conf.json");
    const lock = readJson("package-lock.json");
    const cargo = readFileSync(join(desktopRoot, "src-tauri/Cargo.toml"), "utf8");
    const cargoLock = readFileSync(join(desktopRoot, "src-tauri/Cargo.lock"), "utf8");
    expect(pkg.version).toBe(root.version);
    expect(conf.version).toBe(pkg.version);
    expect(conf.productName).toBe("Dirgha");
    expect(conf.identifier).toBe("ai.dirgha.desktop");
    expect(cargo.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1]).toBe(pkg.version);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
    expect(
      cargoLock.match(/name = "dirgha-desktop"\r?\nversion = "([^"]+)"/)?.[1],
    ).toBe(pkg.version);
  });

  it("ships icons, platform bundle targets and a hardened CSP", () => {
    const conf = readJson("src-tauri/tauri.conf.json");
    for (const icon of conf.bundle.icon as string[]) {
      expect(existsSync(join(desktopRoot, "src-tauri", icon)), icon).toBe(true);
    }
    expect(conf.bundle.icon).toEqual(
      expect.arrayContaining([
        "icons/icon.icns",
        "icons/icon.ico",
        "icons/32x32.png",
        "icons/128x128.png",
        "icons/128x128@2x.png",
      ]),
    );
    for (const platform of ["macos", "linux", "windows"]) {
      const overlay = readJson(`src-tauri/tauri.${platform}.conf.json`);
      expect(overlay.bundle.targets.length).toBeGreaterThan(0);
    }
    expect(readJson("src-tauri/tauri.macos.conf.json").bundle.targets).toContain("dmg");
    expect(readJson("src-tauri/tauri.linux.conf.json").bundle.targets).toContain("appimage");
    expect(readJson("src-tauri/tauri.windows.conf.json").bundle.targets).toContain("nsis");
    for (const field of ["csp", "devCsp"]) {
      const csp = conf.app.security[field] as string;
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).not.toContain("unsafe-eval");
    }
  });

  it("ships the release updater key and feed endpoint", () => {
    const conf = readJson("src-tauri/tauri.conf.json");
    const publicKeyText = readFileSync(
      join(desktopRoot, "src-tauri/updater.pubkey"),
      "utf8",
    );
    expect(conf.plugins.updater.pubkey).toBe(
      Buffer.from(publicKeyText, "utf8").toString("base64"),
    );
    const record = Buffer.from(publicKeyText.split(/\r?\n/)[1], "base64");
    expect(record.length).toBe(42);
    expect(record.subarray(0, 2).toString("latin1")).toBe("Ed");
    expect(conf.plugins.updater.endpoints.length).toBeGreaterThan(0);
    for (const endpoint of conf.plugins.updater.endpoints as string[]) {
      expect(endpoint.startsWith("https://")).toBe(true);
      expect(endpoint.endsWith("/latest.json")).toBe(true);
    }
  });

  it("grants only least-privilege capabilities to the main window", () => {
    const capability = readJson("src-tauri/capabilities/main.json");
    expect(capability.windows).toEqual(["main"]);
    expect(capability.permissions).toEqual(
      expect.arrayContaining([
        "dialog:allow-open",
        "dialog:allow-confirm",
        "process:allow-restart",
        "updater:allow-check",
        "updater:allow-download-and-install",
      ]),
    );
    expect(capability.permissions).not.toContain("opener:allow-default-urls");
    expect(capability.permissions.some((p: string) => p.startsWith("shell:"))).toBe(false);
  });

  it("publishes a schema whose platform keys match the validator", () => {
    const schema = readJson("release-manifest.json");
    expect(Object.keys(schema.properties.platforms.properties).sort()).toEqual(
      [...RELEASE_PLATFORMS].sort(),
    );
    expect(schema.properties.channel.enum).toEqual(["stable", "beta"]);
    expect(schema.$defs.artifact.required).toEqual(
      expect.arrayContaining(["url", "sha256", "size", "signature"]),
    );
  });

  it("passes check-tauri-config with or without a release updater overlay", () => {
    const ok = runScript("check-tauri-config.mjs");
    expect(ok.status, ok.stderr).toBe(0);
    // The checked-in config carries the real release key and feed, so the
    // updater is configured without waiting for a release-time overlay.
    const checkedIn = runScript("check-tauri-config.mjs", ["--require-updater"]);
    expect(checkedIn.status, checkedIn.stderr).toBe(0);

    const dir = mkdtempSync(join(tmpdir(), "dirgha-tauri-config-"));
    try {
      const overlay = join(dir, "updater.json");
      writeFileSync(
        overlay,
        JSON.stringify({
          plugins: {
            updater: {
              pubkey: "k".repeat(48),
              endpoints: ["https://github.com/Dirgha-AI/dirgha/releases/latest/download/latest.json"],
            },
          },
        }),
      );
      const withOverlay = runScript("check-tauri-config.mjs", [
        "--config",
        overlay,
        "--require-updater",
      ]);
      expect(withOverlay.status, withOverlay.stderr).toBe(0);

      writeFileSync(
        overlay,
        JSON.stringify({
          plugins: {
            updater: {
              pubkey: "k".repeat(48),
              endpoints: ["http://insecure.example/latest.json"],
            },
          },
        }),
      );
      const insecure = runScript("check-tauri-config.mjs", [
        "--config",
        overlay,
        "--require-updater",
      ]);
      expect(insecure.status).not.toBe(0);
      expect(insecure.stderr).toMatch(/HTTPS/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("documents a tag-triggered matrix workflow with SBOM, checksums and dry-run", () => {
    const workflow = readFileSync(
      join(repoRoot, ".github/workflows/desktop-release.yml"),
      "utf8",
    );
    for (const fragment of [
      'tags: ["desktop-v*", "desktop-preview-v*"]',
      "workflow_dispatch:",
      "dry_run:",
      "os: macos-latest",
      "os: ubuntu-22.04",
      "os: windows-latest",
      "validate-release-environment.py",
      "verify-release-bundle.py",
      "SHA256SUMS.txt",
      "sbom-desktop.cdx.json",
      "sbom-desktop.spdx.json",
      "releaseDraft: true",
      "gh release upload",
      "create-release-config.py",
      "generate-release-manifest.py",
      "verify-updater-signature.mjs",
      "latest.json",
    ]) {
      expect(workflow).toContain(fragment);
    }
    expect(workflow).not.toContain("releaseDraft: false");
  });
});

describe("desktop-release-dry-run.mjs", () => {
  it("passes offline without signing secrets", () => {
    const result = runRepoScript("desktop-release-dry-run.mjs", [], {
      PATH: process.env.PATH ?? "",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Desktop release dry-run passed");
    expect(result.stdout).toContain("Signing/notarization secrets absent");
    expect(result.stdout).toContain("release-manifest.json schema: valid");
  });

  it("fails clearly when production secrets are required but absent", () => {
    const result = runRepoScript("desktop-release-dry-run.mjs", ["--require-secrets"], {
      PATH: process.env.PATH ?? "",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Signing/notarization secrets absent");
    expect(result.stderr).toContain("TAURI_SIGNING_PRIVATE_KEY");
    expect(result.stderr).toContain("APPLE_CERTIFICATE");
    expect(result.stderr).toContain("WINDOWS_CERTIFICATE");
  });

  it("passes --require-secrets when every secret variable is present", () => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
    for (const name of [
      "TAURI_SIGNING_PRIVATE_KEY",
      "TAURI_UPDATER_PUBLIC_KEY",
      "APPLE_CERTIFICATE",
      "APPLE_CERTIFICATE_PASSWORD",
      "APPLE_ID",
      "APPLE_PASSWORD",
      "APPLE_TEAM_ID",
      "WINDOWS_CERTIFICATE",
      "WINDOWS_CERTIFICATE_PASSWORD",
      "LINUX_GPG_PRIVATE_KEY",
      "LINUX_GPG_KEY_ID",
      "APPIMAGETOOL_SIGN_PASSPHRASE",
    ]) {
      env[name] = "present";
    }
    const result = runRepoScript("desktop-release-dry-run.mjs", ["--require-secrets"], env);
    expect(result.status, result.stderr).toBe(0);
  });
});
