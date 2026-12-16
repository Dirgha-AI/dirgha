/**
 * GitHub issues listing: pure mapping/filtering plus route registration.
 *
 * The HTTP behaviour (token resolution, disconnected shape, GitHub error
 * translation) is covered by the shared helpers in routes.ts and exercised
 * end-to-end by github.test.ts for repos/import/pr; this file pins the part
 * that is new here — how a GitHub issue payload becomes an issue summary,
 * and that pull requests never leak into the issues list.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Router } from "../src/http/router.ts";
import type { AppContext } from "../src/http/context.ts";
import {
  isPullRequestIssue,
  mapGitHubIssue,
  registerGithubRoutes,
} from "../src/github/routes.ts";

describe("mapGitHubIssue", () => {
  it("maps a full GitHub issue payload", () => {
    const summary = mapGitHubIssue({
      number: 42,
      title: "Crash on startup",
      state: "open",
      html_url: "https://github.com/octo/repo/issues/42",
      user: { login: "octocat" },
      created_at: "2026-12-01T10:00:00Z",
      updated_at: "2026-12-02T11:00:00Z",
      labels: [{ name: "bug" }, { name: "p1" }],
    });
    assert.deepEqual(summary, {
      number: 42,
      title: "Crash on startup",
      state: "open",
      htmlUrl: "https://github.com/octo/repo/issues/42",
      author: "octocat",
      createdAt: "2026-12-01T10:00:00Z",
      updatedAt: "2026-12-02T11:00:00Z",
      labels: ["bug", "p1"],
    });
  });

  it("accepts string labels and drops empty ones", () => {
    const summary = mapGitHubIssue({
      number: 7,
      title: "Triage me",
      labels: ["docs", "", { name: "" }, { noName: true }],
    });
    assert.deepEqual(summary.labels, ["docs"]);
    assert.equal(summary.state, "open", "missing state defaults to open");
  });

  it("nulls author and dates when absent", () => {
    const summary = mapGitHubIssue({ number: 3, title: "Ghost" });
    assert.equal(summary.author, null);
    assert.equal(summary.createdAt, null);
    assert.equal(summary.updatedAt, null);
    assert.equal(summary.htmlUrl, "");
  });

  it("tolerates non-object payloads", () => {
    const summary = mapGitHubIssue(null);
    assert.equal(summary.number, 0);
    assert.equal(summary.title, "");
    assert.deepEqual(summary.labels, []);
  });
});

describe("isPullRequestIssue", () => {
  it("detects the pull_request marker GitHub adds to PRs in the issues feed", () => {
    assert.equal(isPullRequestIssue({ number: 1, pull_request: { url: "x" } }), true);
    assert.equal(isPullRequestIssue({ number: 2 }), false);
    assert.equal(isPullRequestIssue(null), false);
    assert.equal(isPullRequestIssue("nope"), false);
  });
});

describe("route registration", () => {
  it("registers GET /api/v1/github/issues", () => {
    const router = new Router();
    const ctx = { config: {}, repo: {} } as unknown as AppContext;
    registerGithubRoutes(router, ctx);
    assert.ok(
      router
        .list()
        .some((route) => route.method === "GET" && route.pattern === "/api/v1/github/issues"),
      "the issues route must be registered alongside repos/import/pr",
    );
  });
});
