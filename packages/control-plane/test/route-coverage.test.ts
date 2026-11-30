/**
 * Every route the app registers must be mentioned by some test.
 *
 * The list is read from the live router — `registerRoutes` is called for real
 * and the patterns come back from `router.list()` — so a route added tomorrow
 * fails this test the day it is added, with no manifest to update and no way to
 * forget. That is the guard the `deleteThread` bug needed: four thread routes
 * shipped with no test at all, and nothing noticed.
 *
 * "Mentioned" is deliberately shallow: the pattern, with its parameters
 * widened to one path segment, has to appear somewhere in another test file.
 * It proves a route is exercised, not that it is exercised well — a test that
 * asserts nothing is still a hole this cannot see.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { Repository } from "../src/db/repository.ts";
import { EventBus } from "../src/events/bus.ts";
import { Router } from "../src/http/router.ts";
import { registerRoutes } from "../src/routes.ts";

const TEST_DIR = import.meta.dirname;
const THIS_FILE = basename(import.meta.filename);

/** The real route table, built the way the server builds it. */
function registeredRoutes(): Array<{ method: string; pattern: string }> {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-routes-"));
  const config: AppConfig = { ...loadConfig({} as NodeJS.ProcessEnv), dbPath: join(dir, "routes.sqlite") };
  const repo = new Repository(config.dbPath);
  const router = new Router();
  try {
    registerRoutes(router, { config, repo, events: new EventBus(), router, now: () => new Date() });
    return router.list().map((route) => ({ method: route.method, pattern: route.pattern }));
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A path parameter is one segment, however the test spelled it: `${fx.workspaceId}` */
function patternToRegExp(pattern: string): RegExp {
  const body = pattern
    .split("/")
    .map((segment) => {
      if (segment.startsWith(":") || segment.includes("${")) return "[^/\\s\"'`]+";
      return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  // The match must end at a segment boundary, so a longer path does not count
  // as covering its prefix.
  return new RegExp(`${body}(?=[?\\s"'\`]|,|$)`, "m");
}

interface TestFileSource {
  name: string;
  lines: string[];
  codeText: string;
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

function loadTestFiles(): TestFileSource[] {
  return readdirSync(TEST_DIR)
    .filter((name) => name.endsWith(".test.ts") && name !== THIS_FILE)
    .map((name) => {
      const lines = readFileSync(join(TEST_DIR, name), "utf8").split(/\r?\n/);
      const codeText = lines.filter((line) => !isCommentLine(line)).join("\n");
      return { name, lines, codeText };
    });
}

function isRouteCovered(route: { method: string; pattern: string }, files: TestFileSource[]): boolean {
  const matcher = patternToRegExp(route.pattern);
  for (const file of files) {
    for (let idx = 0; idx < file.lines.length; idx += 1) {
      const line = file.lines[idx] as string;
      if (isCommentLine(line) || !matcher.test(line)) continue;
      // Path helpers / URL constants (e.g. `return \`/api/...\``) declare a
      // pattern without an HTTP verb on that line; accept when that method is called in the file.
      const isUrlHelperLine = /^\s*(?:return\s+|(?:const|let)\s+\w+\s*=\s*)[`'"]/.test(line);
      if (isUrlHelperLine) {
        if (new RegExp(`["']${route.method}["']`).test(file.codeText)) return true;
        if (route.method === "GET" && /\b(?:fetch|navigate)\s*\(/.test(file.codeText)) return true;
        continue;
      }
      const window = file.lines
        .slice(Math.max(0, idx - 5), Math.min(file.lines.length, idx + 6))
        .filter((candidate) => !isCommentLine(candidate))
        .join("\n");
      const methodsInWindow = [...window.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]);
      if (methodsInWindow.includes(route.method)) return true;
      if (
        methodsInWindow.length === 0 &&
        route.method === "GET" &&
        /\b(?:fetch|navigate)\s*\(/.test(window)
      ) {
        return true;
      }
    }
  }
  return false;
}

describe("route coverage", () => {
  const routes = registeredRoutes();
  const files = loadTestFiles();
  const corpus = files.map((file) => file.codeText).join("\n");

  it("registers a plausible route table", () => {
    assert.ok(routes.length > 50, `expected the real table, saw ${routes.length} routes`);
    assert.ok(routes.some((route) => route.pattern === "/api/v1/auth/providers"));
  });

  it("finds a mention for a known route, so the matcher itself is not vacuous", () => {
    const probe = patternToRegExp("/api/v1/workspaces/:wid/threads");
    assert.match(corpus, probe, "the matcher must find a route the tests clearly do call");
    const absent = patternToRegExp("/api/v1/definitely-not-a-route");
    assert.doesNotMatch(corpus, absent);
  });

  it("mentions every registered method and route in non-comment test code", () => {
    const uncovered = routes.filter((route) => !isRouteCovered(route, files));
    const listing = uncovered.map((route) => `  ${route.method} ${route.pattern}`).join("\n");
    assert.deepEqual(
      uncovered,
      [],
      `these routes are registered but no test calls them with a matching HTTP method:\n${listing}\n` +
        "Add an HTTP test for each, over a booted app with a real session.",
    );
  });
});
