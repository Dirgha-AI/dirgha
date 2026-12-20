#!/usr/bin/env node
/**
 * Validate modules.manifest.json against the Dirgha module contract.
 *
 * Checks:
 *   - schema id, dates and required fields (id, displayName, repoAlias, role,
 *     status, version, source, verifiedAt, license, install, detect);
 *   - unique module ids and display names; slug-shaped ids;
 *   - Dirgha-first display names (no new brands) and known repository aliases;
 *   - permissive licence expressions only (Apache-2.0 / MIT / MPL-2.0);
 *   - version/source honesty: a version needs a non-empty source, an unknown
 *     version is null with a null source — never invented;
 *   - recorded versions match the repository's known sources: package.json,
 *     the latest docs/compatibility manifest, and packages/lab-* package.json;
 *   - docs/MODULES.md and docs/RELEASES.md exist and describe every module.
 *
 * Usage:
 *   node scripts/check-modules-manifest.mjs [--manifest <path>] [--root <dir>]
 *                                           [--no-docs] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const SCHEMA_ID = "dirgha.modules.v1";
export const ALLOWED_STATUSES = ["built-in", "bundled", "separate"];
/** Repository aliases and in-repo homes permitted by the naming map. */
export const ALLOWED_REPO_ALIASES = new Set([
  "dirgha",
  "lokahi",
  "hetu",
  "abundance",
  "machine-mail",
  "savvy",
  "arniko",
  "sancho",
  "science",
]);
/** Permissive licence tokens allowed on modules. */
export const ALLOWED_LICENCE_TOKENS = new Set(["Apache-2.0", "MIT", "MPL-2.0"]);

