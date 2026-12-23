/**
 * Artifact publishing.
 *
 * Published artifacts are stored in SQLite and served from a dedicated public
 * route with a sandbox-only CSP. The sandbox gives each artifact an opaque
 * origin: scripts run, but the document cannot read dirgha.ai cookies, storage
 * or DOM. GitHub export calls the real REST API with the caller's token held
 * in memory only — no token is ever written to the database or the logs.
 */

import { randomToken } from "../lib/crypto.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { ApiError, badRequest, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { enforcePlanQuota } from "../workspaces/quotas.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import type { PublishedArtifactRow } from "../types.ts";

const PUBLIC_BASE = "https://dirgha.ai/api/v1/artifacts/public";
const MAX_CODE_BYTES = 2 * 1024 * 1024;
const GITHUB_TIMEOUT_MS = 25_000;
const KINDS = ["html", "svg", "code", "text", "diff"] as const;
type Kind = (typeof KINDS)[number];

function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  let suffix = randomToken(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 4);
  while (suffix.length < 4) suffix += randomToken(4).toLowerCase().replace(/[^a-z0-9]/g, "");
  return `${base || "artifact"}-${suffix.slice(0, 4)}`;
}

function artifactDto(row: PublishedArtifactRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    slug: row.slug,
    title: row.title,
    kind: row.kind,
    language: row.language,
    code: row.code,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    publicUrl: `${PUBLIC_BASE}/${row.slug}`,
  };
}

function contentTypeOf(row: PublishedArtifactRow): string {
  if (row.kind === "html") return "text/html; charset=utf-8";
  if (row.kind === "svg") return "image/svg+xml; charset=utf-8";
  return "text/plain; charset=utf-8";
}

function redact(text: string, secret: string): string {
  return text.split(secret).join("[redacted]");
}

