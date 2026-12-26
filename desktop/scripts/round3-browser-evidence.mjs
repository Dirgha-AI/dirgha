#!/usr/bin/env node
/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Round3 production-App browser evidence, using isolated in-memory fixtures.
 * No live provider, registry, control plane, filesystem or native host is used.
 *
 * The selected desktop checkout is the production source authority. Files are
 * copied to a temporary Vite root; only fixture transport props are supplied.
 * The script itself is the only Round3 tooling artifact committed on this
 * branch. It intentionally has no new dependencies.
 *
 * DIRGHA_ROUND3_SOURCE defaults to the checkout's desktop directory.
 * DIRGHA_ROUND3_OUT defaults to artifacts/round3-browser at the repo root.
 * DIRGHA_CHROME_PATH defaults to an existing system Chromium.
 * DIRGHA_ROUND3_PROFILES can select light,dark,sand during development.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const branch = path.resolve(here, "../..");
const source = path.resolve(process.env.DIRGHA_ROUND3_SOURCE ?? path.join(branch, "desktop"));
const output = path.resolve(process.env.DIRGHA_ROUND3_OUT ?? path.join(branch, "artifacts", "round3-browser"));
const isSameOrInside = (parent, candidate) => candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
function assertSafeOutput(target, productionSource) {
  assert.notEqual(target, path.parse(target).root, "Refusing a filesystem-root evidence output");
  assert(!isSameOrInside(productionSource, target), `Evidence output must not equal or be inside production source: ${target}`);
  assert(!isSameOrInside(target, productionSource), `Evidence output must not be an ancestor of production source: ${target}`);
}
assertSafeOutput(output, source);
async function canonicalDestination(target) {
  const missing = [];
  let ancestor = target;
  while (!existsSync(ancestor)) {
    missing.unshift(path.basename(ancestor));
    const parent = path.dirname(ancestor);
    assert.notEqual(parent, ancestor, `Cannot resolve evidence destination: ${target}`);
    ancestor = parent;
  }
  return path.join(await realpath(ancestor), ...missing);
}
const canonicalSource = await realpath(source);
const canonicalOutput = await canonicalDestination(output);
assertSafeOutput(canonicalOutput, canonicalSource);

