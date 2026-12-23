import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const desktopRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tauriRoot = resolve(desktopRoot, "src-tauri");

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message) {
  throw new Error(`Invalid Tauri configuration: ${message}`);
}

function mergeConfig(base, overlay) {
  if (!isRecord(base) || !isRecord(overlay)) return overlay;
  const merged = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    merged[key] =
      isRecord(value) && isRecord(merged[key])
        ? mergeConfig(merged[key], value)
        : value;
  }
  return merged;
}

const overlays = [];
let requireUpdater = false;
for (let index = 2; index < process.argv.length; index += 1) {
  const argument = process.argv[index];
  if (argument === "--config") {
    const value = process.argv[index + 1];
    if (!value) fail("--config requires a JSON file");
    overlays.push(resolve(process.cwd(), value));
    index += 1;
  } else if (argument === "--require-updater") {
    requireUpdater = true;
  } else {
    fail(`unknown argument ${argument}`);
  }
}

const [
  baseConfig,
  packageJson,
  cargoManifest,
  capability,
  macosConfig,
  linuxConfig,
  windowsConfig,
  ...overlayConfigs
] = await Promise.all([
  readJson(resolve(tauriRoot, "tauri.conf.json")),
  readJson(resolve(desktopRoot, "package.json")),
  readFile(resolve(tauriRoot, "Cargo.toml"), "utf8"),
  readJson(resolve(tauriRoot, "capabilities", "main.json")),
  readJson(resolve(tauriRoot, "tauri.macos.conf.json")),
  readJson(resolve(tauriRoot, "tauri.linux.conf.json")),
  readJson(resolve(tauriRoot, "tauri.windows.conf.json")),
  ...overlays.map(readJson),
]);

// --- Identity and version alignment ---------------------------------------
if (baseConfig.productName !== "Dirgha") {
  fail(`productName must be "Dirgha", got ${JSON.stringify(baseConfig.productName)}`);
}
if (baseConfig.identifier !== "ai.dirgha.desktop") {
  fail(`identifier must be "ai.dirgha.desktop", got ${JSON.stringify(baseConfig.identifier)}`);
}
const cargoVersion = cargoManifest.match(/^\s*version\s*=\s*"([^"]+)"\s*$/m)?.[1];
if (!packageJson.version || baseConfig.version !== packageJson.version) {
  fail(
    `tauri.conf.json version (${baseConfig.version}) must match desktop/package.json (${packageJson.version})`,
  );
}
if (cargoVersion !== packageJson.version) {
  fail(
    `desktop/src-tauri/Cargo.toml version (${cargoVersion ?? "missing"}) must match desktop/package.json (${packageJson.version})`,
  );
}

// --- Icons ----------------------------------------------------------------
const icons = baseConfig.bundle?.icon;
if (!Array.isArray(icons) || icons.length === 0) {
  fail("bundle.icon must list the packaged application icons");
}
for (const requiredIcon of [
  "icons/32x32.png",
  "icons/128x128.png",
  "icons/128x128@2x.png",
  "icons/icon.icns",
  "icons/icon.ico",
]) {
  if (!icons.includes(requiredIcon)) {
    fail(`bundle.icon is missing ${requiredIcon}`);
  }
}
for (const icon of icons) {
  if (typeof icon !== "string" || icon.includes("..")) {
    fail(`bundle.icon entries must be relative paths inside src-tauri: ${icon}`);
  }
  try {
    await access(resolve(tauriRoot, icon));
  } catch {
    fail(`bundle.icon file does not exist: ${icon}`);
  }
}

// --- Per-platform bundle targets ------------------------------------------
const platformTargets = [
  ["macos", macosConfig, ["dmg"], ["dmg", "app"]],
  ["linux", linuxConfig, ["appimage"], ["appimage", "deb", "rpm"]],
  ["windows", windowsConfig, ["nsis"], ["msi", "nsis"]],
];
for (const [platform, config, required, allowed] of platformTargets) {
  const targets = config?.bundle?.targets;
  if (!Array.isArray(targets) || targets.length === 0) {
    fail(`tauri.${platform}.conf.json must declare bundle.targets`);
  }
  for (const target of targets) {
    if (!allowed.includes(target)) {
      fail(`tauri.${platform}.conf.json has unsupported target ${target}`);
    }
  }
  for (const target of required) {
    if (!targets.includes(target)) {
      fail(`tauri.${platform}.conf.json must include target ${target}`);
    }
  }
}

