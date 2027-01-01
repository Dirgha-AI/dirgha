/**
 * Declarative plugin manifests + install lifecycle.
 *
 * A plugin is a directory under the plugin root (`~/.dirgha/plugins` by
 * default) holding a validated `manifest.json` and a `state.json`:
 *
 *   {
 *     "name": "team-tools",
 *     "version": "1.0.0",
 *     "description": "Custom tools for the team",
 *     "tools": [{ "name": "deploy", "description": "Deploy to staging" }],
 *     "permissions": ["fs:read", "shell"]
 *   }
 *
 * `install()` accepts a local manifest path, validates it strictly
 * (unknown fields, bad names/versions, duplicate tools, unknown
 * permissions are all rejected before anything is written), and records
 * the plugin. A plugin is only enabled when every permission it declares
 * is allowed by the manager's policy; `enable()` fails closed with
 * `PluginPermissionError` otherwise, and `authorize()` is the runtime
 * gate a tool call must pass.
 */

import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const PLUGIN_PERMISSIONS = [
  "fs:read",
  "fs:write",
  "shell",
  "network",
  "notifications",
  "mcp",
] as const;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

export interface PluginToolSpec {
  name: string;
  description: string;
}

export interface PluginManifest {
  name: string;
  version: string;
  description?: string;
  tools: PluginToolSpec[];
  permissions: PluginPermission[];
}

export type ManifestValidation =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; errors: string[] };

const MANIFEST_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MANIFEST_KEYS = new Set([
  "name",
  "version",
  "description",
  "tools",
  "permissions",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strictly validate an untrusted manifest object. */
export function validatePluginManifest(raw: unknown): ManifestValidation {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ["manifest must be a JSON object"] };
  }
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_KEYS.has(key)) errors.push(`unknown field "${key}"`);
  }

  const name = raw.name;
  if (typeof name !== "string" || !MANIFEST_NAME_RE.test(name)) {
    errors.push(
      'name must be 1-64 chars of lowercase letters, digits, "-" or "_"',
    );
  }

  const version = raw.version;
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    errors.push("version must be a semver string like 1.2.3");
  }

  const description = raw.description;
  if (
    description !== undefined &&
    (typeof description !== "string" || description.length > 500)
  ) {
    errors.push("description must be a string of at most 500 chars");
  }

  const tools: PluginToolSpec[] = [];
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) {
      errors.push("tools must be an array");
    } else {
      const seen = new Set<string>();
      raw.tools.forEach((entry, index) => {
        if (!isPlainObject(entry)) {
          errors.push(`tools[${index}] must be an object`);
          return;
        }
        const toolName = entry.name;
        const toolDescription = entry.description;
        if (typeof toolName !== "string" || !TOOL_NAME_RE.test(toolName)) {
          errors.push(`tools[${index}].name is invalid`);
          return;
        }
        if (seen.has(toolName)) {
          errors.push(`duplicate tool name "${toolName}"`);
          return;
        }
        seen.add(toolName);
        if (
          typeof toolDescription !== "string" ||
          toolDescription.length === 0 ||
          toolDescription.length > 500
        ) {
          errors.push(
            `tools[${index}].description must be 1-500 chars`,
          );
          return;
        }
        tools.push({ name: toolName, description: toolDescription });
      });
    }
  }

  const permissions: PluginPermission[] = [];
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) {
      errors.push("permissions must be an array");
    } else {
      const seen = new Set<string>();
      for (const permission of raw.permissions) {
        if (
          typeof permission !== "string" ||
          !(PLUGIN_PERMISSIONS as readonly string[]).includes(permission)
        ) {
          errors.push(
            `unknown permission "${String(permission)}" (allowed: ${PLUGIN_PERMISSIONS.join(", ")})`,
          );
          continue;
        }
        if (seen.has(permission)) {
          errors.push(`duplicate permission "${permission}"`);
          continue;
        }
        seen.add(permission);
        permissions.push(permission as PluginPermission);
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    manifest: {
      name: name as string,
      version: version as string,
      ...(description !== undefined ? { description: description as string } : {}),
      tools,
      permissions,
    },
  };
}

