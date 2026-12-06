#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { createRuntime } from './runtime.mjs';
import { tokenMatches } from './vault.mjs';
import { verifyApproval, DEFAULT_APPROVAL_TTL_SECONDS } from './approvals.mjs';

/**
 * MCP server over stdio: newline-delimited JSON-RPC 2.0.
 *
 * Five meta-tools, Composio-style discovery but ours: the agent searches and
 * executes on demand instead of carrying hundreds of tool schemas. Direct
 * tool exposure is available to HTTP clients that want it; over MCP the
 * meta-tools keep context small and policy central.
 *
 * Trust boundary: stdio is a local process boundary. The policy gate still
 * applies in full (writes/spend need approval); credential custody is the
 * gateway's, never the model's context. Approval itself must not be
 * self-service: when DIRGHA_INTEGRATIONS_APPROVAL_TOKEN is set on the
 * server, write/spend calls additionally require that token as
 * `approvalToken` — a value the host shows a human and injects out-of-band.
 * The model cannot read the server's environment, so it cannot mint one.
 * Recommended for every non-trivial deployment; unset means approval is
 * governed by the host client's own UX, exactly like other local MCP
 * servers.
 *
 * Four-eyes spend approval (T-318): when DIRGHA_INTEGRATIONS_APPROVAL_KEY
 * is set, a spend at/above the connection mandate's `fourEyesThreshold`
 * additionally needs a signed approval record (see approvals.mjs) whose
 * approver differs from the requesting `agentId`. The MCP layer verifies
 * the record before forwarding `approved: true`; the gateway re-verifies
 * it and re-checks the cumulative mandate windows at presentation time,
 * so a stale or self approval never reaches upstream and every decision
 * is audit-logged with approver and agent identities.
 */
const SERVER_INFO = { name: 'dirgha-integrations', version: '0.1.0' };
const DEFAULT_PROTOCOL = '2025-03-26';

const META_TOOLS = [
  {
    name: 'integrations.list_providers',
    description: 'List integration providers available through the Dirgha gateway, with auth scheme and tool counts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'integrations.search_tools',
    description: 'Search provider tools by keyword. Returns providerId, toolId, access class (read|write|spend), method and path.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        access: { type: 'string', enum: ['read', 'write', 'spend'] },
        category: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'integrations.get_tool_schemas',
    description: 'Get parameter schemas for tools, optionally for one provider.',
    inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } },
  },
  {
    name: 'integrations.list_connections',
    description: 'List configured connections (credentials are never returned).',
    inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } },
  },
  {
    name: 'integrations.execute_tool',
    description: 'Execute one tool on a connection. Read tools run directly; write tools require approved=true; spend tools also require amount within the connection mandate. Every call is policy-checked and audit-logged.',
    inputSchema: {
      type: 'object',
      required: ['providerId', 'toolId', 'connectionId'],
      properties: {
        providerId: { type: 'string' },
        toolId: { type: 'string' },
        connectionId: { type: 'string' },
        args: { type: 'object', description: 'pathParams, query and body for the tool' },
        approved: { type: 'boolean' },
        approvalToken: { type: 'string', description: 'out-of-band human approval token when the server requires one; never guess this' },
        agentId: { type: 'string', description: 'identity of the requesting agent, asserted by the host (for four-eyes approval binding)' },
        approval: { type: 'object', description: 'signed four-eyes approval record {approverId, agentId, providerId, toolId, connectionId, amount, timestamp, signature} minted out-of-band by a human approver' },
        amount: { type: 'number' },
      },
    },
  },
];

function textResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function createMcpHandler(gateway, { approvalToken = null, approvalKey = null } = {}) {
  async function callTool(name, args = {}) {
    switch (name) {
      case 'integrations.list_providers':
        return textResult({ providers: gateway.listProviders() });
      case 'integrations.search_tools':
        return textResult({
          results: gateway.searchTools(args.query ?? '', {
            access: args.access ?? undefined,
            category: args.category ?? undefined,
            limit: args.limit ?? 20,
          }),
        });
      case 'integrations.get_tool_schemas':
        return textResult({ schemas: gateway.getToolSchemas(args.providerId ?? undefined) });
      case 'integrations.list_connections':
        return textResult({ connections: await gateway.listConnections(args.providerId ?? undefined) });
      case 'integrations.execute_tool': {
        // Approval is never self-service when the operator has configured an
        // approval token: `approved:true` from the model is not enough.
        // With an approval key configured, a presented four-eyes record is
        // verified here first (signature, expiry, distinct approver,
        // binding to this exact call); the gateway re-verifies it and
        // re-checks the mandate windows at presentation time.
        let effectiveApproved;
        if (approvalKey && args.approval && typeof args.approval === 'object') {
          const verdict = verifyApproval(args.approval, approvalKey, {
            ttlSeconds: DEFAULT_APPROVAL_TTL_SECONDS,
            expected: {
              agentId: args.agentId, providerId: args.providerId, toolId: args.toolId,
              connectionId: args.connectionId, amount: args.amount ?? args.args?.amount,
            },
          });
          effectiveApproved = verdict.ok === true;
        } else if (approvalToken) {
          effectiveApproved = args.approved === true && tokenMatches(args.approvalToken, approvalToken);
        } else {
          effectiveApproved = args.approved === true;
        }
        try {
          const result = await gateway.executeTool({ ...args, approved: effectiveApproved });
          return textResult(result, !result.ok);
        } catch (err) {
          return textResult({ error: { code: err.code ?? 'ERROR', message: err.message } }, true);
        }
      }
      default:
        return textResult({ error: { code: 'UNKNOWN_TOOL', message: `unknown tool: ${name}` } }, true);
    }
  }

  return async function handle(message) {
    if (!message || message.jsonrpc !== '2.0') return null;
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;
    const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
    const fail = (code, text) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message: text } });

    try {
      switch (method) {
        case 'initialize':
          return reply({
            protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          });
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return null;
        case 'ping':
          return reply({});
        case 'tools/list':
          return reply({ tools: META_TOOLS });
        case 'tools/call':
          return reply(await callTool(params?.name, params?.arguments ?? {}));
        default:
          return fail(-32601, `method not found: ${method}`);
      }
    } catch (err) {
      return fail(-32603, String(err?.message ?? err));
    }
  };
}

async function main() {
  const dataFile = process.env.DIRGHA_INTEGRATIONS_DATA ?? join(process.cwd(), 'data', 'store.json');
  const { gateway } = await createRuntime({ dataFile });
  const approvalToken = process.env.DIRGHA_INTEGRATIONS_APPROVAL_TOKEN || null;
  const approvalKey = process.env.DIRGHA_INTEGRATIONS_APPROVAL_KEY || null;
  if (!approvalToken && !approvalKey) {
    process.stderr.write('warning: DIRGHA_INTEGRATIONS_APPROVAL_TOKEN unset — MCP write approval relies on the host client UX\n');
  }
  const handle = createMcpHandler(gateway, { approvalToken, approvalKey });
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const response = await handle(message);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

if (process.argv[1] && process.argv[1].replaceAll('\\', '/').endsWith('mcp.mjs')) {
  main().catch((err) => {
    process.stderr.write(`fatal: ${err.message}\n`);
    process.exit(1);
  });
}
