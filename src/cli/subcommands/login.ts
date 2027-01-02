/**
 * `dirgha login` — interactive sign-in.
 *
 * Two flows:
 *   - Default: device-code sign-in to the dirgha gateway.
 *   - `--provider=<name>`: BYOK flow that stores a per-provider API
 *     key in `~/.dirgha/keys.json` (mode 0600) so dirgha doesn't need
 *     a gateway account at all. The key is read first from
 *     `--key=<value>`, otherwise from a hidden stdin prompt.
 *
 * Non-REPL variant of the `/login` slash command. Returns POSIX exit codes.
 */

import { stdin, stdout, stderr } from "node:process";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  pollDeviceAuth,
  saveToken,
  startDeviceAuth,
} from "../../integrations/device-auth.js";
import { defaultTheme, style } from "../../tui/theme.js";
import { writePrivateFile } from "../../utils/fs.js";
import {
  findProviderById,
  findProviderByEnv,
  listProviders,
} from "../../auth/providers.js";
import type { Subcommand } from "./index.js";

function print(line: string): void {
  stdout.write(`${line}\n`);
}

function parseFlag(argv: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === `--${name}` && i + 1 < argv.length) return argv[i + 1];
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  return undefined;
}

function keyStorePath(): string {
  return join(homedir(), ".dirgha", "keys.json");
}

function controlPlaneConfigPath(): string {
  return join(homedir(), ".dirgha", "control-plane.json");
}

interface ControlPlaneMe {
  user?: { email?: string };
  workspaces?: Array<{ id?: string }>;
}

interface DeploymentDiscovery {
  apiBase: string;
  openapi: string;
}

/** Short timeout for the public discovery probe; sign-in never waits on it. */
const DISCOVERY_TIMEOUT_MS = 5000;

/**
 * Fetch the deployment's public capability document. `null` covers every
 * "not there" outcome — 404 on an older deployment, a network failure, a
 * timeout or a body that is not discovery JSON — and the caller treats it as
 * "keep the direct token check", never as a sign-in failure.
 */
