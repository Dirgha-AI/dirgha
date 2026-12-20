/**
 * AV3: Avatar role-model overrides, writer routing in the HTTP executor, and
 * the per-step cost ledger API (reconciliation + unknown pricing honesty).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { api, startTestServer } from "./support.ts";
import { createWorkspace, registerUser } from "./auth-helpers.ts";
import { HttpExecutor } from "../src/runner/executors.ts";
import type { ExecutorInput } from "../src/runner/executors.ts";
import { resolveRoleModel, validateRoleModels } from "../src/avatars/role-models.ts";

interface AvatarDto {
  id: string;
  model: string;
  roleModels: Record<string, string>;
}

async function fixture(name = "AV3") {
  const server = await startTestServer();
  const owner = await registerUser(server, "av3-owner@example.com");
  const workspace = await createWorkspace(server, owner, name);
  return { server, owner, workspaceId: workspace.id };
}

function input(prompt: string, extra: Partial<ExecutorInput> = {}): ExecutorInput {
  return {
    run: { id: "arun_test" },
    automation: { id: "auto_test", name: "test", prompt },
    checkpoint: null,
    onCheckpoint: async () => {},
    ...extra,
  };
}

describe("AV3 role models", () => {
  it("resolves roles with fallback to the single Avatar model", () => {
    const roles = { planner: "p/m", writer: "w/m", reviewer: "r/m" };
    assert.deepEqual(resolveRoleModel(roles, "base/m", "writer"), {
      role: "writer",
      model: "w/m",
      source: "role",
    });
    assert.deepEqual(resolveRoleModel({}, "base/m", "reviewer"), {
      role: "reviewer",
      model: "base/m",
      source: "fallback",
    });
    assert.deepEqual(resolveRoleModel(undefined, "base/m", "planner"), {
      role: "planner",
      model: "base/m",
      source: "fallback",
    });
    assert.equal(validateRoleModels({ typo: "x/y" }).ok, false);
    assert.equal(validateRoleModels({ writer: " " }).ok, false);
  });

  it("creates, patches and validates Avatar roleModels over HTTP", async () => {
    const fx = await fixture();
    try {
      const base = `/api/v1/workspaces/${fx.workspaceId}/avatars`;
      const created = await api<{ avatar: AvatarDto }>(fx.server.baseUrl, "POST", base, {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: {
          name: "Role Pair",
          role: "engineer",
          instructions: "Write and review carefully.",
          model: "base/model",
          roleModels: { writer: "writer/model", reviewer: "reviewer/model" },
        },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.deepEqual(created.body.avatar.roleModels, {
        writer: "writer/model",
        reviewer: "reviewer/model",
      });

      const invalid = await api(fx.server.baseUrl, "POST", base, {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: {
          name: "Bad Roles",
          role: "engineer",
          instructions: "x",
          model: "base/model",
          roleModels: { writer: "" },
        },
      });
      assert.equal(invalid.status, 400);

      const unknownRole = await api(fx.server.baseUrl, "POST", base, {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: {
          name: "Bad Role Key",
          role: "engineer",
          instructions: "x",
          model: "base/model",
          roleModels: { review: "r/m" },
        },
      });
      assert.equal(unknownRole.status, 400);

      const patched = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "PATCH",
        `${base}/${created.body.avatar.id}`,
        {
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
          body: { roleModels: { planner: "planner/model" } },
        },
      );
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      assert.deepEqual(patched.body.avatar.roleModels, { planner: "planner/model" });
      assert.equal(patched.body.avatar.model, "base/model");
    } finally {
      await fx.server.close();
    }
  });

  it("HttpExecutor routes the writer role and parses usage honestly (unknown pricing)", async () => {
    const seenModels: string[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
      seenModels.push(body.model);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "ok" } }],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 30,
            prompt_tokens_details: { cached_tokens: 20 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const executor = new HttpExecutor({
      baseUrl: "https://router.example/v1",
      model: "fallback/model",
      provider: "test-provider",
      fetchImpl,
    });

    const withRole = await executor.execute(
      input("hello", {
        avatar: {
          id: "avt_1",
          name: "Ada",
          role: "engineer",
          instructions: "be brief",
          model: "avatar/model",
          roleModels: { writer: "writer/model", reviewer: "reviewer/model" },
          status: "idle",
        },
      }),
    );
    assert.equal(withRole.status, "succeeded");
    assert.equal(seenModels.at(-1), "writer/model");
    assert.deepEqual(withRole.usage, {
      model: "writer/model",
      provider: "test-provider",
      role: "writer",
      inputTokens: 120,
      outputTokens: 30,
      cachedTokens: 20,
      costUsd: null,
      pricing: "unknown",
    });

    const relayResult = await executor.execute(
      input("hello", {
        avatar: {
          id: "avt_1",
          name: "Ada",
          role: "engineer",
          instructions: "be brief",
          model: "avatar/model",
          roleModels: { writer: "relay-writer/model" },
          status: "idle",
        },
        relay: {
          runId: "arun_1",
          relayId: "rly_1",
          legId: "leg_1",
          legNumber: 1,
          slotIndex: 0,
          goalPrompt: "improve",
          direction: "minimize",
          targetScore: null,
          baseScore: null,
          baseArtifact: null,
          avatarId: "avt_1",
          artifactPath: "artifact.txt",
          model: "avatar/model",
          roleModels: { writer: "relay-writer/model" },
        },
      }),
    );
    assert.equal(relayResult.status, "succeeded");
    assert.equal(seenModels.at(-1), "relay-writer/model");

    // No role override → falls back to the Avatar's single model.
    const fallback = await executor.execute(
      input("hello", {
        avatar: {
          id: "avt_2",
          name: "Bo",
          role: "engineer",
          instructions: "be brief",
          model: "avatar-two/model",
          roleModels: {},
          status: "idle",
        },
      }),
    );
    assert.equal(fallback.status, "succeeded");
    assert.equal(seenModels.at(-1), "avatar-two/model");
  });

  it("records per-step ledger rows and reconciles the summary API", async () => {
    const fx = await fixture();
    try {
      const wid = fx.workspaceId;
      const avatar = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${wid}/avatars`,
        {
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
          body: {
            name: "Ledger Avatar",
            role: "engineer",
            instructions: "x",
            model: "base/model",
          },
        },
      );
      assert.equal(avatar.status, 201, JSON.stringify(avatar.body));
      const avatarId = avatar.body.avatar.id;
      assert.deepEqual(avatar.body.avatar.roleModels, {});

      const automation = await api<{ automation: { id: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${wid}/automations`,
        {
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
          body: { name: "Ledger run", prompt: "do work", triggerType: "webhook" },
        },
      );
      assert.equal(automation.status, 201, JSON.stringify(automation.body));
      const queued = await api<{ run: { id: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${wid}/automations/${automation.body.automation.id}/run`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(queued.status, 202, JSON.stringify(queued.body));
      const runId = queued.body.run.id;

      const postStep = (usage: Record<string, unknown>) =>
        api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${wid}/automation-runs/${runId}/step-cost`, {
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
          body: { leaseToken: "lease-token", avatarId, usage },
        });

      const known = await postStep({
        role: "writer",
        model: "known/model",
        provider: "prov",
        inputTokens: 1000,
        outputTokens: 500,
        cachedTokens: 100,
        costUsd: 0.25,
        pricing: "known",
      });
      assert.equal(known.status, 201, JSON.stringify(known.body));
      const free = await postStep({
        role: "planner",
        model: "free/model",
        provider: "prov",
        inputTokens: 400,
        outputTokens: 100,
        cachedTokens: 0,
        costUsd: 0,
        pricing: "free",
      });
      assert.equal(free.status, 201, JSON.stringify(free.body));
      const unknown = await postStep({
        role: "reviewer",
        model: "mystery/model",
        provider: "prov",
        inputTokens: 300,
        outputTokens: 200,
        cachedTokens: 0,
        costUsd: null,
        pricing: "unknown",
      });
      assert.equal(unknown.status, 201, JSON.stringify(unknown.body));
      assert.equal((unknown.body as { step: { costUsd: number | null } }).step.costUsd, null);

      const bad = await postStep({
        role: "writer",
        model: "x",
        provider: "p",
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 1,
        pricing: "made-up",
      });
      assert.equal(bad.status, 400);

      const ledger = await api<{
        summary: {
          steps: number;
          inputTokens: number;
          outputTokens: number;
          cachedTokens: number;
          costUsd: number;
          pricedSteps: number;
          unknownCostSteps: number;
          byRole: Record<string, { costUsd: number; unknownCostSteps: number }>;
        };
        steps: Array<{ model: string; costUsd: number | null; pricing: string }>;
      }>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${wid}/cost-ledger?runId=${runId}`, {
        cookie: fx.owner.cookie,
      });
      assert.equal(ledger.status, 200, JSON.stringify(ledger.body));
      assert.equal(ledger.body.summary.steps, 3);
      assert.equal(ledger.body.summary.inputTokens, 1700);
      assert.equal(ledger.body.summary.outputTokens, 800);
      assert.equal(ledger.body.summary.cachedTokens, 100);
      assert.equal(ledger.body.summary.costUsd, 0.25);
      assert.equal(ledger.body.summary.pricedSteps, 2);
      assert.equal(ledger.body.summary.unknownCostSteps, 1);
      assert.equal(ledger.body.summary.byRole.reviewer?.unknownCostSteps, 1);
      assert.equal(ledger.body.summary.byRole.reviewer?.costUsd, 0);
      assert.equal(ledger.body.steps.length, 3);

      const byAvatar = await api<{ summary: { steps: number } }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${wid}/cost-ledger?avatarId=${avatarId}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(byAvatar.status, 200);
      assert.equal(byAvatar.body.summary.steps, 3);
    } finally {
      await fx.server.close();
    }
  });
});