const SLUG = /^[a-z][a-z0-9-]*$/;
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDate(value) {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** Split an SPDX-style licence expression into its tokens. */
export function licenceTokens(expression) {
  if (typeof expression !== "string") return [];
  return expression
    .replace(/[()]/g, " ")
    .split(/\s+(?:OR|AND)\s+|\s+/i)
    .map((token) => token.trim())
    .filter(Boolean);
}

function validateDetect(detect, where, errors) {
  if (!detect || typeof detect !== "object" || Array.isArray(detect)) {
    errors.push(`${where}: detect must be an object`);
    return;
  }
  const keys = Object.keys(detect);
  switch (detect.kind) {
    case "builtin":
    case "none":
      if (keys.some((k) => k !== "kind")) {
        errors.push(`${where}: detect kind "${detect.kind}" takes no extra fields`);
      }
      break;
    case "file":
      if (!nonEmptyString(detect.path)) errors.push(`${where}: detect.path is required for kind "file"`);
      if (keys.some((k) => k !== "kind" && k !== "path")) {
        errors.push(`${where}: unexpected field on detect kind "file"`);
      }
      break;
    case "command":
      if (!nonEmptyString(detect.command)) errors.push(`${where}: detect.command is required for kind "command"`);
      if (detect.env !== undefined && !nonEmptyString(detect.env)) {
        errors.push(`${where}: detect.env must be a non-empty string when present`);
      }
      if (keys.some((k) => !["kind", "command", "env"].includes(k))) {
        errors.push(`${where}: unexpected field on detect kind "command"`);
      }
      break;
    default:
      errors.push(`${where}: detect.kind must be builtin | file | command | none`);
  }
}

function validateModule(mod, index, errors) {
  const where = mod && typeof mod === "object" && nonEmptyString(mod.id)
    ? `module ${mod.id}`
    : `module[${index}]`;
  if (!mod || typeof mod !== "object" || Array.isArray(mod)) {
    errors.push(`${where}: must be an object`);
    return;
  }
  const allowedKeys = new Set([
    "id", "displayName", "repoAlias", "role", "status", "version",
    "source", "verifiedAt", "license", "install", "detect", "commands",
  ]);
  for (const key of Object.keys(mod)) {
    if (!allowedKeys.has(key)) errors.push(`${where}: unexpected field "${key}"`);
  }
  if (!nonEmptyString(mod.id) || !SLUG.test(mod.id)) {
    errors.push(`${where}: id must be a lowercase slug`);
  }
  if (!nonEmptyString(mod.displayName)) {
    errors.push(`${where}: displayName is required`);
  } else if (!/^Dirgha( |$)/.test(mod.displayName)) {
    errors.push(`${where}: displayName must start with "Dirgha" (no new brands)`);
  }
  if (!nonEmptyString(mod.repoAlias)) {
    errors.push(`${where}: repoAlias is required`);
  } else if (!ALLOWED_REPO_ALIASES.has(mod.repoAlias)) {
    errors.push(`${where}: repoAlias "${mod.repoAlias}" is not in the naming map`);
  }
  if (!nonEmptyString(mod.role)) errors.push(`${where}: role is required`);
  if (!ALLOWED_STATUSES.includes(mod.status)) {
    errors.push(`${where}: status must be built-in | bundled | separate`);
  }
  if (mod.version !== null && (typeof mod.version !== "string" || !SEMVER.test(mod.version))) {
    errors.push(`${where}: version must be semver or null`);
  }
  if (mod.version !== null && !nonEmptyString(mod.source)) {
    errors.push(`${where}: a recorded version requires a non-empty source`);
  }
  if (mod.version === null && mod.source !== null) {
    errors.push(`${where}: an unknown version (null) must have source null, not an invented source`);
  }
  if (!isValidDate(mod.verifiedAt)) {
    errors.push(`${where}: verifiedAt must be a YYYY-MM-DD date`);
  }
  if (!nonEmptyString(mod.license)) {
    errors.push(`${where}: license is required`);
  } else {
    const tokens = licenceTokens(mod.license);
    if (tokens.length === 0) {
      errors.push(`${where}: license "${mod.license}" is not a recognised SPDX expression`);
    }
    for (const token of tokens) {
      if (!ALLOWED_LICENCE_TOKENS.has(token)) {
        errors.push(`${where}: license token "${token}" is not an allowed permissive licence`);
      }
    }
  }
  if (!nonEmptyString(mod.install)) errors.push(`${where}: install hint is required`);
  validateDetect(mod.detect, where, errors);
  if (mod.commands !== undefined) {
    if (!Array.isArray(mod.commands) || mod.commands.some((c) => !nonEmptyString(c))) {
      errors.push(`${where}: commands must be an array of non-empty strings`);
    }
  }
}

function readJsonIfPresent(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function latestCompatibilityManifest(root) {
  const dir = path.join(root, "docs", "compatibility");
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => /^manifest-\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort();
  } catch {
    return null;
  }
  if (names.length === 0) return null;
  return { file: path.join(dir, names[names.length - 1]), data: readJsonIfPresent(path.join(dir, names[names.length - 1])) };
}

function checkKnownVersions(modules, root, errors) {
  const byId = new Map(modules.map((m) => [m.id, m]));
  const check = (id, expected, label) => {
    const mod = byId.get(id);
    if (!mod || expected === undefined || expected === null) return;
    if (mod.version === null) {
      errors.push(`module ${id}: known version ${expected} (${label}) is not recorded (version is null)`);
    } else if (mod.version !== expected) {
      errors.push(`module ${id}: version ${mod.version} does not match ${expected} (${label})`);
    }
  };

  const pkg = readJsonIfPresent(path.join(root, "package.json"));
  if (pkg && nonEmptyString(pkg.version)) {
    check("dirgha", pkg.version, "package.json");
    check("avatars", pkg.version, "package.json");
    check("receipts", pkg.version, "package.json");
  }

  const compat = latestCompatibilityManifest(root);
  if (compat && compat.data && compat.data.products) {
    const label = path.relative(root, compat.file);
    check("guard", compat.data.products.lokahi?.packageVersion, label);
    check("pay", compat.data.products.abundance?.packageVersion, label);
    check("scan", compat.data.products.arniko?.packageVersion, label);
  }

  const labSdk = readJsonIfPresent(path.join(root, "packages", "lab-sdk", "package.json"));
  if (labSdk && nonEmptyString(labSdk.version)) {
    check("lab", labSdk.version, "packages/lab-sdk/package.json");
    const packagesDir = path.join(root, "packages");
    try {
      for (const name of fs.readdirSync(packagesDir).filter((n) => n.startsWith("lab-")).sort()) {
        const other = readJsonIfPresent(path.join(packagesDir, name, "package.json"));
        if (other && nonEmptyString(other.version) && other.version !== labSdk.version) {
          errors.push(`packages/${name}/package.json: version ${other.version} drifts from lab-sdk ${labSdk.version}`);
        }
      }
    } catch {
      /* packages dir absent in a minimal fixture */
    }
  }
}

function checkSchema(root, errors) {
  const schemaPath = path.join(root, "design", "modules.schema.json");
  let schema;
  try {
    schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  } catch {
    errors.push("design/modules.schema.json: missing or unreadable module schema");
    return;
  }
  const moduleDef = schema?.$defs?.module;
  const required = new Set(Array.isArray(moduleDef?.required) ? moduleDef.required : []);
  for (const field of ["id", "displayName", "repoAlias", "status", "version", "source", "verifiedAt", "license", "install", "detect"]) {
    if (!required.has(field)) errors.push(`design/modules.schema.json: module.required is missing "${field}"`);
  }
  const statuses = moduleDef?.properties?.status?.enum;
  if (!Array.isArray(statuses) || statuses.join(",") !== ALLOWED_STATUSES.join(",")) {
    errors.push("design/modules.schema.json: status enum must match built-in | bundled | separate");
  }
}

function checkDocs(modules, root, errors) {
  const modulesDocPath = path.join(root, "docs", "MODULES.md");
  const releasesDocPath = path.join(root, "docs", "RELEASES.md");
  let modulesDoc = "";
  try {
    modulesDoc = fs.readFileSync(modulesDocPath, "utf8");
  } catch {
    errors.push("docs/MODULES.md: missing module map");
  }
  if (modulesDoc) {
    if (!modulesDoc.includes("modules.manifest.json")) {
      errors.push("docs/MODULES.md: must point to modules.manifest.json as the source of truth");
    }
    for (const mod of modules) {
      if (nonEmptyString(mod.id) && !modulesDoc.includes(mod.id)) {
        errors.push(`docs/MODULES.md: missing module id "${mod.id}"`);
      }
      if (nonEmptyString(mod.displayName) && !modulesDoc.includes(mod.displayName)) {
        errors.push(`docs/MODULES.md: missing module name "${mod.displayName}"`);
      }
    }
  }
  let releasesDoc = "";
  try {
    releasesDoc = fs.readFileSync(releasesDocPath, "utf8");
  } catch {
    errors.push("docs/RELEASES.md: missing release-train document");
  }
  if (releasesDoc) {
    if (!releasesDoc.includes("docs/compatibility/README.md")) {
      errors.push("docs/RELEASES.md: must point to docs/compatibility/README.md");
    }
    if (!releasesDoc.includes("modules.manifest.json")) {
      errors.push("docs/RELEASES.md: must explain how module versions are recorded in modules.manifest.json");
    }
  }
}

/**
 * Validate a parsed manifest. Returns { errors, warnings }.
 * `opts.root` selects the repository tree for known-version and docs checks.
 */
export function validateModulesManifest(manifest, opts = {}) {
  const root = opts.root ?? REPO_ROOT;
  const errors = [];
  const warnings = [];

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { errors: ["manifest: must be a JSON object"], warnings };
  }
  const allowedTop = new Set(["schema", "updatedAt", "modules"]);
  for (const key of Object.keys(manifest)) {
    if (!allowedTop.has(key)) errors.push(`manifest: unexpected field "${key}"`);
  }
  if (manifest.schema !== SCHEMA_ID) {
    errors.push(`manifest: schema must be "${SCHEMA_ID}"`);
  }
  if (!isValidDate(manifest.updatedAt)) {
    errors.push("manifest: updatedAt must be a YYYY-MM-DD date");
  }
  if (!Array.isArray(manifest.modules) || manifest.modules.length === 0) {
    errors.push("manifest: modules must be a non-empty array");
    return { errors, warnings };
  }

  const ids = new Set();
  const names = new Set();
  manifest.modules.forEach((mod, index) => {
    validateModule(mod, index, errors);
    if (mod && nonEmptyString(mod.id)) {
      if (ids.has(mod.id)) errors.push(`module ${mod.id}: duplicate id`);
      ids.add(mod.id);
    }
    if (mod && nonEmptyString(mod.displayName)) {
      if (names.has(mod.displayName)) errors.push(`module ${mod.displayName}: duplicate displayName`);
      names.add(mod.displayName);
    }
  });

  if (errors.length === 0 || opts.keepChecking) {
    checkKnownVersions(manifest.modules.filter((m) => m && typeof m === "object"), root, errors);
    if (opts.checkDocs !== false) {
      checkSchema(root, errors);
      checkDocs(manifest.modules.filter((m) => m && typeof m === "object"), root, errors);
    }
  }
  return { errors, warnings };
}

