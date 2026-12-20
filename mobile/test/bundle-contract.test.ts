/**
 * Same-bundle contract: iOS and Android share one config, one webDir and one
 * entry, and shared business logic never branches on platform identity.
 *
 * Run with:
 *   node --experimental-strip-types --test mobile/test/bundle-contract.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkBundleContract,
  type BundleContractInput,
  type CapacitorConfigShape,
  type SourceFile,
} from "../src/ios/bundle-contract.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function realConfig(): CapacitorConfigShape {
  return JSON.parse(readFileSync(join(ROOT, "mobile/capacitor.config.json"), "utf8"));
}

function realSources(): SourceFile[] {
  const dir = join(ROOT, "mobile/src");
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => {
      const full = join(entry.parentPath, entry.name);
      return { path: relative(ROOT, full).replace(/\\/g, "/"), text: readFileSync(full, "utf8") };
    });
}

function realInput(): BundleContractInput {
  return {
    capacitorConfig: realConfig(),
    entry: { android: "www/index.html", ios: "www/index.html", exists: existsSync(join(ROOT, "mobile/www/index.html")) },
    sources: realSources(),
  };
}

test("the real mobile shell passes: one app id, one webDir, one entry", () => {
  const input = realInput();
  assert.equal(input.capacitorConfig.appId, "ai.dirgha.console");
  assert.equal(input.capacitorConfig.webDir, "www");
  assert.ok(input.sources.length > 0);
  const result = checkBundleContract(input);
  assert.deepEqual(result.violations, []);
  assert.equal(result.ok, true);
});

test("platform-specific config blocks are violations", () => {
  const input = realInput();
  input.capacitorConfig = { ...input.capacitorConfig, ios: { webDir: "ios-www" } };
  assert.ok(checkBundleContract(input).violations.includes("platform-override:ios"));

  input.capacitorConfig = { ...realConfig(), android: { webDir: "android-www" } };
  assert.ok(checkBundleContract(input).violations.includes("platform-override:android"));
});

test("native hardening blocks are allowed; bundle-forking platform blocks are not", () => {
  const hardened = realInput();
  hardened.capacitorConfig = {
    ...realConfig(),
    android: { allowMixedContent: false, webContentsDebuggingEnabled: false },
  };
  assert.deepEqual(checkBundleContract(hardened).violations, []);

  const forkedServer = realInput();
  forkedServer.capacitorConfig = {
    ...realConfig(),
    ios: { server: { url: "https://dirgha.ai/app" } },
  };
  assert.ok(checkBundleContract(forkedServer).violations.includes("platform-override:ios"));
});

test("a divergent or missing entry is a violation", () => {
  const divergent = realInput();
  divergent.entry = { android: "www/index.html", ios: "ios/www/index.html", exists: true };
  assert.ok(checkBundleContract(divergent).violations.some((v) => v.startsWith("entry-divergent:")));

  const missing = realInput();
  missing.entry = { android: "www/index.html", ios: "www/index.html", exists: false };
  assert.ok(checkBundleContract(missing).violations.includes("entry-missing:www/index.html"));
});

test("platform branching in shared business logic is a violation", () => {
  for (const text of [
    'if (Capacitor.getPlatform() === "ios") approve();',
    'if (Platform.OS === "android") queue();',
    'if (platform === "ios") biometricOnly();',
  ]) {
    const input = realInput();
    input.sources = [...input.sources, { path: "mobile/src/approvals/decide.ts", text }];
    assert.ok(
      checkBundleContract(input).violations.includes("platform-branch:mobile/src/approvals/decide.ts"),
      text,
    );
  }
});

test("platform branching inside the capability adapters is allowed", () => {
  const input = realInput();
  input.sources = [
    { path: "mobile/src/ios/apns.ts", text: 'const platform = Capacitor.getPlatform(); if (platform === "ios") register();' },
  ];
  assert.deepEqual(checkBundleContract(input).violations, []);
});

test("empty identity fields are violations", () => {
  const input = realInput();
  input.capacitorConfig = { appId: " ", webDir: "" };
  const violations = checkBundleContract(input).violations;
  assert.ok(violations.includes("empty-app-id"));
  assert.ok(violations.includes("empty-web-dir"));
});