export class PluginManifestError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid plugin manifest: ${errors.join("; ")}`);
    this.name = "PluginManifestError";
    this.errors = errors;
  }
}

export class PluginPermissionError extends Error {
  readonly missing: PluginPermission[];
  constructor(name: string, missing: PluginPermission[]) {
    super(
      `Plugin "${name}" requires permission(s) not allowed by policy: ${missing.join(", ")}`,
    );
    this.name = "PluginPermissionError";
    this.missing = missing;
  }
}

export interface InstalledPlugin {
  manifest: PluginManifest;
  enabled: boolean;
  installedAt: string;
  source: string;
}

interface PluginState {
  enabled: boolean;
  installedAt: string;
  source: string;
}

export interface PluginManagerOptions {
  /** Directory that holds one subdirectory per plugin. */
  rootDir: string;
  /** Policy allowlist. Defaults to every known permission. */
  allowedPermissions?: readonly PluginPermission[];
  /** Clock seam for deterministic tests. */
  now?: () => Date;
}

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  return JSON.parse(text) as unknown;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export class PluginManager {
  private readonly rootDir: string;
  private readonly allowed: Set<PluginPermission>;
  private readonly now: () => Date;

  constructor(opts: PluginManagerOptions) {
    this.rootDir = opts.rootDir;
    this.allowed = new Set(opts.allowedPermissions ?? PLUGIN_PERMISSIONS);
    this.now = opts.now ?? (() => new Date());
  }

  private pluginDir(name: string): string {
    if (!MANIFEST_NAME_RE.test(name)) {
      throw new Error(`Invalid plugin name: "${name}"`);
    }
    return join(this.rootDir, name);
  }

  private missingPermissions(manifest: PluginManifest): PluginPermission[] {
    return manifest.permissions.filter((p) => !this.allowed.has(p));
  }

  private async readPlugin(
    name: string,
  ): Promise<InstalledPlugin | undefined> {
    const dir = this.pluginDir(name);
    try {
      const rawManifest = await readJson(join(dir, "manifest.json"));
      const validation = validatePluginManifest(rawManifest);
      if (!validation.ok) return undefined;
      const state = (await readJson(join(dir, "state.json"))) as PluginState;
      if (typeof state.enabled !== "boolean") return undefined;
      return {
        manifest: validation.manifest,
        enabled: state.enabled,
        installedAt:
          typeof state.installedAt === "string" ? state.installedAt : "",
        source: typeof state.source === "string" ? state.source : "",
      };
    } catch {
      return undefined;
    }
  }

  private async writePlugin(
    manifest: PluginManifest,
    state: PluginState,
  ): Promise<void> {
    const dir = this.pluginDir(manifest.name);
    await mkdir(dir, { recursive: true });
    await writeJsonAtomic(join(dir, "manifest.json"), manifest);
    await writeJsonAtomic(join(dir, "state.json"), state);
  }

  /**
   * Install (or reinstall) from a local manifest path. Invalid manifests
   * throw `PluginManifestError` and write nothing. Reinstalling keeps the
   * previous enabled flag only when the new manifest's permissions are
   * still allowed; otherwise the plugin lands disabled.
   */
  async install(manifestPath: string): Promise<InstalledPlugin> {
    let raw: unknown;
    try {
      raw = await readJson(manifestPath);
    } catch (err) {
      throw new PluginManifestError([
        `cannot read manifest at ${manifestPath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      ]);
    }
    const validation = validatePluginManifest(raw);
    if (!validation.ok) throw new PluginManifestError(validation.errors);
    return this.installResolved(validation.manifest, manifestPath);
  }

  /**
   * Install an already-validated manifest. `source` records where the
   * manifest came from (a file path, or `npm:<name>@<version>`).
   * Reinstalling keeps the previous enabled flag only when the new
   * manifest's permissions are still allowed; otherwise it lands disabled.
   */
  async installResolved(
    manifest: PluginManifest,
    source: string,
  ): Promise<InstalledPlugin> {
    const existing = await this.readPlugin(manifest.name);
    const permissionsOk = this.missingPermissions(manifest).length === 0;
    const enabled = permissionsOk && (existing?.enabled ?? true);
    const state: PluginState = {
      enabled,
      installedAt: existing?.installedAt ?? this.now().toISOString(),
      source,
    };
    await this.writePlugin(manifest, state);
    return { manifest, enabled, installedAt: state.installedAt, source: state.source };
  }

  /** Directory holding one installed plugin (validates the name). */
  pluginRoot(name: string): string {
    return this.pluginDir(name);
  }

  async get(name: string): Promise<InstalledPlugin | undefined> {
    return this.readPlugin(name);
  }

  async list(): Promise<InstalledPlugin[]> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.rootDir);
    } catch {
      return [];
    }
    const plugins: InstalledPlugin[] = [];
    for (const name of entries.sort()) {
      if (!MANIFEST_NAME_RE.test(name)) continue;
      const plugin = await this.readPlugin(name);
      if (plugin) plugins.push(plugin);
    }
    return plugins;
  }

  /** Enable a plugin. Fails closed when policy does not allow its permissions. */
  async enable(name: string): Promise<InstalledPlugin> {
    const plugin = await this.readPlugin(name);
    if (!plugin) throw new Error(`Plugin "${name}" is not installed`);
    const missing = this.missingPermissions(plugin.manifest);
    if (missing.length > 0) throw new PluginPermissionError(name, missing);
    const state: PluginState = {
      enabled: true,
      installedAt: plugin.installedAt,
      source: plugin.source,
    };
    await this.writePlugin(plugin.manifest, state);
    return { ...plugin, enabled: true };
  }

  async disable(name: string): Promise<InstalledPlugin> {
    const plugin = await this.readPlugin(name);
    if (!plugin) throw new Error(`Plugin "${name}" is not installed`);
    const state: PluginState = {
      enabled: false,
      installedAt: plugin.installedAt,
      source: plugin.source,
    };
    await this.writePlugin(plugin.manifest, state);
    return { ...plugin, enabled: false };
  }

  /** Remove the plugin directory. Returns false when it was not installed. */
  async uninstall(name: string): Promise<boolean> {
    const dir = this.pluginDir(name);
    const plugin = await this.readPlugin(name);
    if (!plugin) return false;
    await rm(dir, { recursive: true, force: true });
    return true;
  }

  /**
   * Runtime gate: the plugin must be enabled, declare the permission,
   * and policy must allow it.
   */
  async authorize(name: string, permission: PluginPermission): Promise<boolean> {
    if (!this.allowed.has(permission)) return false;
    const plugin = await this.readPlugin(name);
    if (!plugin || !plugin.enabled) return false;
    return plugin.manifest.permissions.includes(permission);
  }

  /** Tools contributed by enabled plugins whose permissions pass policy. */
  async listEnabledTools(): Promise<
    Array<{ plugin: string; tool: PluginToolSpec }>
  > {
    const out: Array<{ plugin: string; tool: PluginToolSpec }> = [];
    for (const plugin of await this.list()) {
      if (!plugin.enabled) continue;
      if (this.missingPermissions(plugin.manifest).length > 0) continue;
      for (const tool of plugin.manifest.tools) {
        out.push({ plugin: plugin.manifest.name, tool });
      }
    }
    return out;
  }
}
