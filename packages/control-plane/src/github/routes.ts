/**
 * Real GitHub repo picker, import and one-click Pull Request.
 *
 * The GitHub OAuth token is encrypted with DIRGHA_MASTER_KEY when the callback
 * stores it; an `x-github-token` header (PAT or another browser-only token)
 * overrides it per request. No token means a clean disconnected response,
 * never an error. Imports and PRs are Lokahi-checked and leave signed traces.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { optionalString, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { decryptSecret, sha256Hex } from "../lib/crypto.ts";
import type { Identity } from "../types.ts";
import {
  appendSignedTrace,
  lokahiCheck,
  seedWorkspaceBaselines,
  workspaceDiffs,
  writeWorkspaceFile,
} from "../workspaces/files.ts";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_IMPORT_FILES = 40;
const MAX_FILE_BYTES = 256 * 1024;

const TEXT_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "md", "markdown", "html", "htm", "css", "scss",
  "less", "yml", "yaml", "toml", "ini", "xml", "py", "rs", "go", "java", "kt", "c", "h", "cc", "cpp", "hpp",
  "cs", "rb", "php", "swift", "sql", "graphql", "vue", "svelte", "txt", "sh", "bash", "ps1", "dockerfile",
  "gitignore", "editorconfig", "prettierrc", "eslintrc", "lock", "properties", "svg",
]);
const KNOWN_TEXT_FILES = new Set([
  "readme", "license", "notice", "makefile", "dockerfile", "changelog", "contributing", "authors",
  ".gitignore", ".env.example", ".editorconfig", ".prettierrc", ".eslintrc",
]);
const SKIP_DIRECTORIES = /(^|\/)(node_modules|\.git|dist|build|coverage|\.next|vendor|__pycache__|target)(\/|$)/;
const BINARY_OR_SECRET =
  /\.(pem|p12|pfx|key|crt|der|bin|exe|dll|so|dylib|png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|tar|rar|7z|woff2?|ttf|eot|mp4|mp3|wav|wasm|pyc|class|db|sqlite)$/i;

function textFile(path: string): boolean {
  if (SKIP_DIRECTORIES.test(path)) return false;
  if (/(^|\/)\.env(\.|$)/i.test(path)) return false;
  if (BINARY_OR_SECRET.test(path)) return false;
  if (/(^|\/)(id_rsa|id_ed25519|credentials|secret|secrets)(\.|$)/i.test(path)) return false;
  const name = (path.split("/").pop() ?? "").toLowerCase();
  if (KNOWN_TEXT_FILES.has(name)) return true;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : "";
  return TEXT_EXTENSIONS.has(ext);
}

function requireRepo(value: string): string {
  if (!REPO_RE.test(value)) throw badRequest('Field "repo" must be "owner/name"');
  return value;
}

function requireBranch(value: string, field: string): string {
  if (value.length > 200 || value.startsWith("-") || value.includes("..") || value.includes("//")) {
    throw badRequest(`Field "${field}" is not a valid git branch`);
  }
  if (!/^[A-Za-z0-9_.@+\/-]+$/.test(value)) throw badRequest(`Field "${field}" is not a valid git branch`);
  return value;
}

function encodeRepo(repo: string): string {
  return repo.split("/").map(encodeURIComponent).join("/");
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

async function githubRequest<T>(
  ctx: AppContext,
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "dirgha-control-plane",
    "content-type": "application/json",
  };
  const endpoint = `${ctx.config.oauth.github.apiBase}${path}`;
  // A dead or slow GitHub must read as "provider unavailable", not as our own
  // internal error: the console tells the user to retry, not to file a bug.
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error";
    throw new ApiError(502, "github_unavailable", `GitHub is unreachable (${reason})`);
  }
  if (response.status === 401) {
    throw new ApiError(401, "github_token_invalid", "GitHub rejected this token; re-sign in or pass x-github-token");
  }
  if (response.status === 403) {
    throw new ApiError(403, "github_forbidden", "GitHub denied access; the token needs the repo scope");
  }
  if (response.status === 404) throw notFound("GitHub repository, branch or resource not found");
  if (response.status === 422) throw conflict("GitHub refused the operation (branch may already exist)");
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new ApiError(502, "github_unavailable", `GitHub returned HTTP ${response.status}: ${detail.slice(0, 200)}`);
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (text.length === 0) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(502, "github_unavailable", "GitHub returned a non-JSON response");
  }
}

/** A per-request token wins; otherwise use the encrypted OAuth token. */
function resolveToken(ctx: RequestContext, identity: Identity): string | undefined {
  const header = ctx.req.headers["x-github-token"];
  if (typeof header === "string" && header.trim().length > 0) {
    const token = header.trim();
    if (token.length > 512 || /\s/.test(token)) throw badRequest("Invalid x-github-token header");
    return token;
  }
  if (!ctx.config.masterKey) return undefined;
  const stored = ctx.repo.oauthToken(identity.userId, "github");
  if (!stored) return undefined;
  try {
    return decryptSecret(stored.tokenCiphertext, ctx.config.masterKey);
  } catch {
    return undefined;
  }
}

