/**
 * GitHub repo picker, import and pull request over real HTTP.
 *
 * The GitHub API is a local stub on a real socket, so the request shapes the
 * server actually sends are asserted, and every failure branch the routes
 * translate (401, 404, 422, 5xx, unreachable) is exercised.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { OAuthConfig } from "../src/config.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

/** A failed assertion must not leak a listening socket and hang the runner. */
const openFixtures: Array<() => Promise<void>> = [];
after(async () => {
  while (openFixtures.length > 0) await (openFixtures.pop() as () => Promise<void>)().catch(() => {});
});

const TOKEN_HEADER = { "x-github-token": "ghp_stub_token" };

interface StubCall {
  method: string;
  path: string;
  query: string;
  body: Record<string, unknown>;
}

interface StubGithub {
  baseUrl: string;
  calls: StubCall[];
  /** "METHOD /path-prefix" to the JSON written back; unmatched paths 404. */
  routes: Map<string, { status: number; body: unknown }>;
  close(): Promise<void>;
}

async function startStubGithub(): Promise<StubGithub> {
  const state: StubGithub = { baseUrl: "", calls: [], routes: new Map(), async close() {} };
  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const raw = await readBody(req);
      state.calls.push({
        method: req.method ?? "GET",
        path: url.pathname,
        query: url.search,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      });
      const method = req.method ?? "GET";
      let match: { status: number; body: unknown } | undefined;
      for (const [rule, reply] of state.routes) {
        const space = rule.indexOf(" ");
        if (rule.slice(0, space) === method && url.pathname.startsWith(rule.slice(space + 1))) {
          match = reply;
          break;
        }
      }
      const status = match?.status ?? 404;
      const payload = JSON.stringify(match?.body ?? { message: "Not Found" });
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}

function githubConfig(apiBase: string): OAuthConfig {
  return {
    redirectBase: null,
    successPath: null,
    stateTtlSeconds: 600,
    github: {
      clientId: null,
      clientSecret: null,
      authorizeUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      apiBase,
    },
    google: {
      clientId: null,
      clientSecret: null,
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      apiBase: "https://openidconnect.googleapis.com",
    },
  };
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
  github: StubGithub;
}

async function fixture(): Promise<Fixture> {
  const github = await startStubGithub();
  const server = await startTestServer({ oauth: githubConfig(github.baseUrl) });
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Github");
  const fx = { server, owner, workspaceId: workspace.id, github };
  openFixtures.push(() => close(fx));
  return fx;
}

async function close(fx: Fixture): Promise<void> {
  await fx.server.close();
  await fx.github.close();
}

function post(fx: Fixture, path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return api(fx.server.baseUrl, "POST", path, {
    body,
    cookie: fx.owner.cookie,
    csrf: fx.owner.csrfToken,
    headers: { ...TOKEN_HEADER, ...headers },
  });
}

