/**
 * Example: export one workspace's signed audit bundle (`dirgha.audit-export.v1`).
 *
 *   DIRGHA_BASE_URL=http://127.0.0.1:4100 DIRGHA_TOKEN=drg_... \
 *   WORKSPACE_ID=ws_1 [AUDIT_LIMIT=200] \
 *   node packages/sdk/examples/audit-export.ts > /tmp/audit-export.json
 *
 * Requires a token whose workspace role is `admin`. The bundle is written
 * to stdout as JSON; its digest and signature status are printed to stderr
 * so piping the bundle to a file does not lose the evidence fields.
 */

import { DirghaClient, isDirghaApiError } from "../src/index.ts";

const baseUrl = process.env.DIRGHA_BASE_URL ?? "http://127.0.0.1:4100";
const token = process.env.DIRGHA_TOKEN;
const workspaceId = process.env.WORKSPACE_ID;
const limitRaw = process.env.AUDIT_LIMIT;

if (!token || !workspaceId) {
  console.error("Set DIRGHA_TOKEN and WORKSPACE_ID (DIRGHA_BASE_URL defaults to http://127.0.0.1:4100).");
  process.exit(1);
}
const limit = limitRaw ? Number(limitRaw) : undefined;
if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
  console.error("AUDIT_LIMIT must be an integer between 1 and 500.");
  process.exit(1);
}

const client = new DirghaClient({ baseUrl, auth: { token } });

try {
  const bundle = await client.exportAuditBundle({ workspaceId, limit });
  console.log(JSON.stringify(bundle));
  console.error(
    `bundleDigest=${bundle.bundleDigest} signatureStatus=${bundle.signatureStatus} traces=${bundle.counts.traces}`,
  );
} catch (error) {
  if (isDirghaApiError(error)) {
    console.error(`Audit export failed (${error.status} ${error.code}): ${error.message}`);
    console.error(`Server body: ${JSON.stringify(error.toJSON())}`);
    if (error.requestId) console.error(`x-request-id: ${error.requestId}`);
  } else {
    console.error(error);
  }
  process.exit(1);
}