async function githubRequest(
  base: string,
  path: string,
  method: "POST" | "PUT",
  token: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const url = `${base}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "dirgha-console",
      },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new ApiError(502, "github_unreachable", "Could not reach the GitHub API", {
      reason: redact(error instanceof Error ? error.message : String(error), token).slice(0, 400),
    });
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    throw new ApiError(502, "github_api_error", `GitHub returned HTTP ${response.status}`, {
      reason: redact(text, token).slice(0, 600),
    });
  }
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ApiError(502, "github_api_error", "GitHub returned a response that was not JSON");
  }
}

function validateRepo(value: string): { owner: string; repo: string } {
  const parts = value.replace(/^\/+/, "").replace(/\/+$/, "").split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw badRequest('Field "repo" must be "owner/repo" when mode is "repo"');
  }
  return { owner: parts[0] as string, repo: parts[1] as string };
}

export function registerArtifactRoutes(router: Router, _ctx: AppContext): void {
  /** Public render: sandboxed, opaque origin, no dirgha.ai cookies or storage. */
  router.get("/api/v1/artifacts/public/:slug", async (ctx) => {
    const slug = ctx.params.slug as string;
    const row = ctx.repo.publishedArtifactBySlug(slug);
    if (!row) throw notFound("Published artifact not found");

    const csp = "sandbox allow-scripts; default-src 'unsafe-inline' 'unsafe-eval' data: blob:;";
    ctx.res.setHeader("content-security-policy", csp);
    ctx.res.setHeader("x-content-type-options", "nosniff");
    ctx.res.setHeader("content-type", contentTypeOf(row));
    ctx.res.setHeader("content-length", Buffer.byteLength(row.code));
    ctx.res.setHeader("cache-control", "no-store");
    ctx.res.setHeader("x-artifact-slug", row.slug);
    ctx.res.writeHead(200);
    ctx.res.end(row.code);
    return undefined;
  });

  router.post("/api/v1/artifacts/publish", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = requireString(ctx.body, "workspaceId", { maxLength: 120 });
    requireWorkspaceRole(ctx, identity, workspaceId, "admin");
    const title = requireString(ctx.body, "title", { maxLength: 160 });
    const kind = optionalString(ctx.body, "kind") ?? "html";
    if (!(KINDS as readonly string[]).includes(kind)) {
      throw badRequest(`Field "kind" must be one of ${KINDS.join(", ")}`);
    }
    const language = optionalString(ctx.body, "language") ?? kind;
    const code = requireString(ctx.body, "code");
    const codeBytes = Buffer.byteLength(code);
    if (codeBytes > MAX_CODE_BYTES) throw badRequest("Artifact code exceeds 2 MB");
    // Stored bytes are a plan limit: the artifact is refused before the row is
    // written, so a workspace at its storage ceiling cannot keep growing.
    enforcePlanQuota(ctx.repo, workspaceId, "storageBytes", ctx.now().toISOString(), {
      requested: codeBytes,
    });

    const row = ctx.repo.createPublishedArtifact({
      id: `art_${randomToken(12)}`,
      workspaceId,
      slug: slugify(title),
      title,
      kind: kind as Kind,
      language,
      code,
      createdBy: identity.userId,
      createdAt: ctx.now().toISOString(),
    });
    return { status: 201, body: { artifact: artifactDto(row), publicUrl: `${PUBLIC_BASE}/${row.slug}` } };
  });

  router.delete("/api/v1/artifacts/:slug", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const workspaceId = ctx.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(ctx, identity, workspaceId, "admin");
    const deleted = ctx.repo.deletePublishedArtifact(workspaceId, ctx.params.slug as string);
    if (!deleted) throw notFound("Published artifact not found");
    return { status: 204 };
  });

  router.get("/api/v1/artifacts", async (ctx) => {
    const identity = requireIdentity(ctx);
    const workspaceId = ctx.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(ctx, identity, workspaceId, "viewer");
    const artifacts = ctx.repo.listPublishedArtifacts(workspaceId).map(artifactDto);
    return { body: { artifacts } };
  });

  router.post("/api/v1/artifacts/publish-github", async (ctx) => {
    const identity = requireIdentity(ctx);
    requireCsrf(ctx, identity);
    const title = requireString(ctx.body, "title", { maxLength: 160 });
    const filename = requireString(ctx.body, "filename", { maxLength: 120 });
    if (!/^[A-Za-z0-9._-]+$/.test(filename)) {
      throw badRequest('Field "filename" may contain only letters, digits, dot, dash and underscore');
    }
    const code = requireString(ctx.body, "code");
    if (Buffer.byteLength(code) > MAX_CODE_BYTES) throw badRequest("Artifact code exceeds 2 MB");
    const description = optionalString(ctx.body, "description") ?? `Published from Dirgha Workspace: ${title}`;
    const token = requireString(ctx.body, "githubToken", { maxLength: 200 });
    const apiBase = ctx.config.oauth.github.apiBase;
    const mode = optionalString(ctx.body, "mode") ?? "gist";
    if (mode !== "gist" && mode !== "repo") throw badRequest('Field "mode" must be "gist" or "repo"');

    let htmlUrl: string;
    if (mode === "gist") {
      const result = await githubRequest(apiBase, "/gists", "POST", token, {
        description: description.slice(0, 500),
        public: false,
        files: { [filename]: { content: code } },
      });
      htmlUrl = typeof result.html_url === "string" ? result.html_url : "";
    } else {
      const repoValue = requireString(ctx.body, "repo", { maxLength: 160 });
      const { owner, repo } = validateRepo(repoValue);
      const path = requireString(ctx.body, "path", { maxLength: 300 })
        .replace(/^\/+/, "")
        .replace(/\/{2,}/g, "/");
      if (path.split("/").some((part) => part === ".." || part === ".")) {
        throw badRequest('Field "path" must not contain traversal segments');
      }
      const branch = optionalString(ctx.body, "branch") ?? "main";
      const encodedPath = path.split("/").map(encodeURIComponent).join("/");
      const result = await githubRequest(
        apiBase,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`,
        "PUT",
        token,
        {
          message: description.slice(0, 500),
          content: Buffer.from(code, "utf8").toString("base64"),
          branch,
        },
      );
      const content = isRecord(result.content) ? result.content : {};
      htmlUrl =
        (typeof content.html_url === "string" ? content.html_url : undefined) ??
        `https://github.com/${owner}/${repo}/blob/${branch}/${path}`;
    }
    if (!htmlUrl) throw new ApiError(502, "github_api_error", "GitHub did not return a URL");
    return { status: 201, body: { ok: true, htmlUrl } };
  });
}
