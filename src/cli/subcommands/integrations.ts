/**
 * `dirgha integrations` — governed third-party app integrations.
 *
 * The gateway core lives in `packages/integrations/` (zero-dependency JS,
 * fully tested standalone). This verb wires it into Dirgha:
 *  - discovery commands (providers/search/schemas) read the catalog only and
 *    need no vault key;
 *  - stateful commands (connect/execute/serve/mcp/audit) build the runtime
 *    with `DIRGHA_INTEGRATIONS_KEY` and the repo's SSRF-safe `safeFetch` as
 *    the executor fetch — redirects are returned, never followed, so a
 *    credential cannot be carried to an unvalidated host;
 *  - data defaults to `~/.dirgha/integrations/store.json` (override with
 *    `DIRGHA_INTEGRATIONS_DATA`).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stdout, stderr, env } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { safeFetch, isRedirectStatus } from "../../utils/safe-fetch.js";
import { resolveSafeFetchTarget } from "../../utils/url-guard.js";

/* Minimal shapes for the package's JS modules (loaded by URL at runtime). */
interface CatalogIndexLike {
  providers: Array<{ id: string; name: string; category: string; description?: string; auth: { scheme: string; scopes?: string[] }; tools: unknown[] }>;
  toolCount(): number;
  searchTools(query: string, opts?: Record<string, unknown>): unknown[];
  allTools(): Array<{ provider: { id: string }; tool: { id: string; name: string; description: string; access: string; method: string; path: string; parameters?: unknown } }>;
  getProvider(id: string): unknown;
}
interface GatewayLike {
  createConnection(input: Record<string, unknown>): Promise<unknown>;
  listConnections(providerId?: string): Promise<unknown>;
  executeTool(input: Record<string, unknown>): Promise<unknown>;
}
interface RuntimeLike {
  gateway: GatewayLike;
  store: { listAudit(): Promise<unknown[]> };
  catalog: CatalogIndexLike;
}

