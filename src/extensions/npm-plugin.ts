/**
 * Install declarative plugins from npm packages.
 *
 *   dirgha plugin add <npm-pkg>      fetch, scan, install, lock
 *   dirgha plugin update [name]      re-resolve and reinstall newer versions
 *   dirgha plugin check [name]       compare installed plugins with the lockfile
 *
 * A plugin package ships a `manifest.json` (the same manifest
 * `dirgha plugin install` reads from disk) plus optional runtime files.
 * Before anything is written the tarball is integrity-checked against
 * the registry's `dist.integrity` and every text file is run through
 * the shipped skill scanner; a `block` verdict fails the install.
 * Installed versions are recorded in `plugins.lock.json` next to the
 * plugin directories.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  PluginManager,
  PluginManifestError,
  validatePluginManifest,
  type PluginManifest,
  type PluginPermission,
} from "./manifest.js";
import { extractTarball, TarballError, type TarballFile } from "./npm-tarball.js";
import {
  scanSkillBody,
  type Finding as ScanFinding,
  type Severity,
  type Verdict,
} from "../security/skill-scanner.js";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

export interface NpmPackageSpec {
  name: string;
  range: string | null;
}

const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

export function parseNpmSpec(spec: string): NpmPackageSpec {
  const trimmed = spec.trim();
  if (trimmed.length === 0) throw new Error("missing npm package name");
  const at = trimmed.indexOf("@", trimmed.startsWith("@") ? 1 : 0);
  const name = at === -1 ? trimmed : trimmed.slice(0, at);
  const range = at === -1 ? null : trimmed.slice(at + 1).trim() || null;
  if (!NPM_NAME_RE.test(name)) {
    throw new Error(`invalid npm package name "${name}"`);
  }
  return { name, range };
}

export function registryFromEnv(
  env: Record<string, string | undefined> = process.env,
): string {
  const configured =
    env["DIRGHA_NPM_REGISTRY"] ?? env["npm_config_registry"] ?? "";
  const trimmed = configured.trim();
  return trimmed.length > 0 ? trimmed.replace(/\/+$/, "") : DEFAULT_NPM_REGISTRY;
}

interface RegistryMetadata {
  "dist-tags"?: Record<string, string>;
  versions?: Record<string, { dist?: { tarball?: string; integrity?: string; shasum?: string } }>;
}

export interface ResolvedNpmPlugin {
  name: string;
  version: string;
  tarball: string;
  integrity: string | null;
}

const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

export interface PluginPackageFinding {
  file: string;
  rule: string;
  severity: Severity;
}

export interface PluginPackageScan {
  verdict: Verdict;
  findings: PluginPackageFinding[];
  scannedFiles: number;
}

function isText(data: Buffer): boolean {
  const probe = data.subarray(0, Math.min(data.length, 512));
  for (const byte of probe) {
    if (byte === 0) return false;
  }
  return true;
}

/** Run the shipped skill scanner over every text file in the package. */
export function scanPluginPackage(files: readonly TarballFile[]): PluginPackageScan {
  const findings: PluginPackageFinding[] = [];
  let scannedFiles = 0;

  const pkgFile = files.find((f) => f.path === "package.json");
  if (pkgFile) {
    try {
      const parsed = JSON.parse(pkgFile.data.toString("utf8")) as {
        scripts?: Record<string, unknown>;
      };
      for (const script of INSTALL_SCRIPTS) {
        if (parsed.scripts && typeof parsed.scripts[script] === "string") {
          findings.push({ file: "package.json", rule: "install_script", severity: "high" });
        }
      }
    } catch {
      findings.push({ file: "package.json", rule: "unreadable_package_json", severity: "medium" });
    }
  }

  let verdict: Verdict = "allow";
  const weaken = (next: Verdict) => {
    if (next === "block") verdict = "block";
    else if (next === "warn" && verdict === "allow") verdict = "warn";
  };

  for (const file of files) {
    if (file.data.length > 128 * 1024 || !isText(file.data)) continue;
    scannedFiles += 1;
    const scan = scanSkillBody(file.data.toString("utf8"));
    weaken(scan.verdict);
    for (const finding of scan.findings as ScanFinding[]) {
      findings.push({
        file: file.path,
        rule: finding.rule,
        severity: finding.severity,
      });
    }
  }

  const critical = findings.filter((f) => f.severity === "critical").length;
  const high = findings.filter((f) => f.severity === "high").length;
  if (critical > 0 || high >= 2) verdict = "block";
  else if (high === 1 || findings.some((f) => f.severity === "medium")) weaken("warn");

  return { verdict, findings, scannedFiles };
}