async function metadata(file) {
  const stat = await lstat(file);
  return { type: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "symlink" : "other", mode: stat.mode, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}
async function snapshotTree(root) {
  if (!existsSync(root)) return { path: root, exists: false };
  const tree = { path: root, exists: true, root: await metadata(root), entries: [] };
  async function visit(directory, prefix = "") {
    const names = await readdir(directory);
    names.sort();
    for (const name of names) {
      const file = path.join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const entry = { path: relative, ...await metadata(file) };
      if (entry.type === "file") entry.sha256 = await digest(file);
      else if (entry.type === "symlink") entry.target = await readlink(file);
      else if (entry.type === "directory") await visit(file, relative);
      else assert.fail(`Unsupported source cache entry type: ${file}`);
      tree.entries.push(entry);
    }
  }
  if (tree.root.type !== "directory") assert.fail(`Expected a source cache directory: ${root}`);
  await visit(root);
  tree.entries.sort((a, b) => a.path.localeCompare(b.path));
  tree.treeSha256 = createHash("sha256").update(JSON.stringify({ root: tree.root, entries: tree.entries })).digest("hex");
  return tree;
}

const sourceCache = path.join(source, "node_modules", ".vite");
const sourceCacheBefore = await snapshotTree(sourceCache);
const sourceRequire = createRequire(path.join(source, "package.json"));
const { createServer } = await import(pathToFileURL(sourceRequire.resolve("vite")).href);
const playwright = await import(pathToFileURL(sourceRequire.resolve("playwright")).href);
const { chromium } = playwright.default ?? playwright;
const playwrightTest = await import(pathToFileURL(sourceRequire.resolve("@playwright/test")).href);
const { expect } = playwrightTest.default ?? playwrightTest;
assert.equal(typeof expect?.poll, "function", "Installed Playwright assertion polling is required");
const chromeCandidates = [process.env.DIRGHA_CHROME_PATH, "/usr/bin/chromium", chromium.executablePath()].filter(Boolean);
const chrome = chromeCandidates.find((file) => existsSync(file));
assert(chrome, `No installed Chromium: ${chromeCandidates.join(", ")}`);
assert(existsSync(path.join(source, "src/components/BusyButton.tsx")), "Production BusyButton is required in the source tree");

const wallets = ["light", "dark", "sand"];
const selectedPalettes = new Set((process.env.DIRGHA_ROUND3_PROFILES ?? wallets.join(",")).split(","));
for (const palette of selectedPalettes) assert(wallets.includes(palette), `Unknown palette ${palette}`);
const viewports = [{ width: 1440, height: 900 }, { width: 1280, height: 800 }];
const productionFiles = [
  "App.tsx", "App.module.css", "components/BusyButton.tsx", "components/Dialog.tsx", "features/settings/ConnectionProbe.tsx",
  "features/management/ManagementWorkspace.tsx", "features/extensions/marketplace/MarketplacePanel.tsx",
  "features/extensions/marketplace/marketplaceClient.ts", "features/extensions/marketplace/marketplaceCatalog.ts",
  "features/extensions/manager/ExtensionPermissionPrompt.tsx", "features/extensions/manager/ExtensionPermissionPrompt.module.css",
  "features/extensions/manager/ExtensionsManagerPage.tsx",
  "features/extensions/manager/ExtensionsManagerPage.module.css", "features/extensions/manager/useExtensions.ts", "platform/confirmAction.ts",
  "features/enterprise/EnterpriseSurfacesPage.tsx",
  "features/enterprise/useEnterpriseResource.ts",
  "features/onboarding/OnboardingChecklist.tsx", "features/onboarding/OnboardingChecklist.module.css",
  "features/onboarding/OnboardingLaunchpad.tsx", "features/onboarding/OnboardingLaunchpad.module.css",
  "app/i18n.zh-CN.ts", "app/i18n.ts", "screenshot/fixtures.ts", "screenshot/sceneData.ts",
];
async function digest(file) { return createHash("sha256").update(await readFile(file)).digest("hex"); }
const sourceDigests = Object.fromEntries(await Promise.all(productionFiles.map(async (file) => [file, await digest(path.join(source, "src", file))])));
await mkdir(path.dirname(output), { recursive: true });
const staging = await mkdtemp(`${output}.staging-`);
const runtimeRoot = await mkdtemp(`${output}.runtime-`);
const report = {
  schema: "dirgha-round3-browser-v1", status: "running", startedAt: new Date().toISOString(),
  source, sourceDigests, toolSha256: await digest(fileURLToPath(import.meta.url)), browser: { executablePath: chrome, version: null },
  sourceCacheIsolation: { path: sourceCache, before: sourceCacheBefore, after: null, unchanged: null, isolatedViteCache: null },
  viewports, palettes: [...selectedPalettes], screenshots: [], assertions: [], pages: [],
  exclusions: [
    "Fixture responses only. No live provider, registry, marketplace or control-plane success is claimed.",
    "Production App and panels are preserved. Isolated Vite source injection supplies only clients with no real transport in this shell.",
    "Provider quick test uses the real controller.test path with an explicit finite failure then an explicit success. Neither is a connectivity measurement.",
    "Native bridge absence, install/update/enable capabilities, actual OAuth, package installation and configuration persistence are not exercised.",
    "Formal WCAG conformance and pixel-diff approval are not asserted; computed small-text contrast is measured against composited browser backgrounds alongside visual review.",
    "Non-unit element or ancestor opacity is rejected as unsupported rather than silently approximated; explicit focus checks after keyboard modality do not claim complete natural tab-order traversal.",
    "Round2 evidence is preserved. The older round3/focus-probe.mjs was not run and is not a claimed pass.",
  ],
};
report.fixtureScenes = { onboarding: "onboarding", interactions: "chat-thread" };
let server;
let browser;
let activePage;
let activeScope;
const started = Date.now();
function check(scope, condition, statement, detail) {
  assert.ok(condition, `${scope}: ${statement}${detail === undefined ? "" : `\n${JSON.stringify(detail)}`}`);
  report.assertions.push({ scope, statement, ...(detail === undefined ? {} : { detail }) });
  console.log(`PASS ${scope}: ${statement}`);
}
async function capture(scope, page, name) {
  await page.evaluate(() => document.fonts.ready).then(() => undefined);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  const geometry = await page.evaluate(() => ({
    width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth, lang: document.documentElement.lang,
  }));
  const viewport = page.viewportSize();
  check(scope, geometry.width === viewport.width && geometry.height === viewport.height, `viewport is ${viewport.width}×${viewport.height}`, geometry);
  check(scope, geometry.scrollWidth <= viewport.width && geometry.bodyWidth <= viewport.width, "no document horizontal overflow", geometry);
  const file = `${scope}/${name}.png`;
  await page.screenshot({ path: path.join(staging, file), animations: "disabled" });
  report.screenshots.push({ scope, name, file, geometry });
  console.log(`CAPTURE ${file}`);
}
async function styleCheck(scope, button) {
  const style = await button.evaluate((control) => {
    const computed = getComputedStyle(control);
    return {
      focus: document.activeElement === control,
      focusVisible: control.matches(":focus-visible"),
      nativeDisabled: control.disabled,
      ariaDisabled: control.getAttribute("aria-disabled"),
      ariaBusy: control.getAttribute("aria-busy"),
      activeTag: document.activeElement?.tagName,
      activeText: document.activeElement?.textContent?.trim(),
      activeLabel: document.activeElement?.getAttribute("aria-label"),
      outline: computed.outlineStyle,
      outlineWidth: Number.parseFloat(computed.outlineWidth),
      opacity: Number(computed.opacity),
      text: control.textContent?.trim(),
      color: computed.color,
      background: computed.backgroundColor,
    };
  });
  check(activeScope, style.focus && style.focusVisible, "pending button retains real keyboard focus and :focus-visible", style);
  check(activeScope, style.nativeDisabled === false && style.ariaDisabled === "true" && style.ariaBusy === "true", "busy control is focusable, not native-disabled", style);
  check(activeScope, style.outline !== "none" && style.outlineWidth >= 2 && style.opacity >= 0.6, "pending visual treatment and focus ring remain recognizable", style);
  return style;
}
/** Start with real keyboard activation, then attempt Enter while pending. */
async function pendingCycle(scope, page, { label, pendingLabel, key, name, arm, resolve, getCount, detail, controlIndex = 0 }) {
  const ready = page.getByRole("button", { name: label, exact: true }).nth(controlIndex);
  await ready.scrollIntoViewIfNeeded();
  // Wait for the control's enabled transition after form input before arming
  // the pending request; do not sample its stale disabled-opacity frame.
  await expect.poll(() => ready.evaluate((control) => Number(getComputedStyle(control).opacity)), { timeout: 5_000 }).toBeGreaterThanOrEqual(0.6);
  // Keyboard modality must be established by a non-activating key, not a click
  // followed by component.focus() (the latter does not imply :focus-visible).
  await page.keyboard.press("Tab");
  await ready.focus();
  await arm();
  const initialCount = await getCount();
  check(scope, Number.isFinite(initialCount) && initialCount >= 0, `${key} has a finite transport baseline`, initialCount);
  const expectedCalls = initialCount + 1;
  await ready.press("Enter");
  // A busy provider renders Agent verification with the same pending label.
  // The first control is Quick test, not the second Agent control.
  const pending = page.getByRole("button", { name: pendingLabel, exact: true }).nth(controlIndex);
  await pending.waitFor({ state: "visible" });
  await expect.poll(getCount, { timeout: 5_000 }).toBe(expectedCalls);
  // Capturing a rectangle must not change mouse or keyboard modality.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
  await page.waitForFunction((name) => document.activeElement?.textContent?.trim() === name && document.activeElement?.matches(":focus-visible"), pendingLabel);
  await styleCheck(scope, pending);
  await capture(scope, page, name);
  await page.keyboard.press("Enter");
  const count = await getCount();
  check(scope, count === expectedCalls, `real pending Enter does not duplicate ${key}`, { key, count, expectedCalls });
  await resolve();
  await page.getByRole("button", { name: label, exact: true }).last().waitFor({ state: "visible" });
  if (detail) await detail();
}

async function openDestination(page, name) {
  const navigation = page.getByRole("navigation", { name: "Dirgha destinations", exact: true });
  const control = navigation.getByRole("button", { name, exact: true });
  await control.scrollIntoViewIfNeeded();
  await control.click();
}
async function providerScenario(page, scope) {
  await openDestination(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Agent config", exact: true }).click();
  await settings.getByLabel("Add provider", { exact: true }).selectOption("openai");
  const dialog = page.getByRole("dialog", { name: "Connect a provider", exact: true });
  await dialog.waitFor({ state: "visible" });
  await dialog.getByLabel("Display name", { exact: true }).waitFor({ state: "visible" });
  check(scope, await dialog.getByLabel("API endpoint", { exact: true }).count() === 0, "OpenAI-compatible unsaved form does not use legacy endpoint label");
  await dialog.getByLabel("Display name", { exact: true }).fill("Unsaved custom provider");
  await dialog.getByText("Advanced connection settings", { exact: true }).click();
  await dialog.getByLabel("Connection ID", { exact: true }).fill("unsaved-custom");
  const apiBase = dialog.getByLabel("API base", { exact: true });
  await apiBase.waitFor({ state: "visible" });
  await apiBase.fill("https://unsaved.example.invalid/v1");
  await dialog.getByLabel("Model to verify", { exact: true }).fill("round3-fixture-model");
  const note = "FIXTURE: deterministic catalog refusal. No live provider was contacted.";
  await pendingCycle(scope, page, {
    label: "Quick test", pendingLabel: "Verifying…", key: "provider/test", name: "provider-pending",
    arm: () => page.evaluate((message) => {
      window.__ROUND3_FIXTURE__.providerResponse = {
        connectionId: "unsaved-custom", status: "error", ok: false, latencyMs: 12, modelCount: 0,
        stages: [
          { id: "credential", status: "skipped", detail: "No credential operation performed.", latencyMs: 0, modelCount: null, modelId: null },
          { id: "catalog", status: "failed", detail: message, latencyMs: 12, modelCount: 0, modelId: "round3-fixture-model" },
          { id: "model", status: "not_run", detail: "No live model request made.", latencyMs: null, modelCount: null, modelId: "round3-fixture-model" },
        ],
      };
    }, note),
    getCount: () => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["provider/test"]),
    resolve: () => page.evaluate(() => window.__ROUND3_FIXTURE__.release("provider/test")),
    detail: async () => {
      await page.getByText(note, { exact: true }).scrollIntoViewIfNeeded();
      await capture(scope, page, "provider-failure");
    },
  });
  const request = await page.evaluate(() => window.__ROUND3_FIXTURE__.lastProviderRequest);
  check(scope, request.connectionId === "unsaved-custom" && request.connection.id === "unsaved-custom" && request.connection.apiBase === "https://unsaved.example.invalid/v1" && request.connection.adapter === "openai_compat" && request.model === "round3-fixture-model" && request.mode === "quick", "quick probe sends current unsaved custom API-base draft", request);
  check(scope, request.connection.endpoint === undefined || request.connection.endpoint === null, "request has no legacy endpoint override", request);
  check(scope, await dialog.getByLabel("Display name", { exact: true }).inputValue() === "Unsaved custom provider" && await apiBase.inputValue() === "https://unsaved.example.invalid/v1", "failed probe preserves current unsaved form");
  const providerBeforeRetry = await page.evaluate(() => window.__ROUND3_FIXTURE__.counts["provider/test"]);
  const providerExpectedRetry = providerBeforeRetry + 1;
  const retryNote = "FIXTURE: explicit successful model catalog. No live provider contacted.";
  await pendingCycle(scope, page, {
    label: "Quick test", pendingLabel: "Verifying…", key: "provider/test-retry", name: "provider-retry-pending",
    arm: () => page.evaluate((message) => {
      window.__ROUND3_FIXTURE__.providerResponse = {
        connectionId: "unsaved-custom", status: "connected", ok: true, latencyMs: 12, modelCount: 1, error: null,
        stages: [
          { id: "credential", status: "skipped", detail: "No credential operation performed.", latencyMs: 0, modelCount: null, modelId: null },
          { id: "catalog", status: "passed", detail: message, latencyMs: 12, modelCount: 1, modelId: "round3-fixture-model" },
          { id: "model", status: "passed", detail: "Explicit fixture model row; no live model request.", latencyMs: 0, modelCount: 1, modelId: "round3-fixture-model" },
        ],
      };
    }, retryNote),
    getCount: () => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["provider/test"]),
    resolve: () => page.evaluate(() => window.__ROUND3_FIXTURE__.release("provider/test")),
    detail: async () => {
      await page.getByText(retryNote, { exact: true }).scrollIntoViewIfNeeded();
      await capture(scope, page, "provider-retry-fixture-success");
      const latest = await page.evaluate(() => window.__ROUND3_FIXTURE__.lastProviderRequest);
      check(scope, latest.connection.apiBase === "https://unsaved.example.invalid/v1" && latest.model === "round3-fixture-model", "retry retains unsaved API-base form and model", latest);
    },
  });
  check(scope, await page.evaluate(() => window.__ROUND3_FIXTURE__.counts["provider/test"]) === 2, "failure then retry make exactly two explicit fixture calls", { beforeRetry: providerBeforeRetry, expectedCalls: providerExpectedRetry });
  const providerRetry = await page.evaluate(() => ({ resultSource: "fixture returned", calls: window.__ROUND3_FIXTURE__.counts["provider/test"], historyLength: window.__ROUND3_FIXTURE__.providerResults.length, returned: window.__ROUND3_FIXTURE__.providerResults.at(-1) }));
  check(scope, Number.isFinite(providerBeforeRetry) && providerRetry.calls === providerExpectedRetry && providerRetry.historyLength === 2 && providerRetry.returned?.requestId === providerExpectedRetry && providerRetry.returned?.returned?.ok === true && providerRetry.returned.returned.status === "connected" && providerRetry.returned.returned.stages?.[1]?.detail === retryNote && providerRetry.returned.returned.stages?.[1]?.modelId === "round3-fixture-model", "provider retry fixture returned a new successful payload and rendered its actual catalog detail", { beforeRetry: providerBeforeRetry, expectedCalls: providerExpectedRetry, ...providerRetry });
  check(scope, await page.evaluate(() => window.__ROUND3_FIXTURE__.counts["provider/upsert"] ?? 0) === 0, "verification did not save a connection");
  await dialog.getByRole("button", { name: "Close connection editor", exact: true }).click();
  await settings.getByRole("button", { name: "Close settings", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
}
async function extensionScenario(page, scope) {
  await openDestination(page, "Extensions");
  await page.getByRole("heading", { name: "Extensions", exact: true }).waitFor({ state: "visible" });
  await page.getByText("Fixture local notes", { exact: true }).waitFor({ state: "visible" });
  await pendingCycle(scope, page, {
    label: "Reload", pendingLabel: "Reloading…", key: "extension-list", name: "extensions-pending",
    arm: () => page.evaluate(() => { window.__ROUND3_FIXTURE__.registryPaused = true; }),
    getCount: () => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["extension-list"]),
    resolve: () => page.evaluate(() => {
      window.__ROUND3_FIXTURE__.registryPaused = false;
      window.__ROUND3_FIXTURE__.release("extension-list");
    }),
    detail: () => capture(scope, page, "extensions-complete"),
  });
  check(scope, await page.getByRole("button", { name: "Install from manifest", exact: true }).isEnabled(), "extension panel remains operable after refresh");
  await pendingCycle(scope, page, {
    label: "Update", pendingLabel: "Update", key: "registry-update", name: "extensions-update-pending",
    arm: () => page.evaluate(() => { window.__ROUND3_FIXTURE__.confirmationDecision = true; }),
    getCount: () => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["registry-update"]),
    resolve: () => page.evaluate(() => window.__ROUND3_FIXTURE__.release("registry-update")),
    detail: async () => {
      const confirmation = await page.evaluate(() => window.__ROUND3_FIXTURE__.confirmations);
      check(scope, confirmation.length === 1 && confirmation[0].message === "Update “Fixture local notes” from 1.0.0 to 1.1.0? The host replaces its files." && confirmation[0].options.confirmLabel === "Update", "update retains the real requested fixture confirmation", confirmation);
      check(scope, await page.getByText("v1.1.0", { exact: true }).isVisible(), "fixture update result is rendered without claiming actual installation");
      check(scope, await page.getByRole("button", { name: "Update", exact: true }).evaluate((button) => button.disabled), "updated fixture no longer offers a native-disabled Update action");
    },
  });
  await capture(scope, page, "extensions-and-marketplace-ready");
  const enable = page.getByRole("switch", { name: "Enable Fixture local notes", exact: true });
  await enable.scrollIntoViewIfNeeded();
  await page.keyboard.press("Tab");
  await enable.focus();
  await enable.press("Enter");
  const permission = page.getByRole("alertdialog", { name: "Allow “Fixture local notes” to run?", exact: true });
  await permission.waitFor({ state: "visible" });
  const cancel = permission.getByRole("button", { name: "Cancel", exact: true });
  await expect.poll(() => cancel.evaluate((control) => document.activeElement === control)).toBe(true);
  const confirm = permission.getByRole("button", { name: "Enable extension", exact: true });
  await confirm.focus();
  await confirm.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["registry-setEnabled"])).toBe(1);
  await styleCheck(scope, confirm);
  await capture(scope, page, "extensions-permission-pending");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await cancel.focus();
  await page.keyboard.press("Enter");
  check(scope, await permission.isVisible() && await page.evaluate(() => window.__ROUND3_FIXTURE__.counts["registry-setEnabled"]) === 1, "pending consent prevents duplicate enable, Escape and Cancel");
  await page.evaluate(() => window.__ROUND3_FIXTURE__.release("registry-setEnabled"));
  await permission.waitFor({ state: "hidden" });
  await page.getByRole("switch", { name: "Disable Fixture local notes", exact: true }).waitFor({ state: "visible" });
  const consent = await page.evaluate(() => window.__ROUND3_FIXTURE__.registryMutations);
  check(scope, consent.length === 1 && consent[0].id === "fixture-local-notes" && consent[0].enabled === true && consent[0].acknowledged.length === 1 && consent[0].acknowledged[0] === "filesystem:read", "fixture enable preserves the displayed original capability acknowledgement", consent);
  await capture(scope, page, "extensions-permission-complete");
  const manifest = JSON.stringify({ schema: "dirgha.extension/1", id: "fixture.manifest-preview", name: "Fixture manifest preview", version: "1.0.0", description: "Explicit fixture-only installation response; no real package was installed.", entry: "index.mjs", capabilities: ["filesystem:read"] });
  await page.evaluate(() => {
    const f = window.__ROUND3_FIXTURE__;
    window.__ROUND3_EXTENSION_CLIENT__.installFromManifest = async (manifest) => {
      const requestId = f.increment("registry-install");
      const parsed = structuredClone(manifest);
      const snapshot = f.registrySnapshot();
      f.registryMutations.push({ method: "installFromManifest", requestId, manifest: parsed });
      await f.hold("registry-install");
      const installed = { id: parsed.id, name: parsed.name, version: parsed.version, description: parsed.description, enabled: false, capabilities: parsed.capabilities, source: "local", updateAvailable: null, error: null };
      snapshot.extensions = [...snapshot.extensions, installed];
      f.registryResults.push({ requestId, returned: structuredClone(snapshot) });
      return structuredClone(snapshot);
    };
  });
  await page.getByRole("button", { name: "Install from manifest", exact: true }).click();
  await page.getByLabel("Manifest JSON", { exact: true }).fill(manifest);
  await page.keyboard.press("Tab");
  const install = page.getByRole("button", { name: "Install", exact: true });
  await install.focus();
  await install.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["registry-install"])).toBe(1);
  // Playwright polls this explicit wait until the form has left its initial,
  // natively-disabled empty state. Pending focus itself must never move.
  await expect.poll(() => install.evaluate((control) => getComputedStyle(control).opacity)).not.toBe("0.46");
  await styleCheck(scope, install);
  await install.press("Enter");
  check(scope, await page.evaluate(() => window.__ROUND3_FIXTURE__.counts["registry-install"]) === 1 && await page.getByRole("form", { name: "Install extension", exact: true }).isVisible(), "form submission remains single-flight while the manifest form is mounted");
  await capture(scope, page, "extensions-manifest-install-pending");
  await page.evaluate(() => window.__ROUND3_FIXTURE__.release("registry-install"));
  await install.waitFor({ state: "hidden" });
  await page.getByText("Fixture manifest preview", { exact: true }).waitFor({ state: "visible" });
  check(scope, await page.evaluate(() => {
    const f = window.__ROUND3_FIXTURE__;
    const call = f.registryMutations.find((item) => item.method === "installFromManifest");
    return f.counts["registry-install"] === 1 && call?.requestId === 1 && call?.manifest.id === "fixture.manifest-preview" && call.manifest.entry === "index.mjs" && f.registryResults.length === 1 && f.registryResults[0].requestId === 1 && f.registryResults[0].returned.extensions.some((item) => item.id === "fixture.manifest-preview" && item.enabled === false && item.capabilities[0] === "filesystem:read");
  }), "fixture manifest install returns a parsed result and closes the submitted form");
  await capture(scope, page, "extensions-manifest-install-complete");
  await page.getByRole("heading", { name: "Extension marketplace", exact: true }).scrollIntoViewIfNeeded();
  await pendingCycle(scope, page, {
    label: "Reload catalog", pendingLabel: "Reloading catalog…", key: "marketplace-list", name: "marketplace-reload-pending",
    arm: () => page.evaluate(() => { window.__ROUND3_FIXTURE__.marketPaused = true; }),
    getCount: () => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["marketplace-list"]),
    resolve: () => page.evaluate(() => {
      window.__ROUND3_FIXTURE__.marketPaused = false;
      window.__ROUND3_FIXTURE__.release("marketplace-list");
    }),
    detail: () => capture(scope, page, "marketplace-reload-complete"),
  });
  await page.evaluate(() => { window.__ROUND3_FIXTURE__.marketFailure = true; });
  await page.getByRole("button", { name: "Reload catalog", exact: true }).click();
  const failure = page.getByRole("alert");
  await failure.getByRole("heading", { name: "The extension catalog could not be loaded", exact: true }).waitFor({ state: "visible" });
  await failure.getByText("Check the catalog connection and try again. Existing catalog entries are retained when available.", { exact: true }).waitFor({ state: "visible" });
  await failure.getByText("Technical details", { exact: true }).click();
  await failure.getByText("Could not read the marketplace catalog: The marketplace could not list extensions: Fixture catalog unavailable. No remote registry contacted.", { exact: true }).waitFor({ state: "visible" });
  await capture(scope, page, "marketplace-reload-failure");
  check(scope, await page.getByRole("button", { name: /Fixture catalog helper/ }).count() > 0, "catalog snapshot survives failed reload");
  const marketplaceBeforeRetry = await page.evaluate(() => window.__ROUND3_FIXTURE__.counts["marketplace-list"]);
  const marketplaceExpectedRetry = marketplaceBeforeRetry + 1;
  const retryDescription = `Fixture catalog response ${marketplaceExpectedRetry}. No live registry or installation.`;
  await page.evaluate(() => { window.__ROUND3_FIXTURE__.marketFailure = false; });
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["marketplace-list"]), { timeout: 5_000 }).toBe(marketplaceExpectedRetry);
  await page.getByRole("button", { name: "Try again", exact: true }).waitFor({ state: "hidden" });
  await page.getByText("Check the catalog connection and try again. Existing catalog entries are retained when available.", { exact: true }).waitFor({ state: "hidden" });
  const freshEntry = page.getByText(retryDescription, { exact: true });
  await freshEntry.waitFor({ state: "visible" });
  await freshEntry.scrollIntoViewIfNeeded();
  const marketplaceRetry = await page.evaluate(() => ({ resultSource: "fixture returned", calls: window.__ROUND3_FIXTURE__.counts["marketplace-list"], returned: window.__ROUND3_FIXTURE__.marketplaceResults.at(-1) }));
  check(scope, Number.isFinite(marketplaceBeforeRetry) && marketplaceRetry.calls === marketplaceExpectedRetry && marketplaceRetry.returned?.length === 1 && marketplaceRetry.returned[0].id === "fixture-catalog" && marketplaceRetry.returned[0].description === retryDescription && marketplaceRetry.returned[0].version === `1.2.${marketplaceExpectedRetry}`, "marketplace retry fixture returned new parsed catalog data and rendered that response", { beforeRetry: marketplaceBeforeRetry, expectedCalls: marketplaceExpectedRetry, ...marketplaceRetry });
  await capture(scope, page, "marketplace-retry-recovered");
}
async function enterpriseScenario(page, scope) {
  await openDestination(page, "Enterprise");
  await page.getByText("fixture@example.invalid", { exact: true }).waitFor({ state: "visible" });
  await pendingCycle(scope, page, {
    label: "Refresh", pendingLabel: "Refreshing…", key: "enterprise-refresh", name: "enterprise-refresh-pending",
    arm: () => page.evaluate(() => { window.__ROUND3_FIXTURE__.enterprisePaused = true; }),
    getCount: () => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["enterprise-identity"]),
    resolve: () => page.evaluate(() => {
      window.__ROUND3_FIXTURE__.enterprisePaused = false;
      window.__ROUND3_FIXTURE__.release("enterprise-controlled");
    }),
    detail: () => capture(scope, page, "enterprise-refresh-complete"),
  });
  await page.evaluate(() => { window.__ROUND3_FIXTURE__.enterpriseFailure = true; });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByTestId("enterprise-stale").waitFor({ state: "visible" });
  await page.getByText("Showing the last successful read.", { exact: true }).waitFor({ state: "visible" });
  check(scope, (await page.getByTestId("enterprise-stale").textContent()).includes("Deterministic enterprise fixture refusal."), "enterprise stale state exposes fixture refusal");
  await capture(scope, page, "enterprise-refresh-failure");
  check(scope, await page.getByText("fixture@example.invalid", { exact: true }).isVisible(), "failed refresh leaves cached data visibly stale");
  const enterpriseBeforeRetry = await page.evaluate(() => window.__ROUND3_FIXTURE__.counts["enterprise-identity"]);
  const enterpriseExpectedRetry = enterpriseBeforeRetry + 1;
  const recoveredName = `Fixture operator ${enterpriseExpectedRetry}`;
  await page.evaluate(() => { window.__ROUND3_FIXTURE__.enterpriseFailure = false; });
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__ROUND3_FIXTURE__.counts["enterprise-identity"]), { timeout: 5_000 }).toBe(enterpriseExpectedRetry);
  await page.getByText("Showing the last successful read.", { exact: true }).waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Refresh", exact: true }).waitFor({ state: "visible" });
  const resultName = page.getByText(recoveredName, { exact: true });
  await resultName.waitFor({ state: "visible" });
  await resultName.scrollIntoViewIfNeeded();
  const enterpriseRetry = await page.evaluate(() => ({ resultSource: "fixture returned", calls: window.__ROUND3_FIXTURE__.counts["enterprise-identity"], returned: window.__ROUND3_FIXTURE__.enterpriseResults.at(-1) }));
  check(scope, Number.isFinite(enterpriseBeforeRetry) && enterpriseRetry.calls === enterpriseExpectedRetry && enterpriseRetry.returned?.requestId === enterpriseExpectedRetry && enterpriseRetry.returned?.returned?.user?.name === recoveredName && enterpriseRetry.returned?.returned?.workspaces?.[0]?.name === `Fixture workspace ${enterpriseExpectedRetry}`, "enterprise retry fixture returned a new identity payload and rendered its actual name", { beforeRetry: enterpriseBeforeRetry, expectedCalls: enterpriseExpectedRetry, ...enterpriseRetry });
  await capture(scope, page, "enterprise-retry-recovered");
}
async function onboardingScenario(page, scope, profile) {
  await page.evaluate(async () => {
    await window.__ROUND3_SET_LOCALE__("zh-CN");
  });
  const checklist = page.getByRole("region", { name: "开始使用", exact: true });
  await checklist.waitFor({ state: "visible" });
  const copy = await checklist.evaluate((root) => ({
    text: root.textContent,
    labels: [...root.querySelectorAll("li strong")].map((node) => node.textContent),
    done: [...root.querySelectorAll("[data-done='true'] span")].filter((node) => node.children.length === 0).map((node) => node.textContent),
    completed: root.querySelectorAll("li[data-done='true']").length,
    progress: root.querySelector("[role='progressbar']")?.getAttribute("aria-valuenow"),
    secondary: [...root.querySelectorAll("li > div > span")].map((node) => ({ text: node.textContent, color: getComputedStyle(node).color })),
  }));
  check(scope, copy.labels.join("|") === "连接模型提供方|打开工作区|发送你的第一条消息", "Chinese production checklist step labels", copy);
  check(scope, copy.text.includes("首次运行") && copy.text.includes("已完成") && copy.completed > 0, "Chinese checklist renders actual done status and count", copy);
  check(scope, copy.progress === `${Math.round(copy.completed / 3 * 100)}`, "visible progress matches persisted step state", copy);
  check(scope, copy.secondary.length === 3 && copy.secondary.every((item) => item.text.length > 0), "all three secondary step bodies are sampled", copy.secondary);
  check(scope, copy.secondary.every(({ text }) => /[\u3400-\u9fff]/u.test(text) && !/Add an API key|Pick the project folder|Ask for something small/.test(text)), "Chinese step bodies are localized, not the English fallback", copy.secondary);
  const untranslated = checklist.locator("li");
  check(scope, await untranslated.count() === 3, "production renders all three localized checklist steps");
  const action = checklist.locator("footer button");
  await page.keyboard.press("Tab");
  await action.focus();
  check(scope, await action.evaluate((control) => document.activeElement === control && control.matches(":focus-visible")), "checklist action has real keyboard-visible focus");
  await capture(scope, page, "onboarding-zh");
  const palette = await page.evaluate(() => ({
    theme: document.documentElement.getAttribute("data-theme"),
    secondaryToken: getComputedStyle(document.documentElement).getPropertyValue("--text-secondary").trim(),
    shell: getComputedStyle(document.documentElement).getPropertyValue("--surface-shell").trim(),
  }));
  check(scope, palette.theme === (profile === "sand" ? "sand-dark" : profile), "requested palette is applied by production appearance path", palette);
  report.assertions.push({ scope, statement: "secondary-copy palette sample", detail: { profile, ...palette, samples: copy.secondary } });
  // Small Chinese copy is checked against the actual composited ancestor
  // backgrounds, not merely the palette variable or a raw foreground color.
  const contrast = await checklist.evaluate((root) => {
    function parseColor(value) {
      const rgb = value.trim().match(/^rgba?\(([^)]+)\)$/);
      const srgb = value.trim().match(/^color\(srgb\s+([^)]+)\)$/);
      if ((!rgb && !srgb) || value.includes("%")) return null;
      const channels = (rgb?.[1] ?? srgb[1]).split(/[\s,/]+/).map((part) => Number.parseFloat(part)).filter(Number.isFinite);
      if (channels.length < 3) return null;
      const scale = srgb ? 255 : 1;
      return [...channels.slice(0, 3).map((channel) => channel * scale), channels.length >= 4 ? channels[3] : 1];
    }
    // Colours are non-premultiplied RGBA. Composite each descendant over
    // its already-composited parent, rather than walking from text to root.
    function composite(foreground, background) {
      const alpha = foreground[3] + background[3] * (1 - foreground[3]);
      if (alpha === 0) return [0, 0, 0, 0];
      return [0, 1, 2].map((index) => (
        foreground[index] * foreground[3] + background[index] * background[3] * (1 - foreground[3])
      ) / alpha).concat(alpha);
    }
    function luminance(color) {
      return color.slice(0, 3).map((channel) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    }
    const elements = [...root.querySelectorAll("li > div > span, header > div > p, header > span, li > span:not([aria-hidden])")].filter((node) => node.textContent.trim().length > 0);
    const samples = elements.map((element) => {
      const style = getComputedStyle(element);
      const rawForeground = parseColor(style.color);
      const ancestors = [];
      for (let node = element; node; node = node.parentElement) ancestors.push(node);
      ancestors.reverse(); // Canvas/root first, then parent, row and element.
      let background = [0, 0, 0, 0];
      let opaqueBase = null;
      const backgroundLayers = [];
      for (const node of ancestors) {
        const ancestor = getComputedStyle(node);
        const opacity = Number.parseFloat(ancestor.opacity);
        if (!Number.isFinite(opacity) || Math.abs(opacity - 1) > 1e-6) {
          return { text: element.textContent, supported: false, reason: "unsupported element or ancestor/group opacity", opacity, ancestor: node.tagName };
        }
        const color = parseColor(ancestor.backgroundColor);
        if (!color) {
          return { text: element.textContent, supported: false, reason: "unsupported background colour", foregroundStyle: style.color, backgroundStyle: ancestor.backgroundColor, ancestor: node.tagName };
        }
        background = composite(color, background);
        const layer = {
          ancestor: node.tagName,
          backgroundStyle: ancestor.backgroundColor,
          color,
          translucentChecklistRow: node.matches("li[data-done='false']") && color[3] > 0 && color[3] < 1,
        };
        if (color[3] >= 0.999) opaqueBase = layer.ancestor;
        backgroundLayers.push(layer);
      }
      const translucentRowComposited = backgroundLayers.some((layer) => layer.translucentChecklistRow);
      if (!rawForeground || !opaqueBase || background[3] < 0.999) {
        return { text: element.textContent, supported: false, reason: "missing supported foreground or opaque ancestor/canvas", foregroundStyle: style.color, background, backgroundLayers };
      }
      const foreground = composite(rawForeground, background);
      const light = luminance(foreground);
      const dark = luminance(background);
      return {
        text: element.textContent,
        stepText: element.closest("li")?.querySelector("strong")?.textContent ?? null,
        supported: true,
        fontSize: style.fontSize,
        foreground: style.color,
        background,
        opaqueBase,
        backgroundLayers,
        translucentRowComposited,
        ratio: (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05),
      };
    });
    const rows = [...root.querySelectorAll("li[data-done='false']")].map((row) => {
      const rowBackground = getComputedStyle(row).backgroundColor;
      const color = parseColor(rowBackground);
      const stepText = row.querySelector("strong")?.textContent ?? null;
      const rowSamples = samples.filter((sample) => sample.stepText === stepText);
      return {
        stepText,
        rowBackground,
        translucent: Boolean(color && color[3] > 0 && color[3] < 1),
        sampledText: rowSamples.map((sample) => sample.text),
        composited: rowSamples.length > 0 && rowSamples.every((sample) => sample.translucentRowComposited),
      };
    });
    return { samples, rows };
  });
  const contrastSamples = contrast.samples;
  const contrastBodyAndHeaders = copy.secondary.length === 3 && contrastSamples.length === 6 && copy.secondary.every(({ text }) => contrastSamples.some((sample) => sample.text === text)) && contrastSamples.some((sample) => sample.text.includes("首次运行")) && contrastSamples.some((sample) => sample.text.includes("已完成")) && contrastSamples.every((item) => item.supported && item.ratio >= 4.5);
  const translucentRowsMeasured = contrast.rows.length > 0 && contrast.rows.every((row) => row.translucent && row.composited);
  check(scope, contrastBodyAndHeaders && translucentRowsMeasured, "all three secondary step bodies and header reach 4.5:1 against outer-first opaque backgrounds, including actual translucent incomplete rows", contrast);

  const labels = ["配置模型 / Ollama", "打开项目文件夹", "控制平面与回执"];
  const launchpad = page.getByRole("heading", { name: "连接模型或 Ollama 以开始。", exact: true }).locator("..");
  const region = page.locator('[class*="threadViewportBody"]');
  check(scope, await region.count() === 1, "production launchpad has one real vertical scroll region");
  await expect.poll(() => region.evaluate((node) => node.scrollTop)).toBe(0);
  const actionControls = labels.map((label) => launchpad.getByRole("button", { name: label, exact: true }));
  for (const button of actionControls) await button.waitFor({ state: "visible" });
  // Record the intended actions before any scroll/focus operation. Visibility
  // in the DOM alone is not evidence that an offscreen action is reachable.
  const beforeActions = await Promise.all(actionControls.map((button, index) => button.evaluate((control, label) => {
    const bounds = control.getBoundingClientRect();
    return { label, top: bounds.top, bottom: bounds.bottom, left: bounds.left, right: bounds.right, width: bounds.width, height: bounds.height, viewportHeight: innerHeight };
  }, labels[index])));
  const initialRegion = await region.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return {
      top: node.scrollTop, height: node.clientHeight, scrollHeight: node.scrollHeight,
      maximum: Math.max(0, node.scrollHeight - node.clientHeight),
      rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height },
    };
  });
  check(scope, beforeActions.length === 3 && beforeActions.every((bounds) => [bounds.top, bounds.bottom, bounds.left, bounds.right, bounds.width, bounds.height].every(Number.isFinite) && bounds.width > 0 && bounds.height > 0), "all three intended launchpad action bounds recorded before scrolling", { region: initialRegion, actions: beforeActions });
  if (scope.startsWith("1280x800/")) {
    const belowFold = beforeActions.filter((bounds) => bounds.bottom > initialRegion.rect.bottom + 1 || bounds.bottom > bounds.viewportHeight + 1);
    check(scope, initialRegion.maximum > 0 && belowFold.length > 0, "small viewport has a real scroll range and at least one intended action initially below the scroll region/viewport", { maximum: initialRegion.maximum, region: initialRegion.rect, belowFold, actions: beforeActions });
  }

  await region.evaluate((node) => {
    window.__ROUND3_SCROLL_AUDIT__ = { wheelEvents: [], pageDownEvents: [], scrollEvents: 0 };
    node.addEventListener("wheel", (event) => {
      window.__ROUND3_SCROLL_AUDIT__.wheelEvents.push({ deltaY: event.deltaY, trusted: event.isTrusted, scrollTop: node.scrollTop });
    }, { passive: true });
    node.addEventListener("keydown", (event) => {
      if (event.key === "PageDown") window.__ROUND3_SCROLL_AUDIT__.pageDownEvents.push({ key: event.key, trusted: event.isTrusted, scrollTop: node.scrollTop });
    }, { passive: true });
    node.addEventListener("scroll", () => { window.__ROUND3_SCROLL_AUDIT__.scrollEvents += 1; }, { passive: true });
  });
  const pointer = { x: initialRegion.rect.left + initialRegion.rect.width / 2, y: initialRegion.rect.top + initialRegion.rect.height / 2 };
  const wheelDeltaY = Math.max(initialRegion.height, Math.ceil(initialRegion.maximum + initialRegion.height));
  await page.mouse.move(pointer.x, pointer.y);
  await page.mouse.wheel(0, wheelDeltaY);
  await expect.poll(() => region.evaluate((node) => Math.abs(node.scrollTop - Math.max(0, node.scrollHeight - node.clientHeight))), { timeout: 5_000 }).toBeLessThanOrEqual(1);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const scroll = await region.evaluate((node) => ({
    top: node.scrollTop, height: node.clientHeight, scrollHeight: node.scrollHeight,
    width: node.clientWidth, scrollWidth: node.scrollWidth,
    overflowY: getComputedStyle(node).overflowY, minHeight: getComputedStyle(node).minHeight,
    rect: { top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom, left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right },
  }));
  const scrollInput = await region.evaluate((node) => window.__ROUND3_SCROLL_AUDIT__);
  check(scope, Number.isFinite(scroll.top) && Math.abs(scroll.top - Math.max(0, scroll.scrollHeight - scroll.height)) <= 1 && scroll.overflowY === "auto" && Number.parseFloat(scroll.minHeight) === 0 && scroll.scrollWidth <= scroll.width && scrollInput.wheelEvents.some((event) => event.trusted && event.deltaY > 0), "real trusted wheel over launchpad reaches its bottom without horizontal clipping", { pointer, wheelDeltaY, input: scrollInput, scroll });
  if (scope.startsWith("1280x800/")) check(scope, scroll.scrollHeight > scroll.height && scroll.top > 0 && scrollInput.scrollEvents > 0, "small viewport wheel input produces actual scrolling to launchpad content below the fold", { input: scrollInput, scroll });
  // Exercise a separate real keyboard scroll from the original top. Focus the
  // scroll region itself, without claiming a natural Tab path to that region.
  await region.evaluate((node) => { node.scrollTop = 0; });
  await expect.poll(() => region.evaluate((node) => node.scrollTop)).toBe(0);
  await region.evaluate((node) => { window.__ROUND3_SCROLL_AUDIT__.pageDownScrollEvents = 0; });
  const pageDownScrollEvents = await region.evaluate((node) => {
    const listener = () => { window.__ROUND3_SCROLL_AUDIT__.pageDownScrollEvents += 1; };
    node.addEventListener("scroll", listener, { passive: true });
    window.__ROUND3_REMOVE_PAGE_DOWN_AUDIT__ = () => node.removeEventListener("scroll", listener);
    return true;
  });
  await region.evaluate((node) => {
    node.setAttribute("tabindex", "-1");
    node.focus({ preventScroll: true });
  });
  const pageDownBefore = await region.evaluate((node) => ({
    top: node.scrollTop, height: node.clientHeight, scrollHeight: node.scrollHeight,
    focused: document.activeElement === node,
  }));
  await page.keyboard.press("PageDown");
  const pageDownMaximum = await region.evaluate((node) => Math.max(0, node.scrollHeight - node.clientHeight));
  if (pageDownMaximum > 0) await expect.poll(() => region.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const pageDownAfter = await region.evaluate((node) => {
    window.__ROUND3_REMOVE_PAGE_DOWN_AUDIT__?.();
    delete window.__ROUND3_REMOVE_PAGE_DOWN_AUDIT__;
    return {
      top: node.scrollTop, height: node.clientHeight, scrollHeight: node.scrollHeight,
      maximum: Math.max(0, node.scrollHeight - node.clientHeight),
      focused: document.activeElement === node,
      input: window.__ROUND3_SCROLL_AUDIT__,
    };
  });
  check(scope, pageDownScrollEvents && pageDownBefore.focused && pageDownBefore.top === 0 && pageDownAfter.focused && (pageDownAfter.maximum === 0 || pageDownAfter.top > 0) && pageDownAfter.input.pageDownEvents.some((event) => event.trusted && event.key === "PageDown") && (pageDownAfter.maximum === 0 || pageDownAfter.input.pageDownScrollEvents > 0), "real trusted Page Down scrolls the focused production launchpad region from the top", { before: pageDownBefore, after: pageDownAfter });
  await region.evaluate((node) => { node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight); });
  await expect.poll(() => region.evaluate((node) => Math.abs(node.scrollTop - Math.max(0, node.scrollHeight - node.clientHeight)))).toBeLessThanOrEqual(1);
  for (let index = 0; index < labels.length; index += 1) {
    const label = labels[index];
    const button = actionControls[index];
    await page.keyboard.press("Tab");
    const beforeFocusTop = await region.evaluate((node) => node.scrollTop);
    await button.focus();
    const geometry = await button.evaluate((control, focusStart) => {
      const bounds = control.getBoundingClientRect();
      const scrollRegion = document.querySelector('[class*="threadViewportBody"]');
      const scrollBounds = scrollRegion.getBoundingClientRect();
      const after = scrollRegion.scrollTop;
      return {
        top: bounds.top, bottom: bounds.bottom, left: bounds.left, right: bounds.right,
        width: bounds.width, height: bounds.height, viewportWidth: innerWidth, viewportHeight: innerHeight,
        nativeDisabled: control.disabled, focused: document.activeElement === control,
        focusVisible: control.matches(":focus-visible"), visibility: getComputedStyle(control).visibility,
        regionRect: { top: scrollBounds.top, bottom: scrollBounds.bottom, left: scrollBounds.left, right: scrollBounds.right },
        regionScrollBeforeFocus: focusStart, regionScrollAfterFocus: after,
        regionMaximumScroll: Math.max(0, scrollRegion.scrollHeight - scrollRegion.clientHeight),
        focusDidNotScroll: Math.abs(after - focusStart) <= 1,
      };
    }, beforeFocusTop);
    check(scope, geometry.focused && geometry.focusVisible && !geometry.nativeDisabled && geometry.visibility === "visible" && geometry.focusDidNotScroll && Math.abs(geometry.regionScrollAfterFocus - geometry.regionMaximumScroll) <= 1 && geometry.width > 0 && geometry.height > 0 && geometry.top >= geometry.regionRect.top - 1 && geometry.bottom <= geometry.regionRect.bottom + 1 && geometry.top >= 0 && geometry.bottom <= geometry.viewportHeight && geometry.left >= 0 && geometry.right <= geometry.viewportWidth && geometry.left >= geometry.regionRect.left - 1 && geometry.right <= geometry.regionRect.right + 1, `localized launchpad action is fully visible at pinned bottom and keyboard-focusable without focus auto-scroll: ${label}`, geometry);
  }
  await capture(scope, page, "onboarding-zh-launchpad-actions");
  await region.evaluate((node) => { node.scrollTop = 0; });
  await expect.poll(() => region.evaluate((node) => node.scrollTop)).toBe(0);
  check(scope, await region.evaluate((node) => node.scrollTop === 0), "launchpad scroll position restored before leaving onboarding");
}