function requireToken(ctx: RequestContext, identity: Identity): string {
  const token = resolveToken(ctx, identity);
  if (!token) {
    throw new ApiError(400, "github_not_connected", "Sign in with GitHub or pass an x-github-token header");
  }
  return token;
}

interface RepoDto {
  fullName: string;
  defaultBranch: string;
  private: boolean;
  description: string | null;
  updatedAt: string;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function repoDto(row: Record<string, unknown>): RepoDto {
  return {
    fullName: str(row.full_name),
    defaultBranch: str(row.default_branch) || "main",
    private: row.private === true,
    description: typeof row.description === "string" ? row.description : null,
    updatedAt: str(row.updated_at),
  };
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  state: string;
  htmlUrl: string;
  author: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  labels: string[];
}

/**
 * GitHub's issues endpoint also returns pull requests (any item with a
 * `pull_request` key). The control plane keeps the two surfaces separate:
 * this route lists issues only, and PR creation stays on POST /github/pr.
 */
export function isPullRequestIssue(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    "pull_request" in (raw as Record<string, unknown>)
  );
}

export function mapGitHubIssue(raw: unknown): GitHubIssueSummary {
  const row: Record<string, unknown> =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const user =
    typeof row.user === "object" && row.user !== null
      ? (row.user as Record<string, unknown>)
      : null;
  const labels = (Array.isArray(row.labels) ? row.labels : [])
    .map((label) => {
      if (typeof label === "string") return label;
      if (typeof label === "object" && label !== null) {
        return str((label as Record<string, unknown>).name);
      }
      return "";
    })
    .filter((label) => label.length > 0);
  return {
    number: typeof row.number === "number" ? row.number : 0,
    title: str(row.title),
    state: str(row.state) || "open",
    htmlUrl: str(row.html_url),
    author: user && typeof user.login === "string" ? user.login : null,
    createdAt: typeof row.created_at === "string" ? row.created_at : null,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
    labels,
  };
}

