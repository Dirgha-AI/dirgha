/**
 * `dirgha plugin` — install and manage declarative plugins.
 *
 *   dirgha plugin install <manifest.json>
 *   dirgha plugin add <npm-pkg>
 *   dirgha plugin update [name]
 *   dirgha plugin check [name]
 *   dirgha plugin list
 *   dirgha plugin enable <name>
 *   dirgha plugin disable <name>
 *   dirgha plugin uninstall <name>
 *   dirgha plugin tools
 *
 * Plugins live under `~/.dirgha/plugins/<name>/` (override with
 * `DIRGHA_PLUGINS_DIR`). A manifest is validated strictly before
 * anything is written; enabling a plugin whose permissions exceed the
 * local policy fails closed.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand } from "./index.js";
import {
  PluginManager,
  PluginManifestError,
  PluginPermissionError,
  PLUGIN_PERMISSIONS,
  type PluginPermission,
} from "../../extensions/manifest.js";
import {
  NpmPluginInstaller,
  PluginScanError,
  registryFromEnv,
} from "../../extensions/npm-plugin.js";

function usage(): string {
  return [
    "usage: dirgha plugin <command>",
    "",
    "  install <manifest.json>     Validate and install from a local manifest",
    "  add <npm-pkg[@version]>     Install a plugin package from npm (scanned)",
    "  update [name]               Reinstall locked plugins that have a newer version",
    "  check [name]                Compare installed plugins with the lockfile",
    "  list                        List installed plugins",
    "  enable <name>               Enable a plugin (permission-gated)",
    "  disable <name>              Disable a plugin",
    "  uninstall <name>            Remove an installed plugin",
    "  tools                       List tools from enabled plugins",
    "",
    `Known permissions: ${PLUGIN_PERMISSIONS.join(", ")}`,
  ].join("\n");
}

export function pluginsRootDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env["DIRGHA_PLUGINS_DIR"];
  if (override && override.trim().length > 0) return override;
  return join(homedir(), ".dirgha", "plugins");
}

function parseAllowed(env: Record<string, string | undefined>): PluginPermission[] | undefined {
  const raw = env["DIRGHA_PLUGIN_ALLOW_PERMISSIONS"];
  if (!raw) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is PluginPermission =>
      (PLUGIN_PERMISSIONS as readonly string[]).includes(s),
    );
}

function managerFor(
  cwd: string,
  env: Record<string, string | undefined>,
): PluginManager {
  void cwd;
  const allowed = parseAllowed(env);
  return new PluginManager({
    rootDir: pluginsRootDir(env),
    ...(allowed !== undefined ? { allowedPermissions: allowed } : {}),
  });
}

function installerFor(
  cwd: string,
  env: Record<string, string | undefined>,
): NpmPluginInstaller {
  void cwd;
  const allowed = parseAllowed(env);
  return new NpmPluginInstaller({
    rootDir: pluginsRootDir(env),
    registry: registryFromEnv(env),
    ...(allowed !== undefined ? { allowedPermissions: allowed } : {}),
  });
}

function errorMessage(err: unknown): string {
  if (err instanceof PluginManifestError) {
    return `invalid manifest:\n  - ${err.errors.join("\n  - ")}`;
  }
  if (err instanceof PluginPermissionError) {
    return `${err.message}. Allowed permissions: ${PLUGIN_PERMISSIONS.join(", ")}`;
  }
  if (err instanceof PluginScanError) {
    const lines = err.scan.findings
      .slice(0, 3)
      .map((finding) => `${finding.file}: ${finding.rule} (${finding.severity})`);
    return lines.length > 0 ? `${err.message}\n  - ${lines.join("\n  - ")}` : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

export const pluginSubcommand: Subcommand = {
  name: "plugin",
  description: "Install, list, enable, disable or uninstall declarative plugins",
  async run(argv, ctx): Promise<number> {
    if (argv.length === 0 || argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
      stdout.write(`${usage()}\n`);
      return argv.length === 0 ? 1 : 0;
    }

    const manager = managerFor(ctx.cwd, process.env);
    const [op, ...rest] = argv;

    try {
      switch (op) {
        case "install": {
          const manifestPath = rest[0];
          if (!manifestPath) {
            stderr.write(`Missing manifest path.\n${usage()}\n`);
            return 1;
          }
          const plugin = await manager.install(manifestPath);
          stdout.write(
            `Installed ${plugin.manifest.name}@${plugin.manifest.version} (${plugin.enabled ? "enabled" : "disabled — permissions not allowed"}).\n`,
          );
          return 0;
        }
        case "add": {
          const spec = rest.find((arg) => !arg.startsWith("--"));
          if (!spec) {
            stderr.write(`Missing npm package name.\n${usage()}\n`);
            return 1;
          }
          const installer = installerFor(ctx.cwd, process.env);
          const result = await installer.add(spec);
          if (rest.includes("--json")) {
            stdout.write(`${JSON.stringify(result)}\n`);
            return 0;
          }
          stdout.write(
            `Installed ${result.name}@${result.version} as plugin "${result.manifestName}" (${
              result.enabled ? "enabled" : "disabled — permissions not allowed"
            }; scan ${result.scan.verdict}, ${result.scan.findings.length} findings, ${result.files.length} files).\n`,
          );
          return 0;
        }
        case "update": {
          const name = rest.find((arg) => !arg.startsWith("--"));
          const installer = installerFor(ctx.cwd, process.env);
          const results = await installer.update(name);
          if (results.length === 0) {
            stdout.write("No npm plugins locked. Run `dirgha plugin add <npm-pkg>` first.\n");
            return 0;
          }
          for (const result of results) {
            stdout.write(
              result.updated
                ? `Updated ${result.name} ${result.from} → ${result.to}.\n`
                : `${result.name} is already at ${result.from}.\n`,
            );
          }
          return 0;
        }
        case "check": {
          const name = rest.find((arg) => !arg.startsWith("--"));
          const installer = installerFor(ctx.cwd, process.env);
          const results = await installer.check(name);
          if (results.length === 0) {
            stdout.write("No npm plugins locked. Run `dirgha plugin add <npm-pkg>` first.\n");
            return 0;
          }
          let broken = 0;
          for (const result of results) {
            if (result.status !== "ok") broken += 1;
            const update = result.latest && result.latest !== result.locked
              ? `  latest=${result.latest}`
              : "";
            stdout.write(
              `${result.name}  ${result.status}  locked=${result.locked}  installed=${
                result.installed ?? "none"
              }${update}${result.error ? `  (registry: ${result.error})` : ""}\n`,
            );
          }
          return broken === 0 ? 0 : 1;
        }
        case "list": {
          const plugins = await manager.list();
          if (plugins.length === 0) {
            stdout.write("No plugins installed.\n");
            return 0;
          }
          for (const plugin of plugins) {
            const perms = plugin.manifest.permissions.length > 0
              ? plugin.manifest.permissions.join(",")
              : "none";
            stdout.write(
              `${plugin.manifest.name}@${plugin.manifest.version}  ${plugin.enabled ? "enabled" : "disabled"}  permissions=${perms}  tools=${plugin.manifest.tools.length}\n`,
            );
          }
          return 0;
        }
        case "enable": {
          const name = rest[0];
          if (!name) {
            stderr.write(`Missing plugin name.\n${usage()}\n`);
            return 1;
          }
          await manager.enable(name);
          stdout.write(`Enabled ${name}.\n`);
          return 0;
        }
        case "disable": {
          const name = rest[0];
          if (!name) {
            stderr.write(`Missing plugin name.\n${usage()}\n`);
            return 1;
          }
          await manager.disable(name);
          stdout.write(`Disabled ${name}.\n`);
          return 0;
        }
        case "uninstall": {
          const name = rest[0];
          if (!name) {
            stderr.write(`Missing plugin name.\n${usage()}\n`);
            return 1;
          }
          const removed = await manager.uninstall(name);
          stdout.write(removed ? `Uninstalled ${name}.\n` : `Plugin "${name}" is not installed.\n`);
          return removed ? 0 : 1;
        }
        case "tools": {
          const tools = await manager.listEnabledTools();
          if (tools.length === 0) {
            stdout.write("No enabled plugin tools.\n");
            return 0;
          }
          for (const { plugin, tool } of tools) {
            stdout.write(`${plugin}.${tool.name}  ${tool.description}\n`);
          }
          return 0;
        }
        default:
          stderr.write(`Unknown plugin command "${op}".\n${usage()}\n`);
          return 1;
      }
    } catch (err) {
      stderr.write(`${errorMessage(err)}\n`);
      return 1;
    }
  },
};
