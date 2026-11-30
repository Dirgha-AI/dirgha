/**
 * Helpers for the team-layer slices: a seeded workspace with real sessions,
 * and a trace bundle signed the way the CLI signs one, so run records are
 * exercised against the real wire format rather than a fixture.
 */

import {
  canonicalizeJcs,
  generateEd25519Keypair,
  newId,
  randomToken,
  sha256Hex,
  signManifest,
  type Ed25519Keypair,
} from "../src/lib/crypto.ts";
import { api, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, TEST_PASSWORD, type AuthSession } from "./auth-helpers.ts";

export const TRACE_SCHEMA = "dirgha.lokahi-trace.v1";

export function uniqueEmail(prefix = "team"): string {
  return `${prefix}-${randomToken(6).toLowerCase()}@example.test`;
}

export interface Team {
  owner: AuthSession;
  workspaceId: string;
}

export async function seedTeam(server: TestServer, name = "Team workspace"): Promise<Team> {
  const owner = await registerUser(server, uniqueEmail("owner"), { name: "Owner" });
  const workspace = await createWorkspace(server, owner, name);
  return { owner, workspaceId: workspace.id };
}

/** Add a second person with a real account and a real session for that role. */
export async function addTeammate(
  server: TestServer,
  team: Team,
  role: string,
  prefix = "member",
): Promise<AuthSession> {
  const invitee = await registerUser(server, uniqueEmail(prefix), { name: prefix });
  const added = await api(server.baseUrl, "POST", `/api/v1/workspaces/${team.workspaceId}/members`, {
    body: { email: invitee.user.email, role },
    cookie: team.owner.cookie,
    csrf: team.owner.csrfToken,
  });
  if (added.status !== 201) {
    throw new Error(`add teammate returned ${added.status}: ${JSON.stringify(added.body)}`);
  }
  return invitee;
}

/** Build and sign a `dirgha.lokahi-trace.v1` bundle, chain from GENESIS. */
export function buildSignedTrace(
  keys: Ed25519Keypair,
  reasons: string[] = ["workspace edit allowed", "destructive shell refused", "network egress escalated"],
): Record<string, unknown> {
  const verdicts = ["ALLOW", "REFUSE", "ESCALATE"] as const;
  let prev = "GENESIS";
  const entries: Array<Record<string, unknown>> = [];
  reasons.forEach((reason, index) => {
    const unsigned = {
      seq: index + 1,
      ts: new Date(Date.UTC(2026, 10, 30, 9, 0, index)).toISOString(),
      kind: "policy_decision",
      subject: `demo-scenario-${index + 1}`,
      verdict: verdicts[index % verdicts.length] as string,
      reason,
      detail: { rule: `rule-${index + 1}`, files: [`packages/control-plane/src/runs/routes.ts`] } as Record<
        string,
        unknown
      > | null,
      prevHash: prev,
    };
    const hash = sha256Hex(canonicalizeJcs(unsigned));
    entries.push({ ...unsigned, hash });
    prev = hash;
  });
  const document = {
    schemaVersion: TRACE_SCHEMA,
    traceId: newId("trace"),
    createdAt: new Date(Date.UTC(2026, 10, 30, 9, 0, 0)).toISOString(),
    entries,
    entryCount: entries.length,
    chainHead: prev,
  };
  return { ...signManifest(document, keys.privateKeyPem).signedManifest };
}

/** Flip one verdict inside a signed bundle: the chain must now fail. */
export function tamperTrace(document: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(document)) as { entries: Array<Record<string, unknown>> };
  const entry = copy.entries[1] as Record<string, unknown>;
  entry.verdict = "ALLOW";
  entry.reason = "nothing to see here";
  return copy as unknown as Record<string, unknown>;
}

export async function createRun(
  server: TestServer,
  team: Team,
  body: Record<string, unknown>,
) {
  return api<{ run: Record<string, unknown> }>(server.baseUrl, "POST", "/api/v1/runs", {
    body: { workspaceId: team.workspaceId, ...body },
    cookie: team.owner.cookie,
    csrf: team.owner.csrfToken,
  });
}

export { generateEd25519Keypair, TEST_PASSWORD };
export type { Ed25519Keypair };