export class PluginScanError extends Error {
  readonly scan: PluginPackageScan;
  constructor(name: string, scan: PluginPackageScan) {
    const top = scan.findings[0];
    super(
      `Plugin package "${name}" failed the install security scan (${scan.verdict}${
        top ? `: ${top.rule} in ${top.file}` : ""
      })`,
    );
    this.name = "PluginScanError";
    this.scan = scan;
  }
}

export class PluginIntegrityError extends Error {
  constructor(name: string, expected: string) {
    super(`Plugin package "${name}" does not match its published integrity ${expected}`);
    this.name = "PluginIntegrityError";
  }
}

export function verifyIntegrity(
  data: Buffer,
  integrity: string | null,
  shasum?: string,
): boolean {
  if (integrity) {
    const [algorithm, encoded] = integrity.split("-", 2);
    if (!algorithm || !encoded) return false;
    const hash = createHash(algorithm).update(data).digest("base64");
    return hash === encoded;
  }
  if (shasum) {
    return createHash("sha1").update(data).digest("hex") === shasum;
  }
  return true;
}

export async function resolveNpmPlugin(
  spec: string,
  options: { registry?: string; fetchImpl?: typeof fetch } = {},
): Promise<ResolvedNpmPlugin> {
  const { name, range } = parseNpmSpec(spec);
  const registry = (options.registry ?? DEFAULT_NPM_REGISTRY).replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  const url = `${registry}/${encodeURIComponent(name)}`;
  const response = await doFetch(url, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`npm registry ${url} answered ${response.status}`);
  }
  const metadata = (await response.json()) as RegistryMetadata;
  const versions = metadata.versions ?? {};
  const tags = metadata["dist-tags"] ?? {};

  let version: string | undefined;
  if (!range || range === "latest") {
    version = tags["latest"];
  } else if (versions[range]) {
    version = range;
  } else if (tags[range]) {
    version = tags[range];
  }
  if (!version || !versions[version]) {
    throw new Error(
      `no npm version of "${name}" matches "${range ?? "latest"}"`,
    );
  }
  const dist = versions[version]?.dist ?? {};
  if (!dist.tarball) {
    throw new Error(`npm metadata for "${name}@${version}" has no tarball url`);
  }
  return {
    name,
    version,
    tarball: dist.tarball,
    integrity: dist.integrity ?? (dist.shasum ? `sha1-${Buffer.from(dist.shasum, "hex").toString("base64")}` : null),
  };
}

export interface NpmPluginLockEntry {
  name: string;
  version: string;
  registry: string;
  tarball: string;
  integrity: string | null;
  installedAt: string;
  scan: Verdict;
}

export interface NpmPluginLock {
  version: 1;
  plugins: Record<string, NpmPluginLockEntry>;
}

export function lockfilePath(rootDir: string): string {
  return join(rootDir, "plugins.lock.json");
}

async function readLock(rootDir: string): Promise<NpmPluginLock> {
  try {
    const raw = JSON.parse(await readFile(lockfilePath(rootDir), "utf8")) as Partial<NpmPluginLock>;
    if (raw && typeof raw === "object" && raw.plugins && typeof raw.plugins === "object") {
      return { version: 1, plugins: raw.plugins as Record<string, NpmPluginLockEntry> };
    }
  } catch {
    // no lockfile yet
  }
  return { version: 1, plugins: {} };
}

async function writeLock(rootDir: string, lock: NpmPluginLock): Promise<void> {
  await mkdir(rootDir, { recursive: true });
  const path = lockfilePath(rootDir);
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, ...pre] = v.split("-");
    const nums = (core ?? "0").split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { nums, pre: pre.join("-") };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (left.nums[i] ?? 0) - (right.nums[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === "") return 1;
  if (right.pre === "") return -1;
  return left.pre > right.pre ? 1 : -1;
}

export interface AddPluginResult {
  name: string;
  manifestName: string;
  version: string;
  previousVersion: string | null;
  enabled: boolean;
  scan: PluginPackageScan;
  files: string[];
}

export interface UpdatePluginResult {
  name: string;
  from: string;
  to: string;
  updated: boolean;
}

export type CheckStatus = "ok" | "missing" | "drifted";

export interface CheckPluginResult {
  name: string;
  status: CheckStatus;
  locked: string;
  installed: string | null;
  latest: string | null;
  error?: string;
}

export interface NpmPluginInstallerOptions {
  rootDir: string;
  registry?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  allowedPermissions?: readonly PluginPermission[];
  maxTarballBytes?: number;
}

const RUNTIME_FILES = ["index.mjs", "index.js"];

export class NpmPluginInstaller {
  private readonly manager: PluginManager;
  private readonly registry: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly maxTarballBytes: number;