describe("github: repo picker", () => {
  it("reports a clean disconnected state when no token is available", async () => {
    const fx = await fixture();
    const result = await api<{ connected: boolean; repos: unknown[] }>(fx.server.baseUrl, "GET", "/api/v1/github/repos", {
      cookie: fx.owner.cookie,
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.connected, false);
    assert.deepEqual(result.body.repos, []);
    assert.equal(fx.github.calls.length, 0, "nothing was asked of GitHub");

    await close(fx);
  });

  it("lists the caller's repositories", async () => {
    const fx = await fixture();
    fx.github.routes.set("GET /user/repos", {
      status: 200,
      body: [
        {
          full_name: "acme/dirgha",
          default_branch: "main",
          private: true,
          description: "control plane",
          updated_at: "2026-11-30T00:00:00Z",
        },
        { full_name: "acme/docs", default_branch: "trunk", private: false, description: null },
      ],
    });

    const result = await api<{ connected: boolean; repos: Array<{ fullName: string; defaultBranch: string }> }>(
      fx.server.baseUrl,
      "GET",
      "/api/v1/github/repos",
      { cookie: fx.owner.cookie, headers: TOKEN_HEADER },
    );
    assert.equal(result.status, 200);
    assert.equal(result.body.connected, true);
    assert.deepEqual(result.body.repos.map((repo) => repo.fullName), ["acme/dirgha", "acme/docs"]);
    assert.equal(result.body.repos[1]?.defaultBranch, "trunk");
    assert.match(fx.github.calls[0]?.query ?? "", /per_page=30/);

    await close(fx);
  });

  it("treats a rejected token as disconnected rather than an error", async () => {
    const fx = await fixture();
    fx.github.routes.set("GET /user/repos", { status: 401, body: { message: "Bad credentials" } });

    const result = await api<{ connected: boolean }>(fx.server.baseUrl, "GET", "/api/v1/github/repos", {
      cookie: fx.owner.cookie,
      headers: TOKEN_HEADER,
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.connected, false);

    await close(fx);
  });
});

describe("github: import", () => {
  async function importFixture(): Promise<Fixture> {
    const fx = await fixture();
    fx.github.routes.set("GET /repos/acme/dirgha/git/trees/", {
      status: 200,
      body: {
        truncated: false,
        tree: [
          { type: "blob", path: "src/index.ts", sha: "sha_ts", size: 120 },
          { type: "blob", path: "README.md", sha: "sha_md", size: 80 },
          { type: "blob", path: "node_modules/left-pad/index.js", sha: "sha_nm", size: 10 },
          { type: "blob", path: ".env", sha: "sha_env", size: 10 },
          { type: "blob", path: "logo.png", sha: "sha_png", size: 10 },
          { type: "tree", path: "src", sha: "sha_dir" },
        ],
      },
    });
    fx.github.routes.set("GET /repos/acme/dirgha/git/blobs/sha_ts", {
      status: 200,
      body: { encoding: "base64", content: Buffer.from("export const x = 1;\n").toString("base64") },
    });
    fx.github.routes.set("GET /repos/acme/dirgha/git/blobs/sha_md", {
      status: 200,
      body: { encoding: "base64", content: Buffer.from("# readme\n").toString("base64") },
    });
    fx.github.routes.set("GET /repos/acme/dirgha", {
      status: 200,
      body: { full_name: "acme/dirgha", default_branch: "main" },
    });
    return fx;
  }

  it("imports the text files, skips vendored, secret and binary paths, and traces it", async () => {
    const fx = await importFixture();
    const result = await post(fx, "/api/v1/github/import", {
      workspaceId: fx.workspaceId,
      repo: "acme/dirgha",
    });

    assert.equal(result.status, 200, `import returned ${result.status}: ${JSON.stringify(result.body)}`);
    const body = result.body as {
      repo: string;
      branch: string;
      files: string[];
      traceId: string;
      baselineSha256: string;
    };
    assert.equal(body.repo, "acme/dirgha");
    assert.equal(body.branch, "main");
    assert.deepEqual(body.files.slice().sort(), ["README.md", "src/index.ts"]);
    assert.match(body.traceId, /^trc_/);
    assert.match(body.baselineSha256, /^[0-9a-f]{64}$/);

    const written = await api<{ files: Array<{ path: string }> }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/files`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(written.status, 200);
    const paths = written.body.files.map((file) => file.path);
    assert.ok(paths.includes("src/index.ts"), "the TypeScript file was imported");
    assert.ok(paths.includes("README.md"), "the markdown file was imported");
    for (const skipped of ["node_modules/left-pad/index.js", ".env", "logo.png"]) {
      assert.ok(!paths.includes(skipped), `${skipped} must not be imported`);
    }

    await close(fx);
  });

  it("requires admin, and requires a workspaceId now that the path has no segment for it", async () => {
    const fx = await importFixture();
    const approver = await registerUser(fx.server, "approver@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "approver@example.com", "approver");

    const asApprover = await api(fx.server.baseUrl, "POST", "/api/v1/github/import", {
      body: { workspaceId: fx.workspaceId, repo: "acme/dirgha" },
      cookie: approver.cookie,
      csrf: approver.csrfToken,
      headers: TOKEN_HEADER,
    });
    assert.equal(asApprover.status, 403, "import is an admin action");

    const noWorkspace = await post(fx, "/api/v1/github/import", { repo: "acme/dirgha" });
    assert.equal(noWorkspace.status, 400);
    assert.match(JSON.stringify(noWorkspace.body), /workspaceId/);

    await close(fx);
  });

  it("returns a clean 502 when GitHub is unreachable, and 404 for a missing repo", async () => {
    const fx = await importFixture();
    fx.github.routes.set("GET /repos/acme/missing", { status: 404, body: { message: "Not Found" } });

    const missing = await post(fx, "/api/v1/github/import", {
      workspaceId: fx.workspaceId,
      repo: "acme/missing",
    });
    assert.equal(missing.status, 404);

    const badRepo = await post(fx, "/api/v1/github/import", {
      workspaceId: fx.workspaceId,
      repo: "not a repo",
    });
    assert.equal(badRepo.status, 400);

    await close(fx);

    const dead = await startStubGithub();
    const deadBase = dead.baseUrl;
    await dead.close();
    const server = await startTestServer({ oauth: githubConfig(deadBase) });
    const owner = await registerUser(server, "owner@example.com");
    const workspace = await createWorkspace(server, owner, "Dead");
    const unreachable = await api(server.baseUrl, "POST", "/api/v1/github/import", {
      body: { workspaceId: workspace.id, repo: "acme/dirgha" },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
      headers: TOKEN_HEADER,
    });
    assert.equal(unreachable.status, 502);
    await server.close();
  });
});

describe("github: pull request", () => {
  it("refuses with no local changes to publish", async () => {
    const fx = await fixture();
    const result = await post(fx, "/api/v1/github/pr", {
      workspaceId: fx.workspaceId,
      repo: "acme/dirgha",
      baseBranch: "main",
      headBranch: "dirgha/change",
      title: "Empty",
    });
    assert.equal(result.status, 400);
    assert.match(JSON.stringify(result.body), /No modified or created files/);
    assert.equal(fx.github.calls.length, 0);

    await close(fx);
  });

  it("creates the branch, writes the files, opens the PR and returns its URL", async () => {
    const fx = await fixture();
    // A real workspace change is what the PR publishes.
    const write = await api(fx.server.baseUrl, "PUT", `/api/v1/workspaces/${fx.workspaceId}/files/content?path=notes.md`, {
      body: { content: "# change\n" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.ok([200, 201].includes(write.status), `workspace write returned ${write.status}`);

    fx.github.routes.set("GET /repos/acme/dirgha/git/ref/heads/", { status: 200, body: { object: { sha: "base_sha" } } });
    fx.github.routes.set("POST /repos/acme/dirgha/git/refs", { status: 201, body: {} });
    fx.github.routes.set("GET /repos/acme/dirgha/contents/", { status: 404, body: { message: "Not Found" } });
    fx.github.routes.set("PUT /repos/acme/dirgha/contents/", { status: 201, body: { content: { sha: "written" } } });
    fx.github.routes.set("POST /repos/acme/dirgha/pulls", {
      status: 201,
      body: { html_url: "https://github.com/acme/dirgha/pull/7", number: 7 },
    });

    const result = await post(fx, "/api/v1/github/pr", {
      workspaceId: fx.workspaceId,
      repo: "acme/dirgha",
      baseBranch: "main",
      headBranch: "dirgha/change",
      title: "Ship notes",
      body: "from the console",
    });
    assert.equal(result.status, 200, `pr returned ${result.status}: ${JSON.stringify(result.body)} calls=${JSON.stringify(fx.github.calls.map((c) => c.method + " " + c.path))}`);
    const body = result.body as { prUrl: string; prNumber: number; branch: string; traceId: string };
    assert.equal(body.prUrl, "https://github.com/acme/dirgha/pull/7");
    assert.equal(body.prNumber, 7);
    assert.equal(body.branch, "dirgha/change");
    assert.match(body.traceId, /^trc_/);

    const created = fx.github.calls.find((call) => call.path === "/repos/acme/dirgha/git/refs");
    assert.deepEqual(created?.body, { ref: "refs/heads/dirgha/change", sha: "base_sha" });

    const opened = fx.github.calls.find((call) => call.path === "/repos/acme/dirgha/pulls");
    assert.equal(opened?.body.head, "dirgha/change");
    assert.equal(opened?.body.base, "main");
    assert.match(String(opened?.body.body), /Signed Lokahi trace: trc_/);

    await close(fx);
  });

  it("maps a GitHub 422 to a clear conflict and refuses identical branches early", async () => {
    const fx = await fixture();
    await api(fx.server.baseUrl, "PUT", `/api/v1/workspaces/${fx.workspaceId}/files/content?path=a.md`, {
      body: { content: "x\n" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });

    const sameBranch = await post(fx, "/api/v1/github/pr", {
      workspaceId: fx.workspaceId,
      repo: "acme/dirgha",
      baseBranch: "main",
      headBranch: "main",
      title: "x",
    });
    assert.equal(sameBranch.status, 400);

    fx.github.routes.set("POST /repos/acme/dirgha/pulls", { status: 422, body: { message: "A pull request already exists" } });
    fx.github.routes.set("GET /repos/acme/dirgha/git/ref/heads/", { status: 200, body: { object: { sha: "base_sha" } } });
    fx.github.routes.set("POST /repos/acme/dirgha/git/refs", { status: 422, body: { message: "Reference already exists" } });
    fx.github.routes.set("GET /repos/acme/dirgha/contents/", { status: 404, body: { message: "Not Found" } });
    fx.github.routes.set("PUT /repos/acme/dirgha/contents/", { status: 201, body: { content: { sha: "written" } } });

    const conflict = await post(fx, "/api/v1/github/pr", {
      workspaceId: fx.workspaceId,
      repo: "acme/dirgha",
      baseBranch: "main",
      headBranch: "dirgha/other",
      title: "x",
    });
    assert.equal(conflict.status, 409);

    await close(fx);
  });
});
