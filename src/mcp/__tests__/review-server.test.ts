/* Licensed under the Apache License, Version 2.0. */
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { serveReviewMcp } from "../review-server.js";
import { productionReviewMcpDeps, readReviewForgeJson, resolveReviewForgeRepository, validateRepositoryRepository } from "../../pr/review-mcp-transport.js";
import type { CommandRunner } from "../../git/runner.js";
import type { ReviewMcpDeps } from "../../review/mcp.js";

const gh = vi.fn<CommandRunner>();

async function withServer(deps: ReviewMcpDeps, run: (request: (method: string, params?: unknown) => Promise<any>) => Promise<void>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const handle = serveReviewMcp({ deps, input, output, version: "test" });
  let received = "";
  let nextId = 1;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  output.on("data", (chunk: Buffer) => {
    received += chunk.toString("utf8");
    let index: number;
    while ((index = received.indexOf("\n")) >= 0) {
      const envelope = JSON.parse(received.slice(0, index).trim());
      received = received.slice(index + 1);
      if (typeof envelope.id !== "number") continue;
      const pending = waiting.get(envelope.id);
      if (!pending) continue;
      waiting.delete(envelope.id);
      pending.resolve(envelope);
    }
  });
  const request = async (method: string, params?: unknown): Promise<any> => {
    const id = nextId++;
    const result = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`MCP test timed out: ${method}`)); }, 2_000);
      waiting.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n");
    return result;
  };
  try {
    const initialized = await request("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "reviewer-test", version: "1" },
    });
    expect(initialized.result.serverInfo).toEqual({ name: "dirgha-review-mcp", version: "test" });
    input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    await run(request);
  } finally {
    await handle.close();
    input.end();
    output.end();
  }
}

const deps: ReviewMcpDeps = {
  listReviews: async () => [{ id: "r1", kind: "review", body: "read only" }],
  getReview: async () => undefined,
};