  constructor(private readonly opts: NpmPluginInstallerOptions) {
    this.manager = new PluginManager({
      rootDir: opts.rootDir,
      ...(opts.allowedPermissions !== undefined
        ? { allowedPermissions: opts.allowedPermissions }
        : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });
    this.registry = (opts.registry ?? DEFAULT_NPM_REGISTRY).replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => new Date());
    this.maxTarballBytes = opts.maxTarballBytes ?? 32 * 1024 * 1024;
  }

  get plugins(): PluginManager {
    return this.manager;
  }

  async add(spec: string): Promise<AddPluginResult> {
    const resolved = await resolveNpmPlugin(spec, {
      registry: this.registry,
      fetchImpl: this.fetchImpl,
    });
    const lock = await readLock(this.opts.rootDir);
    const previous = lock.plugins[resolved.name]?.version ?? null;

    const response = await this.fetchImpl(resolved.tarball);
    if (!response.ok) {
      throw new Error(`tarball ${resolved.tarball} answered ${response.status}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > this.maxTarballBytes) {
      throw new TarballError(`tarball is ${buffer.length} bytes (limit ${this.maxTarballBytes})`);
    }
    if (!verifyIntegrity(buffer, resolved.integrity)) {
      throw new PluginIntegrityError(resolved.name, resolved.integrity ?? "unknown");
    }

    const files = extractTarball(buffer);
    const scan = scanPluginPackage(files);
    if (scan.verdict === "block") {
      throw new PluginScanError(resolved.name, scan);
    }

    const manifestFile = files.find((f) => f.path === "manifest.json");
    if (!manifestFile) {
      throw new PluginManifestError(["package does not ship a manifest.json"]);
    }
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(manifestFile.data.toString("utf8")) as unknown;
    } catch (err) {
      throw new PluginManifestError([
        `manifest.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      ]);
    }
    const validation = validatePluginManifest(rawManifest);
    if (!validation.ok) throw new PluginManifestError(validation.errors);
    const manifest: PluginManifest = validation.manifest;

    const installed = await this.manager.installResolved(
      manifest,
      `npm:${resolved.name}@${resolved.version}`,
    );

    const pluginDir = this.manager.pluginRoot(manifest.name);
    for (const runtime of RUNTIME_FILES) {
      const file = files.find((f) => f.path === runtime);
      if (file) await writeFile(join(pluginDir, runtime), file.data);
    }

    lock.plugins[resolved.name] = {
      name: resolved.name,
      version: resolved.version,
      registry: this.registry,
      tarball: resolved.tarball,
      integrity: resolved.integrity,
      installedAt: this.now().toISOString(),
      scan: scan.verdict,
    };
    await writeLock(this.opts.rootDir, lock);

    return {
      name: resolved.name,
      manifestName: manifest.name,
      version: resolved.version,
      previousVersion: previous,
      enabled: installed.enabled,
      scan,
      files: files.map((f) => f.path),
    };
  }

  async update(name?: string): Promise<UpdatePluginResult[]> {
    const lock = await readLock(this.opts.rootDir);
    const names = name ? [name] : Object.keys(lock.plugins).sort();
    if (name && !lock.plugins[name]) {
      throw new Error(`Plugin "${name}" is not in the plugin lockfile`);
    }
    const results: UpdatePluginResult[] = [];
    for (const plugin of names) {
      const entry = lock.plugins[plugin];
      if (!entry) continue;
      const latest = await resolveNpmPlugin(entry.name, {
        registry: this.registry,
        fetchImpl: this.fetchImpl,
      });
      if (compareSemver(latest.version, entry.version) <= 0) {
        results.push({ name: entry.name, from: entry.version, to: entry.version, updated: false });
        continue;
      }
      const added = await this.add(`${entry.name}@${latest.version}`);
      results.push({ name: entry.name, from: entry.version, to: added.version, updated: true });
    }
    return results;
  }

  async check(name?: string): Promise<CheckPluginResult[]> {
    const lock = await readLock(this.opts.rootDir);
    const names = name ? [name] : Object.keys(lock.plugins).sort();
    if (name && !lock.plugins[name]) {
      throw new Error(`Plugin "${name}" is not in the plugin lockfile`);
    }
    const results: CheckPluginResult[] = [];
    for (const plugin of names) {
      const entry = lock.plugins[plugin];
      if (!entry) continue;
      const installed = await this.manager.get(entry.name);
      let latest: string | null = null;
      let error: string | undefined;
      try {
        latest = (
          await resolveNpmPlugin(entry.name, {
            registry: this.registry,
            fetchImpl: this.fetchImpl,
          })
        ).version;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      const status: CheckStatus = !installed
        ? "missing"
        : installed.manifest.version !== entry.version
          ? "drifted"
          : "ok";
      results.push({
        name: entry.name,
        status,
        locked: entry.version,
        installed: installed?.manifest.version ?? null,
        latest,
        ...(error !== undefined ? { error } : {}),
      });
    }
    return results;
  }
}
