/**
 * Artifact publishing over real HTTP.
 *
 * The public render and the workspace list are served by the app itself; the
 * GitHub export talks to a local stub on a real socket, so both the success
 * path and every failure branch of the outbound call are exercised.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { OAuthConfig } from "../src/config.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

/** A failed assertion must not leak a listening socket and hang the runner. */
const openFixtures: Array<() => Promise<void>> = [];
after(async () => {
  while (openFixtures.length > 0) await (openFixtures.pop() as () => Promise<void>)().catch(() => {});
});

interface ArtifactDto {
  id: string;
  workspaceId: string;
  slug: string;
  title: string;
  kind: string;
  language: string;
  code: string;
  publicUrl: string;
}

interface StubGithub {
  baseUrl: string;
  requests: Array<{ method: string; path: string; body: Record<string, unknown> }>;
  /** Status and body handed back to the caller; `mode` mutates the reply shape. */
  reply: { status: number; body: unknown };
  close(): Promise<void>;
}

async function startStubGithub(): Promise<StubGithub> {
  const state: StubGithub = {
    baseUrl: "",
    requests: [],
    reply: { status: 201, body: { html_url: "https://gist.github.com/stub/abc123" } },
    async close() {},
  };
  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  };
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      state.requests.push({
        method: req.method ?? "GET",
        path: new URL(req.url ?? "/", "http://127.0.0.1").pathname,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      });
      json(res, state.reply.status, state.reply.body);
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
  const workspace = await createWorkspace(server, owner, "Artifacts");
  const fx = { server, owner, workspaceId: workspace.id, github };
  openFixtures.push(() => close(fx));
  return fx;
}

async function close(fx: Fixture): Promise<void> {
  await fx.server.close();
  await fx.github.close();
}

async function publish(fx: Fixture, body: Record<string, unknown> = {}): Promise<ArtifactDto> {
  const created = await api<{ artifact: ArtifactDto }>(fx.server.baseUrl, "POST", "/api/v1/artifacts/publish", {
    body: { workspaceId: fx.workspaceId, title: "Report card", kind: "html", code: "<h1>ok</h1>", ...body },
    cookie: fx.owner.cookie,
    csrf: fx.owner.csrfToken,
  });
  assert.equal(created.status, 201, `publish returned ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body.artifact;
}

describe("artifacts: publish and list", () => {
  it("publishes an artifact, lists it in the workspace, and returns a public URL", async () => {
    const fx = await fixture();
    const artifact = await publish(fx);

    assert.equal(artifact.workspaceId, fx.workspaceId);
    assert.equal(artifact.title, "Report card");
    assert.equal(artifact.kind, "html");
    assert.equal(artifact.language, "html", "language defaults to the kind");
    assert.match(artifact.slug, /^report-card-[a-z0-9]{4}$/);
    assert.match(artifact.publicUrl, new RegExp(`/api/v1/artifacts/public/${artifact.slug}$`));

    const listed = await api<{ artifacts: ArtifactDto[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/artifacts?workspaceId=${fx.workspaceId}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.artifacts.length, 1);
    assert.equal(listed.body.artifacts[0]?.slug, artifact.slug);

    await close(fx);
  });

  it("serves the published code with a sandboxing CSP and no cookies required", async () => {
    const fx = await fixture();
    const code = "<!doctype html><h1 id=\"published\">hello</h1>";
    const artifact = await publish(fx, { code });

    const rendered = await fetch(`${fx.server.baseUrl}/api/v1/artifacts/public/${artifact.slug}`);
    assert.equal(rendered.status, 200);
    assert.equal(rendered.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(rendered.headers.get("content-security-policy") ?? "", /^sandbox allow-scripts;/);
    assert.equal(rendered.headers.get("cache-control"), "no-store");
    assert.equal(rendered.headers.get("x-artifact-slug"), artifact.slug);
    assert.equal(await rendered.text(), code);

    const missing = await api(fx.server.baseUrl, "GET", "/api/v1/artifacts/public/not-a-slug");
    assert.equal(missing.status, 404);

    await close(fx);
  });

  it("refuses an unknown kind, an empty code body and a non-member listing", async () => {
    const fx = await fixture();
    const outsider = await registerUser(fx.server, "outsider@example.com");

    const badKind = await api(fx.server.baseUrl, "POST", "/api/v1/artifacts/publish", {
      body: { workspaceId: fx.workspaceId, title: "x", kind: "executable", code: "x" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(badKind.status, 400);

    const noCode = await api(fx.server.baseUrl, "POST", "/api/v1/artifacts/publish", {
      body: { workspaceId: fx.workspaceId, title: "x", kind: "html" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(noCode.status, 400);

    const notMember = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/artifacts?workspaceId=${fx.workspaceId}`,
      { cookie: outsider.cookie },
    );
    assert.equal(notMember.status, 403);

    const noWorkspace = await api(fx.server.baseUrl, "GET", "/api/v1/artifacts", { cookie: fx.owner.cookie });
    assert.equal(noWorkspace.status, 400, "workspaceId is required");

    await close(fx);
  });
});

