/* Licensed under the Apache License, Version 2.0. */
/** Read-only, typed projection of the configured stdio/HTTP MCP registry. */
import { createMcpClient, type InitializeResult, type McpClient, type McpPrompt, type McpResource, type McpResourceTemplate, type McpTool } from "./client.js";
import { serverAllows, type TransportProfile } from "./discovery-config.js";
import type { McpServerSpec } from "./loader.js";
import { bridgedMcpToolName } from "./tool-bridge.js";

export type DiscoverySelection = "tools" | "resources" | "prompts" | "templates";
export interface McpDiscoveryProgramOptions {
  server?: string;
  candidateLimit: number;
  discoverTimeoutMs?: number;
  maxResponseBytes?: number;
  tools?: boolean;
  prompts?: boolean;
  resources?: boolean;
  resourceTemplates?: boolean;
}
export interface ProjectedMcpTool {
  server: string;
  name: string;
  projectedName?: string;
  projected: boolean;
  projectionClass: "mcp-bridge";
  description?: string;
  inputSchema: Record<string, unknown>;
}
export interface McpInspection {
  server: string;
  configured: true;
  protocolVersion: string;
  serverInfo: InitializeResult["serverInfo"];
  serverCapabilities: Record<string, unknown>;
  clientCapabilities: { roots: unknown[]; capabilities: { roots: { listChanged: false }; elicitation: false } };
  tools: ProjectedMcpTool[];
  prompts: McpPrompt[];
  resources: McpResource[];
  resourceTemplates: McpResourceTemplate[];
  failures: Array<{ method: DiscoverySelection; code: string; message: string }>;
  status: "inspected" | "error";
}
export interface McpDiscoverySummary {
  mode: "discovery";
  /** MCP does not define a plugin transport; none are discovered or executed. */
  plugins: [];
  servers: Array<{ name: string; configured: true; source: string; status: "enabled" | "disabled" }>;
  inspections: McpInspection[];
  failures: Array<{ server: string; code: string; message: string }>;
}

export function projectMcpTool(server: string, tool: McpTool, projected = true): ProjectedMcpTool {
  return {
    server, name: tool.name,
    ...(projected ? { projectedName: bridgedMcpToolName(tool.name, `${server}_`) } : {}),
    projected, projectionClass: "mcp-bridge",
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
  };
}

export function boundedDiscoveryError(error: unknown): { code: string; message: string } {
  const candidate = error instanceof Error ? error : new Error(String(error));
  const rawCode = "code" in candidate ? candidate.code : undefined;
  const code = typeof rawCode === "string" && rawCode.length > 0 ? rawCode : "inspection-error";
  const message = candidate.message;
  return { code, message: message.length <= 512 ? message : `${message.slice(0, 509)}...` };
}

/** Inspect only selected advertised capabilities; never call tools. */
export async function inspectMcpClient(
  server: string,
  client: McpClient,
  initialized: InitializeResult,
  selections: readonly DiscoverySelection[],
): Promise<McpInspection> {
  const result: McpInspection = {
    server, configured: true, protocolVersion: initialized.protocolVersion, serverInfo: initialized.serverInfo,
    serverCapabilities: client.getCapabilities?.() ?? {},
    clientCapabilities: client.getClientCapabilities?.() ?? {
      roots: [], capabilities: { roots: { listChanged: false }, elicitation: false },
    },
    tools: [], prompts: [], resources: [], resourceTemplates: [], failures: [],
    status: "inspected",
  };
  for (const selection of new Set(selections)) {
    try {
      if (selection === "tools") result.tools = (await client.listTools()).map((tool) => projectMcpTool(server, tool));
      else if (selection === "resources") result.resources = await client.listResources();
      else if (selection === "prompts") result.prompts = await client.listPrompts();
      else result.resourceTemplates = await client.listResourceTemplates();
    } catch (error) {
      const failure = boundedDiscoveryError(error);
      result.failures.push({ method: selection, ...failure });
      // Unsupported as well as unavailable is forbidden from becoming empty success.
      result.status = "error";
    }
  }
  return result;
}

/** Discover a registry already resolved by the caller's trusted config scope. */
export async function discoverConfiguredMcp(
  specs: Record<string, McpServerSpec>,
  sources: Record<string, string>,
  options: McpDiscoveryProgramOptions,
): Promise<McpDiscoverySummary> {
  const names = Object.keys(specs).sort();
  if (names.length > options.candidateLimit) {
    const error = new Error(`Configured servers exceed the ${options.candidateLimit}-server discovery limit`);
    Object.assign(error, { code: "DISCOVERY_OUTPUT_LIMIT" });
    throw error;
  }
  const selections: DiscoverySelection[] = [];
  if (options.tools) selections.push("tools");
  if (options.prompts) selections.push("prompts");
  if (options.resources) selections.push("resources");
  if (options.resourceTemplates) selections.push("templates");
  const summary: McpDiscoverySummary = {
    mode: "discovery", plugins: [],
    servers: names.map((name) => ({
      name, configured: true, source: sources[name] ?? "configured-discovery",
      status: serverAllows(specs[name]!) ? "enabled" : "disabled",
    })),
    inspections: [], failures: [],
  };
  for (const name of names) {
    const spec = specs[name]!;
    if (!serverAllows(spec)) continue;
    // Discovery is bounded to exactly the executable transports already trusted
    // by the caller. There is no command interpretation or tools/call request.
    if (!("command" in spec) && !("url" in spec)) {
      throw new Error(`MCP server ${name} has no executable stdio/http transport`);
    }
    const timeoutMs = options.discoverTimeoutMs ?? spec.timeoutMs;
    const profile: TransportProfile = { ...spec, name };
    const client = createMcpClient(spec, {
      discovery: true,
      ...(timeoutMs !== undefined ? { requestTimeoutMs: timeoutMs } : {}),
    });
    try {
      const inspected = await inspectMcpClient(name, client, await client.initialize(), selections);
      inspected.tools = inspected.tools.map((tool) => projectMcpTool(name, tool, serverAllows(profile, tool.name)));
      summary.inspections.push(inspected);
    } catch (error) {
      summary.failures.push({ server: name, ...boundedDiscoveryError(error) });
    } finally { await client.close(); }
  }
  const limit = options.maxResponseBytes ?? 1_048_576;
  if (Buffer.byteLength(JSON.stringify(summary), "utf8") > limit) {
    const error = new Error(`Discovery document exceeds its ${limit}-byte bound`);
    Object.assign(error, { code: "DISCOVERY_OUTPUT_LIMIT" });
    throw error;
  }
  return summary;
}
