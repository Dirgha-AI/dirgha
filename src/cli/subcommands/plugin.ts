/**
 * `dirgha plugin` — install and manage declarative plugins.
 *
 *   dirgha plugin install <manifest.json>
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

function usage(): string {
  return [
    "usage: dirgha plugin <command>",
    "",
    "  install <manifest.json>     Validate and install from a local manifest",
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

function errorMessage(err: unknown): string {
  if (err instanceof PluginManifestError) {
    return `invalid manifest:\n  - ${err.errors.join("\n  - ")}`;
  }
  if (err instanceof PluginPermissionError) {
    return `${err.message}. Allowed permissions: ${PLUGIN_PERMISSIONS.join(", ")}`;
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