function packageRoot(): string {
  // src/cli/subcommands -> cli -> src -> root; dist/cli/subcommands is the
  // same depth below the package root, so one relative climb serves both.
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function packageFile(rel: string): string {
  return pathToFileURL(join(packageRoot(), "packages", "integrations", rel)).href;
}

function catalogPath(): string {
  return join(packageRoot(), "packages", "integrations", "catalog", "providers.json");
}

function dataFile(): string {
  return env.DIRGHA_INTEGRATIONS_DATA ?? join(homedir(), ".dirgha", "integrations", "store.json");
}

async function loadCatalogIndex(): Promise<CatalogIndexLike> {
  const mod = (await import(packageFile("src/catalog.mjs"))) as {
    loadCatalog(p: string): Promise<unknown>;
    createCatalogIndex(c: unknown): CatalogIndexLike;
  };
  return mod.createCatalogIndex(await mod.loadCatalog(catalogPath()));
}

/**
 * Adapt the repo's SSRF-safe fetch to the gateway's fetch seam. The target
 * is classified before dialling, the socket is pinned to the validated
 * address, and a 3xx is surfaced as a normal non-ok response — the gateway
 * returns it in-envelope instead of following it with credentials attached.
 * The gateway owns the request deadline through `signal` (per-tool
 * `timeoutMs`, e.g. 630 s for InstaBox exec), so no socket timer is set when
 * a signal is supplied; the full response body is returned, never truncated.
 */
export const safeFetchAdapter = async (url: string | URL, options: RequestInit = {}): Promise<Response> => {
  const targetUrl = String(url);
  const target = await resolveSafeFetchTarget(targetUrl);
  const signal = (options.signal ?? undefined) as AbortSignal | undefined;
  const res = await safeFetch(targetUrl, target, {
    method: options.method ?? "GET",
    headers: (options.headers ?? {}) as Record<string, string>,
    body: typeof options.body === "string" ? options.body : undefined,
    signal,
    ...(signal ? {} : { timeoutMs: 15_000 }),
  });
  const bodyText = res.body.toString("utf8");
  return {
    ok: res.status >= 200 && res.status < 300 && !isRedirectStatus(res.status),
    status: res.status,
    text: async () => bodyText,
    json: async () => JSON.parse(bodyText),
  } as Response;
};

async function loadRuntime(): Promise<RuntimeLike> {
  const mod = (await import(packageFile("src/runtime.mjs"))) as {
    createRuntime(opts: Record<string, unknown>): Promise<RuntimeLike>;
  };
  return mod.createRuntime({ catalogPath: catalogPath(), dataFile: dataFile(), fetchImpl: safeFetchAdapter });
}

function printUsage(): void {
  stdout.write(`Usage: dirgha integrations <command> [options]

Governed third-party integrations (vaulted credentials, policy gate, signed audit).

Commands:
  providers                              List providers in the catalog (no key needed)
  search <words>                         Search tools by intent (no key needed)
  schemas [providerId]                   Tool parameter schemas (no key needed)
  connections [providerId]               List connections (credentials never shown)
  connect <providerId> <label> [--tool id ...]
                                         Store a credential from DIRGHA_INTEGRATION_SECRET
  execute <providerId> <toolId> <connectionId> [json-args] [--approved] [--amount n]
                                         Execute one tool through the policy gate
  audit verify                           Verify the hash-chained audit log
  serve                                  Start the HTTP gateway (PORT, default 8787)
  mcp                                    Run the MCP stdio server

Environment:
  DIRGHA_INTEGRATIONS_KEY                32-byte vault key (hex/base64), required for stateful commands
  DIRGHA_INTEGRATIONS_DATA               store file (default ~/.dirgha/integrations/store.json)
  DIRGHA_INTEGRATIONS_TOKEN              bearer token for the HTTP gateway (serve)
  DIRGHA_INTEGRATIONS_APPROVAL_TOKEN     out-of-band human token for MCP writes (mcp)
  DIRGHA_INTEGRATIONS_APPROVAL_KEY       HMAC key verifying signed four-eyes spend approvals (mcp, serve)
`);
}

function printJson(value: unknown): void {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export const integrationsSubcommand: Subcommand = {
  name: "integrations",
  description: "Governed third-party integrations: vaulted credentials, policy gate, signed audit (packages/integrations)",
  async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
    const [command, ...rest] = argv;
    if (!command || command === "--help" || command === "-h" || command === "help") {
      printUsage();
      return 0;
    }
    try {
      // Discovery commands: catalog only, no vault key, no network.
      if (command === "providers") {
        const catalog = await loadCatalogIndex();
        printJson({
          providers: catalog.providers.map((p) => ({
            id: p.id, name: p.name, category: p.category,
            auth: { scheme: p.auth.scheme, scopes: p.auth.scopes ?? [] },
            toolCount: p.tools.length,
          })),
          tools: catalog.toolCount(),
        });
        return 0;
      }
      if (command === "search") {
        const catalog = await loadCatalogIndex();
        printJson({ results: catalog.searchTools(rest.filter((a) => !a.startsWith("--")).join(" ")) });
        return 0;
      }
      if (command === "schemas") {
        const catalog = await loadCatalogIndex();
        const providerId = rest.find((a) => !a.startsWith("--"));
        const schemas = catalog.allTools()
          .filter(({ provider }) => !providerId || provider.id === providerId)
          .map(({ provider, tool }) => ({
            providerId: provider.id, toolId: tool.id, name: tool.name,
            description: tool.description, access: tool.access,
            method: tool.method, path: tool.path, parameters: tool.parameters ?? {},
          }));
        printJson({ schemas });
        return 0;
      }

      // Stateful commands: full runtime with the vault key + safeFetch.
      const stateful = new Set(["connections", "connect", "execute", "audit", "serve", "mcp"]);
      if (!stateful.has(command)) {
        stderr.write(`unknown integrations command: ${command}\n`);
        printUsage();
        return 2;
      }
      const runtime = await loadRuntime();
      const { gateway, store, catalog } = runtime;

      if (command === "connections") {
        printJson({ connections: await gateway.listConnections(rest[0]) });
        return 0;
      }
      if (command === "connect") {
        const tools: string[] = [];
        const positional: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
          if (rest[i] === "--tool") { const t = rest[++i]; if (t) tools.push(t); }
          else positional.push(rest[i]);
        }
        const [providerId, label] = positional;
        const secret = env.DIRGHA_INTEGRATION_SECRET;
        if (!providerId || !label) { stderr.write("usage: integrations connect <providerId> <label> [--tool id ...]\n"); return 2; }
        if (!secret) { stderr.write("error: DIRGHA_INTEGRATION_SECRET is required\n"); return 1; }
        printJson(await gateway.createConnection({
          providerId, label,
          credential: { kind: "token", secret },
          allowedTools: tools.length ? tools : null,
        }));
        return 0;
      }
      if (command === "execute") {
        const flags = { approved: false, amount: undefined as number | undefined };
        const positional: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
          if (rest[i] === "--approved") flags.approved = true;
          else if (rest[i] === "--amount") flags.amount = Number(rest[++i]);
          else positional.push(rest[i]);
        }
        const [providerId, toolId, connectionId, argsJson] = positional;
        if (!providerId || !toolId || !connectionId) {
          stderr.write("usage: integrations execute <providerId> <toolId> <connectionId> [json-args] [--approved] [--amount n]\n");
          return 2;
        }
        const args = argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {};
        printJson(await gateway.executeTool({
          providerId, toolId, connectionId, args, approved: flags.approved, amount: flags.amount,
        }));
        return 0;
      }
      if (command === "audit") {
        if (rest[0] !== "verify") { stderr.write("usage: integrations audit verify\n"); return 2; }
        const auditMod = (await import(packageFile("src/audit.mjs"))) as { verifyChain(entries: unknown[]): unknown };
        printJson(auditMod.verifyChain(await store.listAudit()));
        return 0;
      }
      if (command === "serve") {
        const serverMod = (await import(packageFile("src/server.mjs"))) as {
          createHttpServer(opts: Record<string, unknown>): import("node:http").Server;
        };
        const server = serverMod.createHttpServer({
          gateway, store, catalog,
          gatewayToken: env.DIRGHA_INTEGRATIONS_TOKEN ?? "",
        });
        const port = Number(env.PORT ?? 8787);
        await new Promise<void>((resolve) => {
          server.listen(port, () => stderr.write(`dirgha-integrations listening on :${port}\n`));
          const stop = () => server.close(() => resolve());
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        return 0;
      }
      if (command === "mcp") {
        const mcpMod = (await import(packageFile("src/mcp.mjs"))) as {
          createMcpHandler(g: GatewayLike, opts?: Record<string, unknown>): (m: unknown) => Promise<unknown>;
        };
        const approvalToken = env.DIRGHA_INTEGRATIONS_APPROVAL_TOKEN || null;
        const approvalKey = env.DIRGHA_INTEGRATIONS_APPROVAL_KEY || null;
        if (!approvalToken && !approvalKey) {
          stderr.write("warning: DIRGHA_INTEGRATIONS_APPROVAL_TOKEN unset — MCP write approval relies on the host client UX\n");
        }
        const handle = mcpMod.createMcpHandler(gateway, { approvalToken, approvalKey });
        const rl = createInterface({ input: process.stdin });
        for await (const line of rl) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let message: unknown;
          try { message = JSON.parse(trimmed) as unknown; } catch { continue; }
          const response = await handle(message);
          if (response) stdout.write(`${JSON.stringify(response)}\n`);
        }
        return 0;
      }

      return 2;
    } catch (err) {
      const e = err as { code?: string; message?: string };
      stderr.write(`error: ${e.code ? `${e.code}: ` : ""}${e.message ?? String(err)}\n`);
      return 1;
    }
  },
};

// Re-exported for tests / callers that probe the wiring without executing.
export function integrationsPackagePresent(): boolean {
  return existsSync(catalogPath());
}
