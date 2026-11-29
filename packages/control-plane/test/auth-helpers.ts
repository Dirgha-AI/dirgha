/**
 * Helpers shared by the auth/workspace/token tests. Each helper drives the real
 * HTTP API against a booted test server and fails loudly when a setup step
 * breaks, so a test only ever asserts about the thing it names.
 */

import { api, cookieHeader, type ApiCallResult, type TestServer } from "./support.ts";

export const TEST_PASSWORD = "correct-horse-battery-staple";

export interface UserDto {
  id: string;
  email: string;
  name: string;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface WorkspaceDto {
  id: string;
  name: string;
  slug: string;
  createdBy: string;
  createdAt: string;
  role?: string;
}

export interface ApiTokenDto {
  id: string;
  workspaceId: string;
  name: string;
  tokenPrefix: string;
  role: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface AuthSession {
  user: UserDto;
  csrfToken: string;
  expiresAt: string;
  /** `dirgha_session=...; dirgha_csrf=...` ready for the `cookie` header. */
  cookie: string;
}

interface AuthBody {
  user: UserDto;
  csrfToken: string;
  expiresAt: string;
}

function expectStatus(result: ApiCallResult, status: number, label: string): void {
  if (result.status !== status) {
    throw new Error(`${label} returned ${result.status}, expected ${status}: ${JSON.stringify(result.body)}`);
  }
}

function toSession(result: ApiCallResult<AuthBody>): AuthSession {
  return {
    user: result.body.user,
    csrfToken: result.body.csrfToken,
    expiresAt: result.body.expiresAt,
    cookie: cookieHeader(result.setCookie),
  };
}

export async function registerUser(
  server: TestServer,
  email: string,
  opts: { password?: string; name?: string } = {},
): Promise<AuthSession> {
  const result = await api<AuthBody>(server.baseUrl, "POST", "/api/v1/auth/register", {
    body: { email, password: opts.password ?? TEST_PASSWORD, name: opts.name },
  });
  expectStatus(result, 201, `register ${email}`);
  return toSession(result);
}

export async function loginUser(
  server: TestServer,
  email: string,
  password = TEST_PASSWORD,
): Promise<ApiCallResult<AuthBody>> {
  return api<AuthBody>(server.baseUrl, "POST", "/api/v1/auth/login", { body: { email, password } });
}

export async function createWorkspace(
  server: TestServer,
  session: AuthSession,
  name: string,
): Promise<WorkspaceDto> {
  const result = await api<{ workspace: WorkspaceDto }>(server.baseUrl, "POST", "/api/v1/workspaces", {
    body: { name },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  expectStatus(result, 201, `create workspace ${name}`);
  return result.body.workspace;
}

export function addMember(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  email: string,
  role: string,
): Promise<ApiCallResult> {
  return api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/members`, {
    body: { email, role },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

export async function addMemberOrFail(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  email: string,
  role: string,
): Promise<void> {
  const result = await addMember(server, session, workspaceId, email, role);
  expectStatus(result, 201, `add member ${email} as ${role}`);
}

export function mintToken(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  name: string,
  role?: string,
): Promise<ApiCallResult<{ token: string; tokenRecord: ApiTokenDto }>> {
  const body: Record<string, unknown> = { workspaceId, name };
  if (role) body.role = role;
  return api<{ token: string; tokenRecord: ApiTokenDto }>(server.baseUrl, "POST", "/api/v1/tokens", {
    body,
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

export async function mintTokenOrFail(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  name: string,
  role?: string,
): Promise<{ token: string; tokenRecord: ApiTokenDto }> {
  const result = await mintToken(server, session, workspaceId, name, role);
  expectStatus(result, 201, `mint token ${name}`);
  return result.body;
}
