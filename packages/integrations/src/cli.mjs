#!/usr/bin/env node
import { join } from 'node:path';
import { createRuntime } from './runtime.mjs';
import { verifyChain } from './audit.mjs';

/**
 * Operator CLI. Credentials are read from DIRGHA_INTEGRATION_SECRET so they
 * never appear in shell history or process arguments.
 *
 *   providers
 *   search "send email"
 *   schemas [providerId]
 *   connections [providerId]
 *   connect <providerId> <label> [--tool id ...]
 *   execute <providerId> <toolId> <connectionId> '<json args>' [--approved] [--amount n]
 *   audit verify
 */
function parseArgs(argv) {
  const positional = [];
  const flags = { tools: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--approved') flags.approved = true;
    else if (arg === '--amount') flags.amount = Number(argv[++i]);
    else if (arg === '--tool') flags.tools.push(argv[++i]);
    else positional.push(arg);
  }
  return { positional, flags };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  const dataFile = process.env.DIRGHA_INTEGRATIONS_DATA ?? join(process.cwd(), 'data', 'store.json');
  const { gateway, store } = await createRuntime({ dataFile });

  switch (command) {
    case 'providers':
      console.log(JSON.stringify(gateway.listProviders(), null, 2));
      break;
    case 'search':
      console.log(JSON.stringify(gateway.searchTools(positional.join(' ')), null, 2));
      break;
    case 'schemas':
      console.log(JSON.stringify(gateway.getToolSchemas(positional[0]), null, 2));
      break;
    case 'connections':
      console.log(JSON.stringify(await gateway.listConnections(positional[0]), null, 2));
      break;
    case 'connect': {
      const [providerId, label] = positional;
      const secret = process.env.DIRGHA_INTEGRATION_SECRET;
      if (!providerId || !label) throw new Error('usage: connect <providerId> <label>');
      if (!secret) throw new Error('DIRGHA_INTEGRATION_SECRET is required');
      const conn = await gateway.createConnection({
        providerId,
        label,
        credential: { kind: 'token', secret },
        allowedTools: flags.tools.length ? flags.tools : null,
      });
      console.log(JSON.stringify(conn, null, 2));
      break;
    }
    case 'execute': {
      const [providerId, toolId, connectionId, argsJson] = positional;
      if (!providerId || !toolId || !connectionId) {
        throw new Error('usage: execute <providerId> <toolId> <connectionId> [json-args] [--approved] [--amount n]');
      }
      const args = argsJson ? JSON.parse(argsJson) : {};
      const result = await gateway.executeTool({
        providerId, toolId, connectionId, args, approved: flags.approved === true, amount: flags.amount,
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'audit': {
      if (positional[0] !== 'verify') throw new Error('usage: audit verify');
      console.log(JSON.stringify(verifyChain(await store.listAudit()), null, 2));
      break;
    }
    default:
      process.stderr.write('commands: providers | search <q> | schemas [provider] | connections [provider] | connect <provider> <label> | execute <provider> <tool> <conn> [json] | audit verify\n');
      process.exitCode = 2;
  }
}

main().catch((err) => {
  process.stderr.write(`error: ${err.code ? `${err.code}: ` : ''}${err.message}\n`);
  process.exit(1);
});
