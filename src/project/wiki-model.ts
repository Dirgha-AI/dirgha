/**
 * Data model for the generated Repo Wiki (`.dirgha/wiki/`). Kept in its
 * own module so the renderer and builder share types without a runtime
 * import cycle.
 */

import type { SourceLanguage } from "./wiki-parse.js";
import type { TechStack } from "./wiki-stack.js";

export const WIKI_SCHEMA_VERSION = 1 as const;
export const WIKI_DIR = ".dirgha/wiki";
export const WIKI_JSON_PATH = `${WIKI_DIR}/wiki.json`;
export const WIKI_MARKDOWN_PATH = `${WIKI_DIR}/index.md`;

export interface WikiFileEntry {
  path: string;
  hash: string;
  language: SourceLanguage;
  exports: string[];
  imports: string[];
}

export interface WikiModule {
  directory: string;
  files: WikiFileEntry[];
}

export interface WikiDependencyEdge {
  from: string;
  to: string;
  specifier: string;
  kind: "local" | "external" | "unresolved";
}

export interface WikiArchitecture {
  entryPoints: string[];
  dependencyEdges: WikiDependencyEdge[];
  externalDependencies: string[];
  summary: string;
}

export interface WikiModel {
  schemaVersion: typeof WIKI_SCHEMA_VERSION;
  generatedBy: "dirgha-wiki";
  repo: { name: string };
  techStack: TechStack;
  modules: WikiModule[];
  architecture: WikiArchitecture;
  /** path -> content hash, used by incremental rebuilds. */
  files: Record<string, string>;
}

export interface WikiBuildStats {
  total: number;
  parsed: number;
  reused: number;
  removed: number;
  changedPaths: string[];
  previousIndex: "used" | "missing" | "corrupt";
}

export interface WikiBuildResult {
  model: WikiModel;
  stats: WikiBuildStats;
  indexMarkdown: string;
  written: { json: string; markdown: string };
}