function parseArgs(argv) {
  const opts = { root: REPO_ROOT, manifest: null, checkDocs: true, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--manifest") opts.manifest = argv[++i];
    else if (arg === "--root") opts.root = path.resolve(argv[++i] ?? "");
    else if (arg === "--no-docs") opts.checkDocs = false;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/check-modules-manifest.mjs [--manifest <path>] [--root <dir>] [--no-docs] [--json]");
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = path.resolve(opts.root);
  const manifestPath = opts.manifest
    ? path.resolve(opts.manifest)
    : path.join(root, "modules.manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    console.error(`modules manifest failed: cannot read ${manifestPath}: ${err.message}`);
    process.exit(1);
  }
  const { errors, warnings } = validateModulesManifest(manifest, {
    root,
    checkDocs: opts.checkDocs,
  });
  if (opts.json) {
    console.log(JSON.stringify({
      ok: errors.length === 0,
      manifest: manifestPath,
      modules: Array.isArray(manifest.modules) ? manifest.modules.length : 0,
      errors,
      warnings,
    }, null, 2));
  } else if (errors.length === 0) {
    console.log(`modules manifest ok: ${manifest.modules.length} module(s)`);
    for (const warning of warnings) console.warn(`warning: ${warning}`);
  } else {
    console.error("modules manifest failed:");
    for (const error of errors) console.error(`- ${error}`);
  }
  process.exit(errors.length === 0 ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