export function registerGithubRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/github/repos", async (request) => {
    const identity = requireIdentity(request);
    const token = resolveToken(request, identity);
    if (!token) return { body: { connected: false, repos: [] } };
    try {
      const repos = await githubRequest<unknown[]>(
        request,
        token,
        "/user/repos?sort=updated&per_page=30",
      );
      const clean = (Array.isArray(repos) ? repos : [])
        .filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
        .map(repoDto);
      return { body: { connected: true, repos: clean } };
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return { body: { connected: false, repos: [] } };
      }
      throw error;
    }
  });

  router.get("/api/v1/github/issues", async (request) => {
    const identity = requireIdentity(request);
    const repo = requireRepo((request.query.repo ?? "").trim());
    const stateParam = (request.query.state ?? "open").trim();
    if (stateParam !== "open" && stateParam !== "closed" && stateParam !== "all") {
      throw badRequest('Query parameter "state" must be one of open, closed, all');
    }
    const token = resolveToken(request, identity);
    if (!token) return { body: { connected: false, repo, state: stateParam, issues: [] } };
    try {
      const rows = await githubRequest<unknown[]>(
        request,
        token,
        `/repos/${encodeRepo(repo)}/issues?state=${stateParam}&per_page=50&sort=updated&direction=desc`,
      );
      const issues = (Array.isArray(rows) ? rows : [])
        .filter((row) => !isPullRequestIssue(row))
        .filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
        .map(mapGitHubIssue);
      return { body: { connected: true, repo, state: stateParam, issues } };
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return { body: { connected: false, repo, state: stateParam, issues: [] } };
      }
      throw error;
    }
  });

  router.post("/api/v1/github/import", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = requireString(request.body, "workspaceId", { maxLength: 120 });
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const repo = requireRepo(requireString(request.body, "repo", { maxLength: 200 }));
    const requestedBranch = optionalString(request.body, "branch");
    if (requestedBranch) requireBranch(requestedBranch, "branch");
    const token = requireToken(request, identity);
    const encodedRepo = encodeRepo(repo);

    const meta = await githubRequest<Record<string, unknown>>(request, token, `/repos/${encodedRepo}`);
    const branch = requestedBranch ?? (str(meta.default_branch) || "main");
    const tree = await githubRequest<{ tree?: Array<Record<string, unknown>>; truncated?: boolean }>(
      request,
      token,
      `/repos/${encodedRepo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    );
    const entries = Array.isArray(tree.tree) ? tree.tree : [];
    const selected = entries
      .filter((entry) => entry.type === "blob" && typeof entry.path === "string" && typeof entry.sha === "string")
      .filter((entry) => {
        const path = entry.path as string;
        const size = typeof entry.size === "number" ? entry.size : 0;
        return size <= MAX_FILE_BYTES && path.length <= 500 && textFile(path);
      })
      .slice(0, MAX_IMPORT_FILES);

    const files: string[] = [];
    const skipped: string[] = [];
    for (const entry of selected) {
      const path = entry.path as string;
      const sha = entry.sha as string;
      if (lokahiCheck("write", path).verdict !== "ALLOW") {
        skipped.push(`${path}:lokahi_refused`);
        continue;
      }
      try {
        const blob = await githubRequest<{ content?: string; encoding?: string }>(
          request,
          token,
          `/repos/${encodedRepo}/git/blobs/${encodeURIComponent(sha)}`,
        );
        if (blob.encoding !== "base64" || typeof blob.content !== "string") {
          skipped.push(`${path}:not_text`);
          continue;
        }
        const bytes = Buffer.from(blob.content.replace(/\s/g, ""), "base64");
        if (bytes.byteLength > MAX_FILE_BYTES) {
          skipped.push(`${path}:too_large`);
          continue;
        }
        const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (content.includes("\0")) {
          skipped.push(`${path}:binary`);
          continue;
        }
        writeWorkspaceFile(request, workspaceId, path, content, identity.userId);
        files.push(path);
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 80) : "unknown";
        skipped.push(`${path}:${reason}`);
      }
    }

    // The imported bytes are the new baseline, so the Diff tab shows real work
    // done after import instead of the entire upstream repository.
    seedWorkspaceBaselines(request, workspaceId, files);
    const traceId = appendSignedTrace(
      request,
      workspaceId,
      "github.import",
      "ALLOW",
      `Imported ${files.length} files from ${repo}@${branch}`,
      { repo, branch, files, skipped, truncated: tree.truncated === true },
      identity.userId,
    );
    return {
      body: {
        connected: true,
        workspaceId,
        repo,
        branch,
        files,
        skipped,
        traceId,
        baselineSha256: sha256Hex(files.join("\n")),
      },
    };
  });

  router.post("/api/v1/github/pr", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = requireString(request.body, "workspaceId", { maxLength: 120 });
    requireWorkspaceRole(request, identity, workspaceId, "approver");
    const repo = requireRepo(requireString(request.body, "repo", { maxLength: 200 }));
    const baseBranch = requireBranch(requireString(request.body, "baseBranch", { maxLength: 200 }), "baseBranch");
    const headBranch = requireBranch(requireString(request.body, "headBranch", { maxLength: 200 }), "headBranch");
    if (baseBranch === headBranch) throw badRequest("Head and base branches must differ");
    const title = requireString(request.body, "title", { maxLength: 200 });
    const body = optionalString(request.body, "body") ?? "";
    const token = requireToken(request, identity);
    const encodedRepo = encodeRepo(repo);

    // Lokahi pre-push check: every file in the PR is checked before any remote
    // write happens, and a refusal fails closed.
    const changes = workspaceDiffs(request, workspaceId).filter((diff) => diff.status !== "deleted");
    const files: Array<{ path: string; content: string }> = [];
    for (const diff of changes) {
      const decision = lokahiCheck("write", diff.path);
      if (decision.verdict !== "ALLOW") throw forbidden(decision.reason);
      if (typeof diff.after !== "string") continue;
      files.push({ path: diff.path, content: diff.after });
    }
    if (files.length === 0) throw badRequest("No modified or created files to publish");
    const traceId = appendSignedTrace(
      request,
      workspaceId,
      "github.pr.create",
      "INFO",
      `Lokahi pre-push check passed for ${files.length} file(s)`,
      {
        repo,
        baseBranch,
        headBranch,
        title,
        files: files.map((file) => file.path),
        lokahi: { checked: files.length, refused: 0, ruleId: "allow.sandboxed_workspace_file" },
      },
      identity.userId,
    );

    const baseRef = await githubRequest<{ object?: { sha?: string } }>(
      request,
      token,
      `/repos/${encodedRepo}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
    );
    const baseSha = baseRef.object?.sha;
    if (!baseSha) throw new ApiError(502, "github_unavailable", "GitHub returned no sha for the base branch");
    await githubRequest(request, token, `/repos/${encodedRepo}/git/refs`, {
      method: "POST",
      body: { ref: `refs/heads/${headBranch}`, sha: baseSha },
    });

    for (const file of files) {
      let existingSha: string | undefined;
      try {
        const current = await githubRequest<{ sha?: string }>(
          request,
          token,
          `/repos/${encodedRepo}/contents/${encodePath(file.path)}?ref=${encodeURIComponent(baseBranch)}`,
        );
        existingSha = current.sha;
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
      }
      await githubRequest(request, token, `/repos/${encodedRepo}/contents/${encodePath(file.path)}`, {
        method: "PUT",
        body: {
          message: `Dirgha quest: ${file.path}`,
          content: Buffer.from(file.content, "utf8").toString("base64"),
          branch: headBranch,
          ...(existingSha ? { sha: existingSha } : {}),
        },
      });
    }

    const pr = await githubRequest<{ html_url?: string; number?: number }>(
      request,
      token,
      `/repos/${encodedRepo}/pulls`,
      {
        method: "POST",
        body: {
          title,
          body: `${body}${body.length > 0 ? "\n\n" : ""}Signed Lokahi trace: ${traceId}`,
          head: headBranch,
          base: baseBranch,
        },
      },
    );
    return {
      body: {
        prUrl: str(pr.html_url),
        prNumber: typeof pr.number === "number" ? pr.number : 0,
        branch: headBranch,
        traceId,
      },
    };
  });
}