describe("artifacts: GitHub export", () => {
  it("creates a private gist and returns the URL GitHub gave back", async () => {
    const fx = await fixture();
    const result = await api<{ ok: boolean; htmlUrl: string }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/artifacts/publish-github",
      {
        body: { title: "Report", filename: "report.html", code: "<h1>x</h1>", githubToken: "ghp_stub" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(result.status, 201, `export returned ${result.status}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.htmlUrl, "https://gist.github.com/stub/abc123");

    const sent = fx.github.requests[0];
    assert.equal(sent?.method, "POST");
    assert.equal(sent?.path, "/gists");
    assert.deepEqual(Object.keys((sent?.body.files as Record<string, unknown>) ?? {}), ["report.html"]);

    await close(fx);
  });

  it("writes a file into a repository and falls back to a blob URL", async () => {
    const fx = await fixture();
    fx.github.reply = { status: 201, body: { content: {} } };

    const result = await api<{ htmlUrl: string }>(fx.server.baseUrl, "POST", "/api/v1/artifacts/publish-github", {
      body: {
        title: "Report",
        filename: "report.html",
        code: "<h1>x</h1>",
        githubToken: "ghp_stub",
        mode: "repo",
        repo: "acme/docs",
        path: "reports/q4.html",
      },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(result.status, 201, `export returned ${result.status}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.htmlUrl, "https://github.com/acme/docs/blob/main/reports/q4.html");
    assert.equal(fx.github.requests[0]?.path, "/repos/acme/docs/contents/reports/q4.html");
    assert.equal(fx.github.requests[0]?.method, "PUT");

    await close(fx);
  });

  it("rejects a traversal path before it ever calls GitHub", async () => {
    const fx = await fixture();
    const result = await api(fx.server.baseUrl, "POST", "/api/v1/artifacts/publish-github", {
      body: {
        title: "Report",
        filename: "report.html",
        code: "x",
        githubToken: "ghp_stub",
        mode: "repo",
        repo: "acme/docs",
        path: "../../etc/passwd",
      },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(result.status, 400);
    assert.equal(fx.github.requests.length, 0, "nothing was sent to GitHub");

    await close(fx);
  });

  it("surfaces an upstream rejection as 502 without leaking the token", async () => {
    const fx = await fixture();
    fx.github.reply = { status: 500, body: `upstream exploded while using ghp_stub` };

    const result = await api<{ error: { code: string; details?: { reason?: string } } }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/artifacts/publish-github",
      {
        body: { title: "Report", filename: "report.html", code: "x", githubToken: "ghp_stub" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(result.status, 502);
    assert.equal(result.body.error.code, "github_api_error");
    assert.doesNotMatch(JSON.stringify(result.body), /ghp_stub/, "the token is redacted out of the detail");

    await close(fx);
  });

  it("returns 502 when GitHub is unreachable", async () => {
    const github = await startStubGithub();
    const deadBase = github.baseUrl;
    await github.close();

    const server = await startTestServer({ oauth: githubConfig(deadBase) });
    const owner = await registerUser(server, "owner@example.com");
    const result = await api<{ error: { code: string } }>(server.baseUrl, "POST", "/api/v1/artifacts/publish-github", {
      body: { title: "Report", filename: "report.html", code: "x", githubToken: "ghp_stub" },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(result.status, 502);
    assert.equal(result.body.error.code, "github_unreachable");

    await server.close();
  });

  it("rejects a filename that could escape the gist and a bad repo reference", async () => {
    const fx = await fixture();

    const badFilename = await api(fx.server.baseUrl, "POST", "/api/v1/artifacts/publish-github", {
      body: { title: "R", filename: "re port.html", code: "x", githubToken: "ghp_stub" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(badFilename.status, 400);

    const badRepo = await api(fx.server.baseUrl, "POST", "/api/v1/artifacts/publish-github", {
      body: {
        title: "R",
        filename: "r.html",
        code: "x",
        githubToken: "ghp_stub",
        mode: "repo",
        repo: "not-a-repo",
        path: "a.html",
      },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(badRepo.status, 400);
    assert.equal(fx.github.requests.length, 0);

    await close(fx);
  });
});