async function fetchDeploymentDiscovery(base: string): Promise<DeploymentDiscovery | null> {
  let response: Response;
  try {
    response = await fetch(`${base}/.well-known/dirgha.json`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  const api =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as { api?: { base?: unknown; openapi?: unknown } }).api
      : undefined;
  if (typeof api !== "object" || api === null || Array.isArray(api)) return null;
  const apiBase = typeof api.base === "string" && api.base ? api.base : "/api/v1";
  const openapi =
    typeof api.openapi === "string" && api.openapi ? api.openapi : "/api/v1/openapi.json";
  return { apiBase, openapi };
}

/**
 * Control-plane sign-in: `dirgha login --server <base> --token drg_...`
 * (`--url` is accepted as the original alias of `--server`).
 * Verifies the token against `GET /api/v1/auth/me` before storing anything, so
 * a bad token never lands on disk.
 */
async function runControlPlaneLogin(url: string, token: string): Promise<number> {
  const base = url.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) {
    print(style(defaultTheme.danger, `\n✗ Server URL must be an http(s) URL, got "${url}".`));
    return 1;
  }

  // Non-fatal probe: an older deployment may 404 here. Whatever comes back,
  // the token check against /api/v1/auth/me below stays the source of truth.
  const discovery = await fetchDeploymentDiscovery(base);
  if (!discovery) {
    print(
      style(
        defaultTheme.muted,
        `Note: deployment discovery unavailable from ${base}/.well-known/dirgha.json — continuing with the direct token check.`,
      ),
    );
  }

  let response: Response;
  try {
    response = await fetch(`${base}/api/v1/auth/me`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
  } catch (err) {
    print(
      style(
        defaultTheme.danger,
        `\n✗ Could not reach ${base}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    return 1;
  }

  if (response.status === 401) {
    print(
      style(
        defaultTheme.danger,
        `\n✗ ${base} rejected that token (401). Check the token and try again.`,
      ),
    );
    return 1;
  }
  if (!response.ok) {
    print(
      style(
        defaultTheme.danger,
        `\n✗ ${base}/api/v1/auth/me returned ${response.status} — sign-in aborted.`,
      ),
    );
    return 1;
  }

  let me: ControlPlaneMe;
  try {
    me = (await response.json()) as ControlPlaneMe;
  } catch {
    print(style(defaultTheme.danger, `\n✗ ${base} returned a body that is not JSON.`));
    return 1;
  }
  const email = me.user?.email;
  if (!email) {
    print(style(defaultTheme.danger, `\n✗ ${base} did not return a user for that token.`));
    return 1;
  }

  await mkdir(join(homedir(), ".dirgha"), { recursive: true, mode: 0o700 });
  await writePrivateFile(
    controlPlaneConfigPath(),
    JSON.stringify(
      {
        url: base,
        token,
        email,
        workspaceId: me.workspaces?.[0]?.id ?? null,
        savedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
  );
  print(`Signed in to ${base} as ${email}`);
  print("");
  print("Next: dirgha doctor   (verify the connection)");
  print("      dirgha status   (confirm account and models)");
  print(`      dirgha ask "hello"   (first governed task)`);
  if (discovery) {
    print(`      API base: ${base}${discovery.apiBase}`);
    print(`      OpenAPI: ${base}${discovery.openapi}`);
  }
  return 0;
}

async function readKeys(): Promise<Record<string, string>> {
  const text = await readFile(keyStorePath(), "utf8").catch(() => "");
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, string>;
  } catch {
    return {};
  }
}

async function writeKeys(store: Record<string, string>): Promise<void> {
  await mkdir(join(homedir(), ".dirgha"), { recursive: true, mode: 0o700 });
  await writePrivateFile(keyStorePath(), JSON.stringify(store, null, 2) + "\n");
}

async function promptHidden(prompt: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout, terminal: true });
  const wasRaw = stdin.isTTY ? stdin.isRaw : false;
  // Simple hidden read: replace the readline echo with nothing.
  // Works for typed input; pasted input is fine too.
  const orig = (rl as unknown as { _writeToOutput: (s: string) => void })
    ._writeToOutput;
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (
    s: string,
  ) => {
    if (s.startsWith(prompt)) stdout.write(prompt);
    // suppress everything else
  };
  try {
    const value = await rl.question(prompt);
    return value.trim();
  } finally {
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput =
      orig;
    rl.close();
    if (wasRaw && stdin.setRawMode) stdin.setRawMode(true);
  }
}

async function runProviderLogin(
  provider: string,
  argv: string[],
): Promise<number> {
  // Resolve against the canonical provider registry, not a second hand-written
  // map. The stale map omitted DeepSeek and ten other providers, so the exact
  // `dirgha login --provider=deepseek --key=...` command recommended by the
  // provider's missing-key error failed with "Unknown provider".
  const info = findProviderById(provider) ?? findProviderByEnv(provider);
  const env = info?.envVars[0];
  if (!info || !env) {
    print(
      style(
        defaultTheme.danger,
        `\n✗ Unknown provider "${provider}". Known: ${listProviders().map((p) => p.id).join(", ")}`,
      ),
    );
    return 1;
  }
  let key = parseFlag(argv, "key");
  if (key && argv.some((a) => a === "--key" || a.startsWith("--key="))) {
    stderr.write(
      "warning: --key on the command line is visible in shell history and process lists; prefer the hidden prompt or an environment variable.\n",
    );
  }
  if (!key) {
    print(style(defaultTheme.accent, `\nBYOK login for ${provider}`));
    print(
      style(defaultTheme.muted, `  paste your ${env} value (input hidden):`),
    );
    key = await promptHidden("> ");
  }
  if (!key || key.length < 6) {
    print(
      style(
        defaultTheme.danger,
        "\n✗ Empty or implausibly short key — aborted.",
      ),
    );
    return 1;
  }
  const store = await readKeys();
  store[env] = key;
  await writeKeys(store);
  print(
    style(
      defaultTheme.success,
      `\n✓ Stored ${env} (${key.length} chars) at ~/.dirgha/keys.json (mode 0600).`,
    ),
  );
  print(
    style(
      defaultTheme.muted,
      "  Run `dirgha keys list` to verify, or `dirgha logout --provider=" +
        provider +
        "` to remove.",
    ),
  );
  return 0;
}

export async function runLogin(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    print("usage: dirgha login [--provider=<name> --key=<value>] [--api-base <url>]");
    print("       dirgha login --server <base> --token <drg_...>   (enterprise/self-hosted control plane)");
    print("       dirgha login --url <base> --token <drg_...>      (--url is the original alias of --server)");
    print("  Device-code sign-in by default; --provider stores a BYOK key.");
    return 0;
  }
  const urlFlag = parseFlag(argv, "url");
  const serverFlag = parseFlag(argv, "server");
  if (
    urlFlag &&
    serverFlag &&
    urlFlag.trim().replace(/\/+$/, "") !== serverFlag.trim().replace(/\/+$/, "")
  ) {
    print(
      style(
        defaultTheme.danger,
        `\n✗ --url "${urlFlag}" and --server "${serverFlag}" disagree - pass only one.`,
      ),
    );
    return 1;
  }
  const controlPlaneUrl = urlFlag ?? serverFlag;
  const controlPlaneToken = parseFlag(argv, "token");
  if (controlPlaneUrl || controlPlaneToken) {
    if (!controlPlaneUrl || !controlPlaneToken) {
      print(
        style(
          defaultTheme.danger,
          "\n✗ Control-plane sign-in needs both --server <http://host:port> (or --url) and --token drg_...",
        ),
      );
      return 1;
    }
    return runControlPlaneLogin(controlPlaneUrl, controlPlaneToken);
  }

  const provider = parseFlag(argv, "provider");
  if (provider) return runProviderLogin(provider, argv);

  const apiBase = parseFlag(argv, "api-base") ?? process.env.DIRGHA_API_BASE;

  print(style(defaultTheme.accent, "\ndirgha — device-code sign-in"));
  let start;
  try {
    start = await startDeviceAuth(apiBase);
  } catch (err) {
    print(
      style(
        defaultTheme.danger,
        `\n✗ device/request failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    return 2;
  }

  print("");
  print(`  1. Open: ${start.verifyUri}`);
  print(`  2. Enter code: ${style(defaultTheme.accent, start.userCode)}`);
  print("");
  // The verification URI now includes ?code=XXXX for pre-fill.
  // Append fallback params carefully to avoid double ?code=.
  const baseDevice = start.verifyUri.replace(/\?code=.*$/, "");
  const hasCode = start.verifyUri.includes("?code=");
  if (hasCode) {
    print(`If the code isn't pre-filled, enter it manually on the page.`);
  }
  print(
    `No account? Sign up at: ${baseDevice.replace(/\/device$/, "/signup")}`,
  );
  print("");
  print(
    `Waiting for authorization (expires in ~${Math.round(start.expiresIn / 60_000)} min)...`,
  );

  try {
    const result = await pollDeviceAuth(start.deviceCode, apiBase, {
      intervalMs: start.interval,
      timeoutMs: start.expiresIn,
    });
    await saveToken(result.token, result.userId, result.email);
    print(style(defaultTheme.success, `\n✓ Signed in as ${result.email}`));
    return 0;
  } catch (err) {
    print(
      style(
        defaultTheme.danger,
        `\n✗ Login failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    return 1;
  }
}

export const loginSubcommand: Subcommand = {
  name: "login",
  description: "Sign in via device-code flow or a control-plane token (--server --token)",
  async run(argv) {
    return runLogin(argv);
  },
};