async function closeRuntimes() {
  if (browser) {
    await browser.close();
    browser = undefined;
  }
  if (server) {
    await server.close();
    server = undefined;
  }
}
function cacheSummary(tree) {
  return { exists: tree.exists, root: tree.root, entries: tree.entries?.length ?? 0, treeSha256: tree.treeSha256 ?? null };
}

try {
  const isolatedCache = path.join(runtimeRoot, ".round3-vite-cache");
  report.sourceCacheIsolation.isolatedViteCache = isolatedCache;
  report.runtimeCopy = ["src", "public", "screenshot.html", "tsconfig.json", "package.json", "package-lock.json", "node_modules (symlink; Vite cache redirected)"];
  await cp(path.join(source, "src"), path.join(runtimeRoot, "src"), { recursive: true });
  await cp(path.join(source, "public"), path.join(runtimeRoot, "public"), { recursive: true });
  for (const file of ["screenshot.html", "tsconfig.json", "package.json", "package-lock.json"]) {
    await cp(path.join(source, file), path.join(runtimeRoot, file));
  }
  await symlink(path.join(source, "node_modules"), path.join(runtimeRoot, "node_modules"), "dir");
  const entryUrl = "/src/screenshot/round3Harness.tsx";
  const html = await readFile(path.join(source, "screenshot.html"), "utf8");
  await writeFile(path.join(runtimeRoot, "screenshot.html"), html.replace("/src/screenshot/harness.tsx", entryUrl));
  const fixtureClients = {
    resolveId(id) {
      if (id === entryUrl) return id;
    },
    async load(id) {
      if (id === entryUrl) return `import { createScreenshotRuntime, isScreenshotScene } from "/src/screenshot/fixtures.ts";
import { createRoot } from "react-dom/client";
import { initI18n, __setLocaleForTests } from "/src/app/i18n.ts";
import { createTransportMarketplace } from "/src/features/extensions/marketplace/marketplaceClient.ts";
import { setConfirmHandler } from "/src/platform/confirmAction.ts";
import { App } from "/src/App.tsx";
import "/src/styles/fonts.css";
import "/src/styles/tokens.css";
window.__ROUND3_SET_LOCALE__ = __setLocaleForTests;
window.__ROUND3_I18N__ = initI18n();
const params = new URLSearchParams(window.location.search);
const requestedScene = params.get("screen");
const scene = isScreenshotScene(requestedScene) ? requestedScene : "chat-thread";
const runtime = createScreenshotRuntime(scene);
const f = window.__ROUND3_FIXTURE__;
setConfirmHandler(async (message, options) => {
  const requestId = f.increment("registry-confirmation");
  f.confirmations.push({ requestId, message, options: structuredClone(options) });
  if (f.confirmationPaused) await f.hold("extension-confirmation");
  return f.confirmationDecision === true;
});
window.__ROUND3_FIXTURE__.runtime = runtime;
window.__ROUND3_FIXTURE__.buildMarketplace(createTransportMarketplace);
const base = runtime.request.bind(runtime);
const connections = [
  { id: "openai", name: "openai", label: "OpenAI", adapter: "openai_compat", apiBase: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", modelCatalog: "openai", manualModels: [], manualModelEntries: [], configured: true, credentialSource: "environment", local: false, enabled: true, explicit: false },
];
const templates = [
  { name: "openai", label: "OpenAI-compatible", adapter: "openai_compat", defaultApiBase: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", requiresApiBase: false, local: false },
];
runtime.request = async (method, params) => {
  const f = window.__ROUND3_FIXTURE__;
  if (method === "provider/test") {
    const requestId = f.increment("provider/test");
    f.lastProviderRequest = structuredClone(params);
    await f.hold("provider/test");
    const returned = structuredClone(f.providerResponse);
    f.providerResults.push({ requestId, returned: structuredClone(returned) });
    return returned;
  }
  if (method === "provider/list") return { connections, templates, configPath: "/fixture/config.json", credentialPath: "/fixture/credentials.json" };
  if (method === "provider/upsert") { f.increment("provider/upsert"); throw new Error("Fixture forbids saving"); }
  return base(method, params);
};
createRoot(document.getElementById("root")!).render(<App runtime={runtime} />);
`;
      if (id === path.join(runtimeRoot, "src/features/management/ManagementWorkspace.tsx")) {
        const code = await readFile(id, "utf8");
        for (const original of ["<ExtensionsManagerPage runtime={runtime} />", "<MarketplacePanel />", "<EnterpriseSurfacesPage />"]) assert(code.includes(original), `Fixture JSX seam ${original} missing in ${id}`);
        return code
          .replace("<ExtensionsManagerPage runtime={runtime} />", "<ExtensionsManagerPage runtime={runtime} client={window.__ROUND3_EXTENSION_CLIENT__} />")
          .replace("<MarketplacePanel />", "<MarketplacePanel client={window.__ROUND3_MARKETPLACE__} registry={window.__ROUND3_EXTENSION_CLIENT__} />")
          .replace("<EnterpriseSurfacesPage />", "<EnterpriseSurfacesPage client={window.__ROUND3_ENTERPRISE__} workspaceId=\"wsp_fixture\" saveFile={() => {}} />");
      }
    },
  };
  server = await createServer({
    root: runtimeRoot, cacheDir: isolatedCache, configFile: false, logLevel: "error",
    resolve: { alias: { "@": path.join(runtimeRoot, "src") } },
    plugins: [fixtureClients],
    server: { host: "127.0.0.1", port: 0, strictPort: true, watch: null },
  });
  await server.listen();
  assert(path.resolve(server.config.cacheDir).startsWith(`${path.resolve(runtimeRoot)}${path.sep}`), "Vite cache must remain inside the isolated temporary runtime");
  report.viteCacheIsolated = true;
  const extensionModule = await server.transformRequest("/src/features/management/ManagementWorkspace.tsx");
  assert(extensionModule?.code.includes("window.__ROUND3_EXTENSION_CLIENT__"), "Isolated extensions module must receive its deterministic client before browser launch");
  assert(extensionModule?.code.includes("window.__ROUND3_MARKETPLACE__"), "Isolated marketplace module must receive its deterministic client before browser launch");
  assert(extensionModule?.code.includes("window.__ROUND3_ENTERPRISE__"), "Isolated enterprise module must receive its deterministic client before browser launch");
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ["--no-sandbox"] });
  report.browser.version = browser.version();
  for (const viewport of viewports) for (const profile of wallets) {
    if (!selectedPalettes.has(profile)) continue;
    const scope = `${viewport.width}x${viewport.height}/${profile}`;
    await mkdir(path.join(staging, scope), { recursive: true });
    activeScope = scope;
    const context = await browser.newContext({ viewport, reducedMotion: "reduce", deviceScaleFactor: 1 });
    const page = await context.newPage();
    activePage = page;
    const record = { scope, errors: [], console: [], externalRequests: [] };
    report.pages.push(record);
    page.on("pageerror", (error) => record.errors.push(error.message));
    page.on("console", (entry) => record.console.push({ type: entry.type(), text: entry.text() }));
    await page.addInitScript(({ palette }) => {
      localStorage.clear();
      localStorage.setItem("dirgha.desktop.settings.v1", JSON.stringify({ version: 1, values: { "appearance.theme": palette } }));
      localStorage.setItem("dirgha.desktop.onboarding.v1", JSON.stringify({ version: 1, completed: ["provider-key"], skipped: false }));
      const f = window.__ROUND3_FIXTURE__ = { counts: Object.create(null), pending: Object.create(null), providerResults: [], marketplaceResults: [], enterpriseResults: [], mode: "ready" };
      // Known counter keys start at an explicit zero; these are not requests.
      Object.assign(f.counts, { "provider/test": 0, "extension-list": 0, "registry-confirmation": 0, "registry-update": 0, "registry-setEnabled": 0, "registry-install": 0, "marketplace-list": 0, "enterprise-identity": 0 });
      f.increment = (key) => { f.counts[key] = (f.counts[key] ?? 0) + 1; return f.counts[key]; };
      f.hold = (key) => f.pending[key] ??= new Promise((resolve) => { f.pending[`${key}:release`] = resolve; });
      f.release = (key) => { f.pending[`${key}:release`]?.(); delete f.pending[key]; delete f.pending[`${key}:release`]; };
      const entry = { id: "fixture-catalog", name: "Fixture catalog helper", version: "1.2.3", description: "An explicit in-memory catalog entry. No live registry or installation.", publisher: "Round3 fixture", capabilities: [] };
      f.confirmations = [];
      f.registryMutations = [];
      f.registryResults = [];
      const snapshot = { extensions: [{ id: "fixture-local-notes", name: "Fixture local notes", version: "1.0.0", description: "Explicit local extension metadata; not executable in this capture.", enabled: false, capabilities: ["filesystem:read"], source: "local", updateAvailable: { version: "1.1.0" }, error: null }] };
      const registry = window.__ROUND3_EXTENSION_CLIENT__ = { availability: { available: true } };
      f.registrySnapshot = () => structuredClone(snapshot);
      registry.list = async () => {
        f.increment("extension-list");
        if (f.registryPaused) return f.hold("extension-list").then(() => structuredClone(snapshot));
        return structuredClone(snapshot);
      };
      for (const method of ["installFromManifest", "installFromPackage", "setEnabled", "update", "remove"]) {
        registry[method] = async () => { f.increment(`registry-${method}`); throw new Error(`Fixture intentionally did not perform ${method}`); };
      }
      registry.update = async (id) => {
        f.increment("registry-update");
        await f.hold("registry-update");
        snapshot.extensions = snapshot.extensions.map((item) => item.id === id ? { ...item, version: item.updateAvailable.version, updateAvailable: null } : item);
        return structuredClone({ extensions: snapshot.extensions });
      };
      registry.setEnabled = async (id, enabled, acknowledged) => {
        f.increment("registry-setEnabled");
        f.registryMutations.push({ method: "setEnabled", id, enabled, acknowledged: structuredClone(acknowledged) });
        await f.hold("registry-setEnabled");
        snapshot.extensions = snapshot.extensions.map((item) => item.id === id ? { ...item, enabled } : item);
        return structuredClone({ extensions: snapshot.extensions });
      };
      // Capture the fixture data; the module harness invokes this with the real factory.
      f.buildMarketplace = (createTransportMarketplace) => {
        const marketplaceClient = createTransportMarketplace({
        list: async () => {
          const requestId = f.increment("marketplace-list");
          if (f.marketPaused) await f.hold("marketplace-list");
          if (f.marketFailure) throw new Error("Fixture catalog unavailable. No remote registry contacted.");
          return { entries: [{ ...entry, version: `1.2.${requestId}`, description: `Fixture catalog response ${requestId}. No live registry or installation.` }] };
        },
        detail: async (id) => ({ ...entry, id, manifest: JSON.stringify({ schema: "dirgha.extension/1", id, name: entry.name, version: entry.version, publisher: entry.publisher, capabilities: [] }) }),
      });
      window.__ROUND3_MARKETPLACE__ = {
        availability: marketplaceClient.availability,
        list: async () => {
          // Record the actual parsed object supplied to the production hook.
          const result = await marketplaceClient.list();
          const returned = structuredClone(result);
          f.marketplaceResults.push(structuredClone(returned));
          return returned;
        },
        detail: (id) => marketplaceClient.detail(id),
      };
      return marketplaceClient;
      };
      const identity = { user: { id: "fixture-user", email: "fixture@example.invalid", name: "Fixture operator" }, mfa: { enabled: true, recoveryCodesRemaining: 5 }, providers: { password: true, github: false, google: false, oidc: true }, workspaces: [{ id: "wsp_fixture", name: "Explicit fixture workspace", role: "owner" }] };
      window.__ROUND3_ENTERPRISE__ = {
        identity: async () => {
          const requestId = f.increment("enterprise-identity");
          if (f.enterprisePaused) await f.hold("enterprise-controlled");
          if (f.enterpriseFailure) throw new Error("Deterministic enterprise fixture refusal.");
          const returned = { ...identity, user: { ...identity.user, name: `Fixture operator ${requestId}` }, workspaces: [{ ...identity.workspaces[0], name: `Fixture workspace ${requestId}` }] };
          f.enterpriseResults.push({ requestId, returned: structuredClone(returned) });
          return structuredClone(returned);
        },
        policies: async () => { await Promise.resolve(); return { policies: [] }; },
        members: async () => { await Promise.resolve(); return { seats: { used: 1, limit: 2 }, members: [], invites: [] }; },
        billing: async () => { await Promise.resolve(); return { plan: "fixture", status: "active", hasPaidAccess: false, provider: null, expiresAt: null, usage: { used: 0, limit: 1 }, invoices: [] }; },
        activity: async () => { await Promise.resolve(); return { events: [] }; },
        auditLog: async () => { await Promise.resolve(); return { entries: [], valid: 0, invalid: 0 }; },
      };
    }, { palette: profile === "sand" ? "sand-dark" : profile });
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (!url.startsWith(origin) && !url.startsWith("data:")) { record.externalRequests.push(url); return route.abort("blockedbyclient"); }
      return route.continue();
    });
    await page.goto(`${origin}/screenshot.html?screen=onboarding`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => Boolean(window.__ROUND3_FIXTURE__?.runtime && typeof window.__ROUND3_EXTENSION_CLIENT__?.list === "function" && typeof window.__ROUND3_MARKETPLACE__?.list === "function" && typeof window.__ROUND3_ENTERPRISE__?.identity === "function"), undefined, { timeout: 20_000 }).catch((error) => {
      throw new Error(`Production App did not initialize: ${record.errors.join("; ")}`, { cause: error });
    });
    // The production checklist lives in the conversation view, not Enterprise.
    // Capture that initial App view before navigating to the other panels.
    await onboardingScenario(page, scope, profile);
    if (profile === "light") {
      await page.goto(`${origin}/screenshot.html?screen=chat-thread`, { waitUntil: "networkidle" });
      await page.waitForFunction(() => Boolean(window.__ROUND3_FIXTURE__?.runtime && typeof window.__ROUND3_EXTENSION_CLIENT__?.list === "function" && typeof window.__ROUND3_MARKETPLACE__?.list === "function" && typeof window.__ROUND3_ENTERPRISE__?.identity === "function"), undefined, { timeout: 20_000 }).catch((error) => {
        throw new Error(`Production interaction App did not initialize: ${record.errors.join("; ")}`, { cause: error });
      });
      await providerScenario(page, scope);
      await extensionScenario(page, scope);
      await enterpriseScenario(page, scope);
    }
    check(scope, record.errors.length === 0, "no browser page errors", record.errors);
    check(scope, record.externalRequests.length === 0, "no external browser requests", record.externalRequests);
    check(scope, record.console.filter((entry) => entry.type === "error").length === 0, "no browser console errors", record.console);
    record.complete = true;
    await context.close();
    activePage = undefined;
  }
  for (const [file, hash] of Object.entries(sourceDigests)) check("source-integrity", await digest(path.join(source, "src", file)) === hash, `production source unchanged: ${file}`);
  await closeRuntimes();
  const sourceCacheAfter = await snapshotTree(sourceCache);
  report.sourceCacheIsolation.after = sourceCacheAfter;
  report.sourceCacheIsolation.unchanged = JSON.stringify(sourceCacheBefore) === JSON.stringify(sourceCacheAfter);
  check("source-cache-isolation", report.sourceCacheIsolation.unchanged, "shared source Vite cache metadata, relative tree and content digests are unchanged", { before: cacheSummary(sourceCacheBefore), after: cacheSummary(sourceCacheAfter) });
  report.status = "passed";
  report.generatedAt = new Date().toISOString();
  report.assertionCount = report.assertions.length;
  report.durationMs = Date.now() - started;
  await writeFile(path.join(staging, "manifest.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(path.join(staging, "source-cache-isolation.json"), JSON.stringify(report.sourceCacheIsolation, null, 2) + "\n");
  await writeFile(path.join(staging, "ASSERTIONS.md"), `# Round3 browser evidence\n\n${report.screenshots.length} screenshots; ${report.assertionCount} assertions. Explicit fixture-only results, not live connectivity. Chromium: ${report.browser.version}. Production sources: ${source}.\n\n${report.assertions.map((item, index) => `${index + 1}. **${item.scope}** — ${item.statement}${item.detail === undefined ? "" : `\n   \`${JSON.stringify(item.detail)}\``}`).join("\n")}\n`);
  // Publish the completed staging directory in one rename. Keep the previous
  // evidence in a sibling until the replacement is safely in place.
  const previous = `${staging}.previous`;
  const hadPrevious = existsSync(output);
  if (hadPrevious) await rename(output, previous);
  try {
    await rename(staging, output);
  } catch (error) {
    if (hadPrevious) await rename(previous, output);
    throw error;
  }
  if (hadPrevious) await rm(previous, { recursive: true });
  console.log(`\nPASS ${report.assertionCount} assertions; ${report.screenshots.length} screenshots → ${output}`);
} catch (error) {
  report.status = "failed";
  report.failure = error instanceof Error ? error.stack : String(error);
  report.assertionCount = report.assertions.length;
  if (activePage && !activePage.isClosed()) {
    await mkdir(path.join(staging, "failure"), { recursive: true });
    await activePage.screenshot({ path: path.join(staging, "failure", `${activeScope?.replace("/", "-") ?? "page"}.png`), animations: "disabled" });
  }
  await closeRuntimes();
  if (!report.sourceCacheIsolation.after) {
    report.sourceCacheIsolation.after = await snapshotTree(sourceCache);
    report.sourceCacheIsolation.unchanged = JSON.stringify(sourceCacheBefore) === JSON.stringify(report.sourceCacheIsolation.after);
    await writeFile(path.join(staging, "source-cache-isolation.json"), JSON.stringify(report.sourceCacheIsolation, null, 2) + "\n");
  }
  report.generatedAt = new Date().toISOString();
  await writeFile(path.join(staging, "failure.json"), JSON.stringify(report, null, 2) + "\n");
  console.error(error);
  console.error(`Failure evidence: ${staging}`);
  process.exitCode = 1;
} finally {
  await closeRuntimes();
  await rm(runtimeRoot, { recursive: true, force: true });
}
