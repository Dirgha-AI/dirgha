/**
 * Transport contract for the desktop Repo Wiki panel.
 *
 * The wiki is produced by the CLI (`dirgha wiki build`) as a static artifact
 * at `.dirgha/wiki/wiki.json`. There is no dedicated `wiki/*` app-server
 * method, so the panel reads that one file through the existing `file/read`
 * method and validates it here. Nothing else is read, guessed or synthesised.
 *
 * Failure policy: every unexpected condition becomes `offline` (with its
 * reason) or `missing` (the artifact is not there). A malformed, truncated or
 * unsupported artifact is `offline`; it is never partially rendered.
 *
 * The wire contract is documented in `docs/release/desktop-repo-wiki-panel.md`.
 */

import type { ClientRuntime } from "../../rpc/contracts";
import {
  WIKI_JSON_PATH,
  WIKI_SCHEMA_VERSION,
  buildWikiIndex,
  type WikiArchitecture,
  type WikiDependencyEdge,
  type WikiDependencyKind,
  type WikiFileEntry,
  type WikiGroup,
  type WikiModel,
  type WikiModule,
  type WikiPage,
  type WikiTechStack,
} from "./wikiModel";

/** `file/read` on the app server caps a single read at 128 KiB. */
export const WIKI_MAX_BYTES = 128 * 1024;

export type WikiReadOutcome =
  | { status: "found"; text: string }
  | { status: "missing" }
  | { status: "error"; message: string; code: string; retryable: boolean };

export interface WikiArtifactSource {
  /** Read one repo-relative path, or report why it cannot be read. */
  read(path: string, maxBytes: number): Promise<WikiReadOutcome>;
}

export type WikiLoadResult =
  | {
      status: "ready";
      model: WikiModel;
      pages: WikiPage[];
      groups: WikiGroup[];
    }
  | { status: "missing"; message: string }
  | {
      status: "offline";
      message: string;
      code: string | null;
      retryable: boolean;
    };

export interface WikiClient {
  readonly id: string;
  load(): Promise<WikiLoadResult>;
}

export type WikiModelParse =
  | { ok: true; model: WikiModel }
  | { ok: false; reason: string };

const DEPENDENCY_KINDS: readonly WikiDependencyKind[] = [
  "local",
  "external",
  "unresolved",
];

const MISSING_MESSAGE =
  "No generated wiki was found for this repository. Run `dirgha wiki build` in the repository, then reload this panel.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((item) => typeof item === "string") ? value.slice() : null;
}

function parseFile(value: unknown): WikiFileEntry | string {
  if (!isRecord(value)) return "a file entry is not an object";
  const path = asString(value.path);
  const hash = asString(value.hash);
  const language = asString(value.language);
  const exports = asStringArray(value.exports);
  const imports = asStringArray(value.imports);
  if (!path || !hash || !language || !exports || !imports) {
    return "a file entry is missing path, hash, language, exports or imports";
  }
  return { path, hash, language, exports, imports };
}

function parseModule(value: unknown): WikiModule | string {
  if (!isRecord(value)) return "a module is not an object";
  const directory = asString(value.directory);
  if (!directory) return "a module is missing its directory";
  if (!Array.isArray(value.files)) return "a module is missing its files";
  const files: WikiFileEntry[] = [];
  for (const entry of value.files) {
    const parsed = parseFile(entry);
    if (typeof parsed === "string") return parsed;
    files.push(parsed);
  }
  return { directory, files };
}

function parseEdge(value: unknown): WikiDependencyEdge | string {
  if (!isRecord(value)) return "a dependency edge is not an object";
  const from = asString(value.from);
  const to = asString(value.to);
  const specifier = asString(value.specifier);
  const kind = asString(value.kind);
  if (!from || !to || !specifier || !kind) {
    return "a dependency edge is missing from, to, specifier or kind";
  }
  if (!DEPENDENCY_KINDS.includes(kind as WikiDependencyKind)) {
    return `a dependency edge has an unknown kind: ${kind}`;
  }
  return { from, to, specifier, kind: kind as WikiDependencyKind };
}

function parseTechStack(value: unknown): WikiTechStack | string {
  if (!isRecord(value)) return "techStack is not an object";
  const languages = asStringArray(value.languages);
  const manifests = asStringArray(value.manifests);
  const frameworks = asStringArray(value.frameworks);
  const packageManager = asString(value.packageManager);
  if (!languages || !manifests || !frameworks || packageManager === null) {
    return "techStack must carry languages, manifests, frameworks and packageManager";
  }
  return { languages, manifests, frameworks, packageManager };
}

function parseArchitecture(value: unknown): WikiArchitecture | string {
  if (!isRecord(value)) return "architecture is not an object";
  const entryPoints = asStringArray(value.entryPoints);
  const externalDependencies = asStringArray(value.externalDependencies);
  const summary = asString(value.summary);
  if (!entryPoints || !externalDependencies || summary === null) {
    return "architecture must carry entryPoints, externalDependencies and summary";
  }
  if (!Array.isArray(value.dependencyEdges)) {
    return "architecture is missing dependencyEdges";
  }
  const dependencyEdges: WikiDependencyEdge[] = [];
  for (const edge of value.dependencyEdges) {
    const parsed = parseEdge(edge);
    if (typeof parsed === "string") return parsed;
    dependencyEdges.push(parsed);
  }
  return { entryPoints, externalDependencies, summary, dependencyEdges };
}

