/**
 * Example: ingest one desktop evidence record.
 *
 *   DIRGHA_BASE_URL=http://127.0.0.1:4100 DIRGHA_TOKEN=drg_... \
 *   WORKSPACE_ID=ws_1 THREAD_ID=thr_1 \
 *   node packages/sdk/examples/desktop-evidence-ingest.ts
 *
 * Requires a token whose workspace role is `approver` or above (ingest is a
 * write). Session-based callers can swap `auth: { token }` for
 * `auth: { sessionCookie, csrfToken }` — see the package README.
 */

import { DirghaClient, isDirghaApiError } from "../src/index.ts";

const baseUrl = process.env.DIRGHA_BASE_URL ?? "http://127.0.0.1:4100";
const token = process.env.DIRGHA_TOKEN;
const workspaceId = process.env.WORKSPACE_ID;
const threadId = process.env.THREAD_ID;

if (!token || !workspaceId || !threadId) {
  console.error("Set DIRGHA_TOKEN, WORKSPACE_ID and THREAD_ID (DIRGHA_BASE_URL defaults to http://127.0.0.1:4100).");
  process.exit(1);
}

const client = new DirghaClient({ baseUrl, auth: { token } });

try {
  const result = await client.ingestDesktopEvidence({
    workspaceId,
    threadId,
    kind: "checkpoint",
    payload: { step: "example", sdk: "@dirgha/sdk" },
  });
  console.log(JSON.stringify(result.item, null, 2));
} catch (error) {
  if (isDirghaApiError(error)) {
    console.error(`Ingest failed (${error.status} ${error.code}): ${error.message}`);
    console.error(`Server body: ${JSON.stringify(error.toJSON())}`);
    if (error.requestId) console.error(`x-request-id: ${error.requestId}`);
  } else {
    console.error(error);
  }
  process.exit(1);
}