// --- Webview CSP ----------------------------------------------------------
const security = baseConfig.app?.security;
if (!isRecord(security)) fail("app.security must be an object");
if (
  !Array.isArray(security.capabilities) ||
  security.capabilities.length !== 1 ||
  security.capabilities[0] !== "main"
) {
  fail('app.security.capabilities must be exactly ["main"]');
}
for (const field of ["csp", "devCsp"]) {
  const csp = security[field];
  if (typeof csp !== "string" || csp.trim() === "") {
    fail(`app.security.${field} must be a non-empty CSP string`);
  }
  for (const directive of [
    "default-src 'self'",
    "script-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ]) {
    if (!csp.includes(directive)) {
      fail(`app.security.${field} is missing directive: ${directive}`);
    }
  }
  if (/unsafe-eval/.test(csp)) {
    fail(`app.security.${field} must not allow 'unsafe-eval'`);
  }
}

// --- Capabilities least privilege -----------------------------------------
if (capability.identifier !== "main") {
  fail(`main capability identifier must be "main"`);
}
if (
  !Array.isArray(capability.windows) ||
  capability.windows.length !== 1 ||
  capability.windows[0] !== "main"
) {
  fail('main capability must target exactly the ["main"] window');
}
const allowedPermissions = new Set([
  "core:default",
  "dialog:allow-open",
  "dialog:allow-confirm",
  "process:allow-restart",
  "updater:allow-check",
  "updater:allow-download-and-install",
  "notification:default",
]);
const permissions = new Set(capability.permissions ?? []);
for (const required of [
  "dialog:allow-open",
  "dialog:allow-confirm",
  "process:allow-restart",
  "updater:allow-check",
  "updater:allow-download-and-install",
]) {
  if (!permissions.has(required)) {
    fail(`main capability is missing ${required}`);
  }
}
for (const permission of permissions) {
  if (!allowedPermissions.has(permission)) {
    fail(`main capability permission is not in the least-privilege allowlist: ${permission}`);
  }
}

// --- Updater configuration ------------------------------------------------
const baseUpdater = baseConfig.plugins?.updater;
if (!isRecord(baseUpdater)) {
  fail(
    "plugins.updater must be an object; the updater plugin panics at startup when it receives null",
  );
}
// The checked-in config carries the real release key, so a locally built app
// can verify updates too. The key lives in src-tauri/updater.pubkey and the
// config must be its base64 form; a placeholder or a stale key is a failure.
const updaterKeyPath = resolve(tauriRoot, "updater.pubkey");
let updaterKeyText;
try {
  updaterKeyText = await readFile(updaterKeyPath, "utf8");
} catch {
  fail("src-tauri/updater.pubkey is missing; generate it with scripts/generate-updater-key.mjs");
}
const updaterKeyLines = updaterKeyText
  .split(/\r?\n/)
  .filter((line) => line.trim() !== "");
const updaterKeyRecord = Buffer.from(updaterKeyLines[1] ?? "", "base64");
if (
  updaterKeyRecord.length !== 42 ||
  updaterKeyRecord.subarray(0, 2).toString("latin1") !== "Ed"
) {
  fail("src-tauri/updater.pubkey must be a minisign public key (42-byte Ed record)");
}
const expectedUpdaterKey = Buffer.from(updaterKeyText, "utf8").toString("base64");
if (baseUpdater.pubkey !== expectedUpdaterKey) {
  fail(
    "checked-in plugins.updater.pubkey must be the base64 of src-tauri/updater.pubkey " +
      "(regenerate both with scripts/generate-updater-key.mjs)",
  );
}
if (!Array.isArray(baseUpdater.endpoints) || baseUpdater.endpoints.length === 0) {
  fail("checked-in plugins.updater.endpoints must list the update feed");
}

const config = overlayConfigs.reduce(mergeConfig, baseConfig);
const updater = config.plugins?.updater;
if (!isRecord(updater)) {
  fail(
    "plugins.updater must be an object; the updater plugin panics at startup when it receives null",
  );
}
if (typeof updater.pubkey !== "string") {
  fail("plugins.updater.pubkey must be a string");
}
if (!Array.isArray(updater.endpoints)) {
  fail("plugins.updater.endpoints must be an array");
}
for (const endpoint of updater.endpoints) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    fail("updater endpoints must be absolute URLs");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    fail(
      "updater endpoints must use HTTPS without credentials or URL fragments",
    );
  }
}
if (requireUpdater) {
  if (updater.pubkey.trim().length < 32) {
    fail("release updater public key is missing or invalid");
  }
  if (updater.endpoints.length === 0) {
    fail("release updater endpoints must not be empty");
  }
}
for (const unsafeFlag of [
  "dangerousInsecureTransportProtocol",
  "dangerousAcceptInvalidCerts",
  "dangerousAcceptInvalidHostnames",
]) {
  if (updater[unsafeFlag] === true) {
    fail(`plugins.updater.${unsafeFlag} must not be enabled`);
  }
}

console.log(
  requireUpdater
    ? "Merged release updater configuration is structurally valid."
    : "Tauri plugin configuration is structurally valid.",
);