describe("review-only MCP stdio server", () => {
  it("advertises exactly list/get/route and performs no mutation", async () => {
    await withServer(deps, async (request) => {
      const listed = await request("tools/list");
      expect(listed.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
        "pull_request_review.get", "pull_request_review.list", "pull_request_review.route",
      ]);
      const read = await request("tools/call", { name: "pull_request_review.list", arguments: { pr: 1 } });
      if (read.result.isError) throw new Error(read.result.content[0].text);
      const result = JSON.parse(read.result.content[0].text);
      expect(result.pr).toBe(1);
      expect(result.reviews).toEqual([{ id: "r1", kind: "review", body: "read only" }]);
      expect(await request("tools/call", { name: "pull_request_review.submit", arguments: {} })).toMatchObject({
        error: { code: -32602 },
      });
      expect(await request("tools/call", { name: "pull_request_review.list", arguments: { pr: "not a PR" } })).toMatchObject({
        result: { isError: true },
      });
      expect(await request("tools/call", { name: "pull_request_review.list", arguments: [] })).toMatchObject({
        result: { isError: true },
      });
      expect(await request("tools/call", { name: "pull_request_review.list", arguments: { pr: 1, extra: true } })).toMatchObject({
        result: { isError: true },
      });
      expect(await request("tools/call", {
        name: "pull_request_review.route", arguments: { pr: 1, files: [42, "src/allowed.ts"] },
      })).toMatchObject({ result: { isError: true } });
      expect(await request("tools/call", { name: "pull_request_review.get", arguments: { pr: 1, id: 42 } })).toMatchObject({
        result: { isError: true },
      });
    });
  });

  it("uses the real GET-only gh transport and refuses every exit other than zero", async () => {
    gh.mockReset();
    const deps = productionReviewMcpDeps("/work/repo", gh);
    gh.mockResolvedValueOnce({ exitCode: 0, stdout: JSON.stringify({ nameWithOwner: "owner/repo" }), stderr: "" });
    expect(await resolveReviewForgeRepository("/work/repo", undefined, gh)).toBe("owner/repo");
    expect(gh.mock.calls[0]).toMatchObject([
      "gh", ["repo", "view", "--json", "nameWithOwner"],
      { timeoutMs: 10_000, maxBuffer: 65_536 },
    ]);
    expect(gh.mock.calls.slice(1).length).toBe(0);
    gh.mockImplementation(async (_command, args) => ({
      exitCode: 0,
      stdout: args[0] === "repo" ? JSON.stringify({ nameWithOwner: "owner/repo" }) : args.at(-1)?.includes("/comments?") ? "[{\"id\":7,\"body\":\"read only\",\"pull_request_url\":\"https://api.github.com/repos/owner/repo/pulls/1\"}]" : "[]",
      stderr: "",
    }));
    expect(await deps.listReviews(1)).toEqual([{
      id: "review-comment:7", kind: "review-comment", pr: 1, record: { id: 7, body: "read only", pull_request_url: "https://api.github.com/repos/owner/repo/pulls/1" },
    }]);
    const reads = gh.mock.calls.slice(2).map((call) => call[1]).sort();
    expect(reads).toEqual([
      ["api", "--method", "GET", "/repos/owner/repo/pulls/1/comments?per_page=100&page=1"],
      ["api", "--method", "GET", "/repos/owner/repo/pulls/1/reviews?per_page=100&page=1"],
    ]);
    gh.mockResolvedValue({ exitCode: 22, stdout: "", stderr: "x".repeat(2_000) });
    await expect(readReviewForgeJson("/repos/owner/repo/pulls/1/comments", "/work/repo", 65_536, gh)).rejects.toThrow(/^Forge read failed \(exit 22\): x{512}$/);
    expect(validateRepositoryRepository("owner/repo")).toBe("owner/repo");
    expect(() => validateRepositoryRepository("owner/repo/../../secret")).toThrow("owner/repository");
  });

  it("integrates list/get/route while denying unknown tools before any forge access", async () => {
    gh.mockReset();
    gh.mockImplementation(async (_command, args) => {
      const endpoint = args.at(-1) ?? "";
      if (args[0] === "repo") return { exitCode: 0, stdout: JSON.stringify({ nameWithOwner: "owner/repo" }), stderr: "" };
      if (endpoint.endsWith("/reviews/999")) return { exitCode: 0, stdout: JSON.stringify({ id: 999, body: "older review" }), stderr: "" };
      if (endpoint.includes("/reviews?")) return { exitCode: 0, stdout: JSON.stringify([{ id: 999, body: "older review" }]), stderr: "" };
      if (endpoint.includes("/comments?")) return { exitCode: 0, stdout: "[]", stderr: "" };
      throw new Error(`Unexpected gh invocation: ${args.join(" ")}`);
    });
    await withServer(productionReviewMcpDeps("/work/repo", gh), async (request) => {
      const listed = await request("tools/call", { name: "pull_request_review.list", arguments: { pr: 42 } });
      expect(JSON.parse(listed.result.content[0].text).reviews[0].id).toBe("review:999");
      const selected = await request("tools/call", { name: "pull_request_review.get", arguments: { pr: 42, id: "review:999" } });
      expect(JSON.parse(selected.result.content[0].text).review.record.body).toBe("older review");
      expect(gh.mock.calls.some((call) => call[1].at(-1)?.endsWith("/pulls/42/reviews/999"))).toBe(true);
      const routed = await request("tools/call", {
        name: "pull_request_review.route", arguments: { pr: 42, files: ["src/safety/policy.ts"], author: "security-team" },
      });
      expect(JSON.parse(routed.result.content[0].text).routing).toMatchObject({
        reviewers: ["security-owner"], required: ["security-owner"], requiredHuman: true,
      });
      const reads = gh.mock.calls.length;
      for (const name of ["submit", "comment", "approve", "merge", "post", "update", "delete", "close", "push"]) {
        expect(await request("tools/call", { name: `pull_request_review.${name}`, arguments: {} })).toMatchObject({
          error: { code: -32602, message: expect.stringContaining("Unknown tool") },
        });
      }
      expect(gh.mock.calls).toHaveLength(reads);
    });
  });

  it("follows bounded pages and reads older IDs directly", async () => {
    gh.mockReset();
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }));
    gh.mockImplementation(async (_command, args) => {
      const endpoint = args.at(-1) ?? "";
      if (args[0] === "repo") return { exitCode: 0, stdout: JSON.stringify({ nameWithOwner: "owner/repo" }), stderr: "" };
      if (endpoint.endsWith("/comments?per_page=100&page=1")) return { exitCode: 0, stdout: "[]", stderr: "" };
      if (endpoint.endsWith("/reviews?per_page=100&page=1")) return { exitCode: 0, stdout: JSON.stringify(firstPage), stderr: "" };
      if (endpoint.endsWith("/reviews?per_page=100&page=2")) return { exitCode: 0, stdout: JSON.stringify([{ id: 5000 }]), stderr: "" };
      if (endpoint.endsWith("/reviews/5000")) return { exitCode: 0, stdout: JSON.stringify({ id: 5000, body: "last page" }), stderr: "" };
      throw new Error(`Unexpected forge endpoint: ${endpoint}`);
    });
    const adapter = productionReviewMcpDeps("/work/repo", gh);
    expect(await adapter.listReviews(1)).toHaveLength(101);
    expect(await adapter.getReview(1, "review:5000")).toMatchObject({ id: "review:5000", record: { body: "last page" } });
    expect(await adapter.getReview(1, "not-an-adapter-id")).toBeUndefined();
    expect(gh.mock.calls.some((call) => call[1].at(-1)?.endsWith("/reviews?per_page=100&page=2"))).toBe(true);
    expect(gh.mock.calls.some((call) => call[1].at(-1)?.endsWith("/reviews/5000"))).toBe(true);
  });

  it("refuses a truncated inventory rather than reporting it as complete", async () => {
    gh.mockReset();
    gh.mockImplementation(async (_command, args) => ({
      exitCode: 0,
      stdout: args[0] === "repo"
        ? JSON.stringify({ nameWithOwner: "owner/repo" })
        : args.at(-1)?.includes("/comments?") ? "[]" : JSON.stringify(Array.from({ length: 100 }, () => ({ id: 1 }))),
      stderr: "",
    }));
    await expect(productionReviewMcpDeps("/work/repo", gh).listReviews(1)).rejects.toThrow("truncation bound");
    expect(gh.mock.calls.filter((call) => call[1].at(-1)?.includes("/reviews?"))).toHaveLength(11);
  });
});