function parseFileHashes(value: unknown): Record<string, string> | string {
  if (!isRecord(value)) return "files is not an object";
  const result: Record<string, string> = {};
  for (const [path, hash] of Object.entries(value)) {
    const text = asString(hash);
    if (text === null) return `files has a non-string hash for ${path}`;
    result[path] = text;
  }
  return result;
}

/**
 * Validate the decoded artifact. This is intentionally strict: an unknown
 * schema version or a missing field fails closed instead of rendering a
 * half-understood wiki.
 */
export function parseWikiModel(raw: unknown): WikiModelParse {
  if (!isRecord(raw)) return { ok: false, reason: "the artifact is not an object" };
  if (raw.schemaVersion !== WIKI_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: `schema version ${String(raw.schemaVersion)} is not supported (expected ${WIKI_SCHEMA_VERSION})`,
    };
  }
  if (raw.generatedBy !== "dirgha-wiki") {
    return { ok: false, reason: "the artifact was not generated by dirgha-wiki" };
  }
  if (!isRecord(raw.repo) || !asString(raw.repo.name)) {
    return { ok: false, reason: "repo.name is missing" };
  }
  const techStack = parseTechStack(raw.techStack);
  if (typeof techStack === "string") return { ok: false, reason: techStack };
  const architecture = parseArchitecture(raw.architecture);
  if (typeof architecture === "string") return { ok: false, reason: architecture };
  if (!Array.isArray(raw.modules)) {
    return { ok: false, reason: "modules is not an array" };
  }
  const modules: WikiModule[] = [];
  for (const entry of raw.modules) {
    const parsed = parseModule(entry);
    if (typeof parsed === "string") return { ok: false, reason: parsed };
    modules.push(parsed);
  }
  const files = parseFileHashes(raw.files);
  if (typeof files === "string") return { ok: false, reason: files };
  return {
    ok: true,
    model: {
      schemaVersion: WIKI_SCHEMA_VERSION,
      generatedBy: "dirgha-wiki",
      repo: { name: asString(raw.repo.name) ?? "" },
      techStack,
      modules,
      architecture,
      files,
    },
  };
}

/** Build a client around an injected artifact source (a fake in tests). */
export function createWikiClient(
  source: WikiArtifactSource,
  id = "wiki-artifact",
): WikiClient {
  return {
    id,
    async load(): Promise<WikiLoadResult> {
      let outcome: WikiReadOutcome;
      try {
        outcome = await source.read(WIKI_JSON_PATH, WIKI_MAX_BYTES);
      } catch (error) {
        return {
          status: "offline",
          message: `The wiki could not be read: ${messageOf(error)}`,
          code: "WIKI_READ_FAILED",
          retryable: false,
        };
      }
      if (outcome.status === "missing") {
        return { status: "missing", message: MISSING_MESSAGE };
      }
      if (outcome.status === "error") {
        return {
          status: "offline",
          message: outcome.message,
          code: outcome.code,
          retryable: outcome.retryable,
        };
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(outcome.text);
      } catch {
        return {
          status: "offline",
          message:
            "The generated wiki is not valid JSON. Rebuild it with `dirgha wiki build`.",
          code: "WIKI_INVALID",
          retryable: false,
        };
      }
      const parsed = parseWikiModel(decoded);
      if (!parsed.ok) {
        return {
          status: "offline",
          message: `The generated wiki cannot be shown: ${parsed.reason}. Rebuild it with \`dirgha wiki build\`.`,
          code: "WIKI_UNSUPPORTED",
          retryable: false,
        };
      }
      const index = buildWikiIndex(parsed.model);
      return {
        status: "ready",
        model: parsed.model,
        pages: index.pages,
        groups: index.groups,
      };
    },
  };
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return "unknown error";
}

function codeOf(error: unknown): string | null {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return null;
}

/**
 * The shipped client: one `file/read` call for `.dirgha/wiki/wiki.json`
 * inside the active session's workspace. With no session there is no
 * workspace to read from, so the panel reports `offline` instead of guessing.
 */
export function createAppServerWikiClient(options: {
  runtime: Pick<ClientRuntime, "request">;
  threadId: string | null;
}): WikiClient {
  const { runtime, threadId } = options;
  if (!threadId) {
    return {
      id: "app-server",
      async load(): Promise<WikiLoadResult> {
        return {
          status: "offline",
          message:
            "Open a session in this project to read its generated wiki. The wiki is read through the active session's workspace.",
          code: "NO_SESSION",
          retryable: false,
        };
      },
    };
  }
  const source: WikiArtifactSource = {
    async read(path, maxBytes): Promise<WikiReadOutcome> {
      try {
        const result = await runtime.request("file/read", {
          threadId,
          path,
          maxBytes,
        });
        if (result.file.truncated) {
          return {
            status: "error",
            message: `The wiki is larger than the ${WIKI_MAX_BYTES} byte read limit, so it cannot be shown safely.`,
            code: "WIKI_TRUNCATED",
            retryable: false,
          };
        }
        return { status: "found", text: result.file.content };
      } catch (error) {
        const code = codeOf(error);
        if (code === "FILE_NOT_FOUND") return { status: "missing" };
        return {
          status: "error",
          message: `The app server could not read the wiki: ${messageOf(error)}`,
          code: code ?? "WIKI_READ_FAILED",
          retryable: true,
        };
      }
    },
  };
  return createWikiClient(source, "app-server");
}
