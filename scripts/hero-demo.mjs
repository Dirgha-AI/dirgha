#!/usr/bin/env node
/**
 * UN10 hero wedge demo — governed AI teammates in ten minutes.
 *
 * Runs end-to-end from a fresh temporary HOME and a fresh temporary git repo,
 * fully offline, with a deterministic scripted provider (no API keys):
 *
 *   1. `dirgha demo` offline proof (real pinned gate, receipt, offline verify, tamper)
 *   2. `dirgha init` in a fresh git repo (DIRGHA.md project context)
 *   3. Avatar team from engineering templates (control-plane store, temp SQLite)
 *   4. Scripted agent task: write + shell, policy gate + approval bus, audit log
 *   5. Real diff and verification command (`node --test`)
 *   6. Canonical decision receipts + evidence bundle, verified offline
 *   7. Avatar usage/budget state (real cap enforcement, over-budget rejected)
 *   8. Pass/fail checklist; non-zero exit on any failure
 *
 * Honest scope: the provider is scripted (not a live model), the approval is
 * auto-granted by a harness subscriber (not a human at a prompt), the shell
 * command runs with the default sandbox policy (off), and the evidence key is
 * ephemeral for this run. See docs/DEMO-GOVERNED-TEAMMATES.md.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const LOADER_PATH = join(HERE, "hero-demo-loader.mjs");
const REGISTER_PATH = join(HERE, "hero-demo-register.mjs");
const DEMO_SCHEMA = "dirgha.hero-demo/v1";

// Register the source TypeScript loader before any dynamic imports below.
register(pathToFileURL(LOADER_PATH).href, import.meta.url);

const HELP = `Usage: node scripts/hero-demo.mjs [options]

Runs the UN10 governed-teammates hero path from a fresh temporary HOME and
temporary git repository, fully offline with a deterministic scripted provider.

Options:
  --json        Machine-readable result on stdout
  --keep        Keep the temporary HOME/project/artifacts directory
  --out <dir>   Write the demo workspace under <dir> instead of a fresh temp dir
  -h, --help    Show this help

Exit codes: 0 every step passed, 1 a step failed, 2 usage error.
`;

function parseArgs(argv) {
  const options = { json: false, keep: false, out: undefined, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--keep") options.keep = true;
    else if (arg === "--out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--out needs a directory" };
      options.out = value;
      i += 1;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) return { error: "--out needs a directory" };
      options.out = value;
    } else return { error: `unknown option: ${arg}` };
  }
  return { options };
}

const FIXED_SLUG = `export function slugify(text) {
  return String(text)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
`;

const BUGGY_SLUG = `export function slugify(text) {
  return String(text).toLowerCase();
}
`;

const SLUG_TEST = `import test from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slug.mjs";

test("slugify turns spaces into single hyphens", () => {
  assert.equal(slugify("Hello World"), "hello-world");
  assert.equal(slugify("  Dirgha   AI  "), "dirgha-ai");
});
`;

function runChild(command, args, opts = {}) {
  const env = {
    ...process.env,
    HOME: opts.home,
    USERPROFILE: opts.home,
    NO_COLOR: "1",
    DIRGHA_NO_UPDATE_CHECK: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Dirgha Hero Demo",
    GIT_AUTHOR_EMAIL: "hero-demo@example.invalid",
    GIT_COMMITTER_NAME: "Dirgha Hero Demo",
    GIT_COMMITTER_EMAIL: "hero-demo@example.invalid",
  };
  // Do not let an outer `node --test` runner change the behaviour of the
  // child `node --test` verification command.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const res = spawnSync(command, args, {
    cwd: opts.cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  return res;
}

function runGit(args, ctx) {
  const res = runChild("git", args, { cwd: ctx.project, home: ctx.home });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function runSourceCli(args, ctx) {
  return runChild(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--import",
      pathToFileURL(REGISTER_PATH).href,
      join(REPO_ROOT, "src", "cli", "main.ts"),
      ...args,
    ],
    { cwd: ctx.project, home: ctx.home },
  );
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function short(text, length = 12) {
  return typeof text === "string" ? text.slice(0, length) : "";
}

// Node's default test reporter prefixes summary lines with "#" on some versions
// and with the info glyph on others; read the counts either way.
function testCounts(text) {
  const read = (name) => {
    const match = new RegExp(`^(?:#|ℹ)\\s*${name}\\s+(\\d+)\\s*$`, "m").exec(text);
    return match ? Number(match[1]) : undefined;
  };
  return { tests: read("tests"), pass: read("pass"), fail: read("fail") };
}

export async function runHeroDemo(options = {}) {
  const started = Date.now();
  const baseDir = options.outDir
    ? resolve(options.outDir)
    : mkdtempSync(join(tmpdir(), "dirgha-hero-demo-"));
  mkdirSync(baseDir, { recursive: true });
  const home = join(baseDir, "home");
  const project = join(baseDir, "project");
  const demoOut = join(baseDir, "demo-proof");
  const evidenceOut = join(baseDir, "evidence");
  for (const dir of [home, project, demoOut, evidenceOut]) mkdirSync(dir, { recursive: true });

  // Hermetic HOME for every module and child process in this run.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.NO_COLOR = "1";
  process.env.DIRGHA_NO_UPDATE_CHECK = "1";

  const ctx = { baseDir, home, project, demoOut, evidenceOut };
  const steps = [];
  const result = {
    schema: DEMO_SCHEMA,
    status: "FAIL",
    steps,
    evidence: {},
    workDir: options.keep ? baseDir : undefined,
  };

  let failed = false;
  const record = (step) => {
    steps.push(step);
    options.onStep?.(step);
  };
  const runStep = async (id, title, fn, opts = {}) => {
    if (opts.requires !== undefined) {
      const dependency = steps.find((step) => step.id === opts.requires);
      if (dependency && !dependency.ok) {
        record({
          id,
          title,
          ok: false,
          detail: `skipped: required step "${opts.requires}" failed`,
        });
        return;
      }
    }
    try {
      const outcome = await fn();
      const ok = outcome?.ok !== false;
      record({
        id,
        title,
        ok,
        detail: outcome?.detail ?? "",
        ...(outcome?.data !== undefined ? { data: outcome.data } : {}),
      });
      if (!ok) failed = true;
    } catch (error) {
      failed = true;
      record({
        id,
        title,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };

  try {
    // ---------------------------------------------------------------------
    // Step 1 — offline `dirgha demo` proof
    // ---------------------------------------------------------------------
    await runStep("offline-demo", "Offline `dirgha demo` proof", async () => {
      const res = runChild(
        process.execPath,
        [join(REPO_ROOT, "bin", "dirgha.mjs"), "demo", "--json", `--out=${demoOut}`],
        { cwd: project, home },
      );
      const payload = parseJson(res.stdout);
      if (res.status !== 0 || !payload) {
        throw new Error(`dirgha demo exited ${res.status}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
      }
      const ok =
        payload.status === "PASS" &&
        payload.verification?.valid === true &&
        payload.verification?.pinnedKeyValid === true &&
        payload.tamper?.edited?.valid === false &&
        payload.tamper?.rehashed?.valid === false;
      result.evidence.offlineDemo = {
        status: payload.status,
        checks: `${payload.checks.filter((c) => c.ok).length}/${payload.checks.length}`,
        receiptDigest: payload.receipt?.digest,
        verificationValid: payload.verification?.valid,
        tamperRefused: payload.tamper?.edited?.valid === false && payload.tamper?.rehashed?.valid === false,
      };
      return {
        ok,
        detail: `status=${payload.status} checks=${payload.checks.filter((c) => c.ok).length}/${payload.checks.length} receipt=${short(payload.receipt?.digest)} tamper-refused=yes`,
      };
    });

    // ---------------------------------------------------------------------
    // Step 2 — fresh temp git repo + `dirgha init`
    // ---------------------------------------------------------------------
    await runStep("init-project", "Init/open fresh temp git project", async () => {
      mkdirSync(join(project, "src"), { recursive: true });
      mkdirSync(join(project, "test"), { recursive: true });
      writeFileSync(join(project, "src", "slug.mjs"), BUGGY_SLUG, "utf8");
      writeFileSync(join(project, "test", "slug.test.mjs"), SLUG_TEST, "utf8");
      writeFileSync(join(project, "package.json"), `${JSON.stringify({ name: "hero-demo-project", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`, "utf8");
      runGit(["init", "-q", "-b", "main"], ctx);
      runGit(["add", "."], ctx);
      runGit(["commit", "-q", "-m", "chore: initial fixture with failing slug test"], ctx);

      const initRes = runSourceCli(["init"], ctx);
      const dirghaMd = join(project, "DIRGHA.md");
      if (initRes.status !== 0 || !existsSync(dirghaMd)) {
        throw new Error(`dirgha init failed (${initRes.status}): ${(initRes.stderr || initRes.stdout).trim().slice(0, 300)}`);
      }
      const primer = readFileSync(dirghaMd, "utf8");
      runGit(["add", "DIRGHA.md"], ctx);
      runGit(["commit", "-q", "-m", "chore: add DIRGHA.md via dirgha init"], ctx);
      const log = runGit(["log", "--oneline"], ctx).trim().split("\n");
      return {
        ok: primer.includes("# DIRGHA.md") && log.length >= 2,
        detail: `git repo ready (${log.length} commits), DIRGHA.md ${Buffer.byteLength(primer)} bytes, working tree clean`,
        data: { commits: log.length, primerBytes: Buffer.byteLength(primer) },
      };
    });

    // ---------------------------------------------------------------------
    // Step 3 — Avatar team from engineering templates
    // ---------------------------------------------------------------------
    let cp = null;
    await runStep("avatar-team", "Create Avatar team from engineering templates", async () => {
      const [{ Repository }, templates, store, teamStore] = await Promise.all([
        import("../packages/control-plane/src/db/repository.ts"),
        import("../packages/control-plane/src/avatars/templates.ts"),
        import("../packages/control-plane/src/avatars/store.ts"),
        import("../packages/control-plane/src/avatars/team-store.ts"),
      ]);
      const dbPath = join(home, ".dirgha", "hero-demo.sqlite");
      const repo = new Repository(dbPath);
      const nowIso = new Date().toISOString();
      const workspaceId = "ws_hero_demo";
      const userId = "usr_hero_demo";
      repo.createUser({
        id: userId,
        email: "hero-demo@example.invalid",
        name: "Hero Demo Operator",
        passwordHash: "demo-only-not-a-password-hash",
        createdAt: nowIso,
      });
      repo.createWorkspace({
        id: workspaceId,
        name: "Hero Demo Workspace",
        slug: "hero-demo",
        createdBy: userId,
        createdAt: nowIso,
      });

      const templateIds = ["code-review-lead", "ci-triage-engineer", "release-captain"];
      const missing = templateIds.filter((id) => !templates.getAvatarTemplate(id));
      if (missing.length > 0) {
        throw new Error(`missing Avatar templates: ${missing.join(", ")}`);
      }
      const budgetCents = 500;
      const avatars = [];
      for (const templateId of templateIds) {
        const built = templates.buildAvatarFromTemplate(templateId, {
          model: "scripted/offline-model",
          budgetCents,
        });
        if (!built.ok) throw new Error(`template ${templateId}: ${built.errors.join("; ")}`);
        const row = store.createAvatar(repo, {
          id: `avt_hero_${templateId.replace(/-/g, "_")}`,
          workspaceId,
          ...built.avatar,
          status: "idle",
          spentCents: 0,
          createdBy: userId,
          createdAt: nowIso,
        });
        avatars.push(row);
      }

      const team = teamStore.createTeam(repo, {
        id: "team_hero_release",
        workspaceId,
        name: "Release Response Team",
        description: "Code review, CI triage and release gate for the hero demo",
        leadAvatarId: avatars[0].id,
        createdBy: userId,
        nowIso,
      });
      for (let i = 0; i < avatars.length; i += 1) {
        teamStore.upsertTeamMember(repo.db, {
          workspaceId,
          teamId: team.id,
          avatarId: avatars[i].id,
          memberRole: i === 0 ? "captain" : "specialist",
          nowIso,
        });
      }
      const members = teamStore.listTeamMembers(repo.db, workspaceId, team.id);
      cp = { repo, store, teamStore, workspaceId, userId, team, avatars, members, budgetCents };
      result.evidence.team = {
        name: team.name,
        memberCount: members.length,
        templates: avatars.map((a) => a.templateId),
        members: members.map((m) => ({
          name: m.avatar.name,
          role: m.avatar.role,
          memberRole: m.memberRole,
          templateId: avatars.find((a) => a.id === m.avatarId)?.templateId ?? null,
        })),
      };
      const ok =
        members.length === 3 &&
        templateIds.every((id) => avatars.some((a) => a.templateId === id)) &&
        members[0].memberRole === "captain";
      return {
        ok,
        detail: `team "${team.name}" with ${members.length} members: ${members.map((m) => `${m.avatar.name} (${m.memberRole})`).join(", ")}`,
      };
    }, { requires: "init-project" });

    // ---------------------------------------------------------------------
    // Step 4 — scripted task with policy gate + approval + audit
    // ---------------------------------------------------------------------
    let task = null;
    await runStep("governed-task", "Scripted task: policy gate, approval, audit entry", async () => {
      const [
        { runAgentLoop },
        { createEventStream },
        { createRuntimePermissionEngine, extractToolIntent },
        { PROFILE_PRESETS },
        { builtInTools, createToolExecutor, createToolRegistry },
        { createApprovalBus },
        { MockProvider },
        { appendAuditStrict },
      ] = await Promise.all([
        import("../src/kernel/agent-loop.ts"),
        import("../src/kernel/event-stream.ts"),
        import("../src/safety/lokahi-runtime.ts"),
        import("../src/safety/modules-config.ts"),
        import("../src/tools/index.ts"),
        import("../src/safety/approval-bus.ts"),
        import("../src/__tests__/fixtures/mock-provider.ts"),
        import("../src/audit/writer.ts"),
      ]);

      // Same runtime permission engine the interactive CLI uses, with the
      // default developer profile (Lokahi off): writes and shell require
      // approval. Step 1 separately exercises the Lokahi WASM gate.
      const runtimePolicy = createRuntimePermissionEngine({
        cwd: project,
        modules: PROFILE_PRESETS.developer,
      });
      const policyDecisions = [];
      const loggingPolicy = {
        checkCall(call) {
          const decision = runtimePolicy.checkCall(call);
          policyDecisions.push({ req: extractToolIntent(call, project).check, call, decision });
          return decision;
        },
        check(req) {
          const decision = runtimePolicy.check(req);
          policyDecisions.push({ req, decision });
          return decision;
        },
      };
      const approvalRequests = [];
      const approvalBus = createApprovalBus({ requestTimeoutMs: 5000 });
      approvalBus.setRequiresApprovalPredicate((tool) => tool === "fs_write" || tool === "shell");
      const sessionId = randomUUID();
      approvalBus.subscribe(async (req) => {
        approvalRequests.push({ ...req, decision: "approve_once" });
        await appendAuditStrict({
          kind: "approval",
          actor: "harness:auto-approve-once",
          summary: `approved ${req.tool} once (${req.id})`,
          tool: req.tool,
          requestId: req.id,
          decision: "approve_once",
          sessionId,
        });
        return "approve_once";
      });

      const registry = createToolRegistry(builtInTools);
      const executor = createToolExecutor({
        registry,
        cwd: project,
        sessionId,
        permission: loggingPolicy,
      });
      const events = createEventStream();
      const emitted = [];
      events.subscribe((ev) => emitted.push(ev));
      const provider = new MockProvider([
        {
          type: "tool_use",
          name: "fs_write",
          input: { path: "src/slug.mjs", content: FIXED_SLUG },
        },
        { type: "tool_use", name: "shell", input: { command: "node --test" } },
        { type: "text", content: "Updated src/slug.mjs and verified with node --test." },
      ]);

      const sanitized = registry.sanitize({ descriptionLimit: 200 });
      const agentResult = await runAgentLoop({
        sessionId,
        model: "mock-model",
        messages: [
          {
            role: "user",
            content: "Fix slugify in src/slug.mjs and verify the test suite passes.",
          },
        ],
        tools: sanitized.definitions,
        maxTurns: 8,
        provider,
        toolExecutor: executor,
        approvalBus,
        autoApprove: false,
        events,
      });

      for (const { req, decision } of policyDecisions) {
        await appendAuditStrict({
          kind: "policy_decision",
          actor: "src/safety/policy.ts",
          summary: `${req.tool} ${req.action}: allowed=${decision.allowed} requiresApproval=${decision.requiresApproval} (${decision.reason})`,
          tool: req.tool,
          action: req.action,
          target: req.target,
          allowed: decision.allowed,
          requiresApproval: decision.requiresApproval,
          reason: decision.reason,
          sessionId,
        });
      }
      const toolEnds = emitted.filter((ev) => ev.type === "tool_exec_end");
      for (const ev of toolEnds) {
        await appendAuditStrict({
          kind: "tool",
          actor: sessionId,
          summary: `${ev.id} ${ev.isError ? "error" : "done"} ${ev.durationMs}ms`,
          toolId: ev.id,
          isError: ev.isError,
          durationMs: ev.durationMs,
          sessionId,
        });
      }

      const auditPath = join(home, ".dirgha", "audit", "events.jsonl");
      const auditText = readFileSync(auditPath, "utf8");
      const auditEntries = auditText
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const approvalEntries = auditEntries.filter((e) => e.kind === "approval");
      const policyEntries = auditEntries.filter((e) => e.kind === "policy_decision");
      const toolEntries = auditEntries.filter((e) => e.kind === "tool");
      const writeApproval = approvalEntries.find((e) => e.tool === "fs_write");
      const shellApproval = approvalEntries.find((e) => e.tool === "shell");
      const writeEnd = toolEnds.find((ev) => !ev.isError && String(ev.output ?? "").includes("src/slug.mjs"));
      const shellEnd = toolEnds.find((ev) => String(ev.output ?? "").startsWith("exit="));

      const ok =
        agentResult.stopReason === "end_turn" &&
        policyDecisions.some((d) => d.req.tool === "fs_write" && d.decision.allowed && d.decision.requiresApproval) &&
        policyDecisions.some((d) => d.req.tool === "shell" && d.decision.allowed && d.decision.requiresApproval) &&
        approvalRequests.length >= 2 &&
        approvalEntries.length >= 2 &&
        policyEntries.length >= 2 &&
        toolEntries.length >= 2 &&
        Boolean(writeApproval && shellApproval && writeEnd && shellEnd) &&
        !shellEnd?.isError;

      task = {
        sessionId,
        agentResult,
        policyDecisions,
        approvalRequests,
        approvalEntries,
        policyEntries,
        toolEntries,
        toolEnds,
        writeApproval,
        shellApproval,
        writeEnd,
        shellEnd,
      };
      result.evidence.governedTask = {
        stopReason: agentResult.stopReason,
        turns: agentResult.turnCount,
        policyDecisions: policyDecisions.map((d) => ({
          tool: d.req.tool,
          action: d.req.action,
          allowed: d.decision.allowed,
          requiresApproval: d.decision.requiresApproval,
          reason: d.decision.reason,
        })),
        approvals: approvalRequests.map((r) => ({ id: r.id, tool: r.tool, decision: r.decision })),
        auditEntries: auditEntries.length,
        auditKinds: {
          approval: approvalEntries.length,
          policy_decision: policyEntries.length,
          tool: toolEntries.length,
        },
      };
      return {
        ok,
        detail: `stop=${agentResult.stopReason}, policy decisions=${policyDecisions.length} (write+shell require approval), approvals=${approvalEntries.length} (harness auto-approve once), audit entries=${auditEntries.length}`,
      };
    }, { requires: "init-project" });

    // ---------------------------------------------------------------------
    // Step 5 — diff + verification command result
    // ---------------------------------------------------------------------
    await runStep("diff-and-verify", "Show diff and verification command result", async () => {
      if (!task) throw new Error("governed task did not complete");
      const diff = runGit(["diff", "--", "src/slug.mjs"], ctx);
      const file = readFileSync(join(project, "src", "slug.mjs"), "utf8");
      const shellOutput = String(task.shellEnd?.output ?? "");
      const verifyRes = runChild(process.execPath, ["--test"], { cwd: project, home });
      const diffLines = diff.split("\n").filter((line) => line.startsWith("+") || line.startsWith("-")).slice(0, 8);
      const counts = testCounts(verifyRes.stdout);
      const ok =
        diff.trim().length > 0 &&
        file === FIXED_SLUG &&
        verifyRes.status === 0 &&
        /exit=0/.test(shellOutput) &&
        counts.tests === 1 &&
        counts.pass === 1 &&
        counts.fail === 0;
      result.evidence.diff = {
        file: "src/slug.mjs",
        changed: diff.trim().length > 0,
        added: diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length,
        removed: diff.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).length,
        preview: diffLines.join("\n"),
      };
      result.evidence.verification = {
        command: "node --test",
        exitCode: verifyRes.status,
        shellToolExitZero: /exit=0/.test(shellOutput),
        summary: verifyRes.stdout
          .split("\n")
          .filter((l) => /^(#|ℹ)?\s*(tests|pass|fail)\b/.test(l.trim()))
          .join(" | "),
      };
      return {
        ok,
        detail: `src/slug.mjs changed (+${result.evidence.diff.added}/-${result.evidence.diff.removed}); shell tool ${/exit=0/.test(shellOutput) ? "exit=0" : "failed"}; node --test exit=${verifyRes.status}`,
      };
    }, { requires: "governed-task" });

    // ---------------------------------------------------------------------
    // Step 6 — canonical evidence receipts + offline verification
    // ---------------------------------------------------------------------
    await runStep("evidence-verify", "Receipts + evidence bundle verified offline", async () => {
      if (!task) throw new Error("governed task did not complete");
      const [
        { EvidenceLedger, evidenceLedgerPath, parseEvidenceBundle, verifyBundle },
        { canonicalizeJcs, generateEd25519Keypair, sha256Hex },
      ] = await Promise.all([
        import("../src/evidence/index.ts"),
        import("../src/safety/lokahi-crypto.ts"),
      ]);
      const signer = generateEd25519Keypair();
      const pubPath = join(evidenceOut, "receipts.pub.pem");
      writeFileSync(pubPath, signer.publicKeyPem, "utf8");
      const ledger = new EvidenceLedger(evidenceLedgerPath(project));
      const nowIso = new Date().toISOString();
      const writeDigest = `sha256:${sha256Hex(
        canonicalizeJcs({ tool: "fs_write", path: "src/slug.mjs", content: FIXED_SLUG }),
      )}`;
      const shellDigest = `sha256:${sha256Hex(
        canonicalizeJcs({ tool: "shell", command: "node --test" }),
      )}`;
      const writePolicy = task.policyDecisions.find((d) => d.req.tool === "fs_write")?.decision;
      const shellPolicy = task.policyDecisions.find((d) => d.req.tool === "shell")?.decision;
      await ledger.append(
        {
          receiptId: "hero-fs-write",
          actionId: "fs_write:src/slug.mjs",
          actionDigest: writeDigest,
          decision: "ALLOW",
          reasonCode: "POLICY_APPROVAL_GRANTED",
          policy: {
            source: "src/safety/lokahi-runtime.ts",
            engine: "createRuntimePermissionEngine",
            profile: "developer",
            rule: "DefaultPermissionEngine",
            decision: "require_approval",
            reason: writePolicy?.reason ?? "write inside cwd",
            allowed: writePolicy?.allowed ?? true,
            requiresApproval: writePolicy?.requiresApproval ?? true,
            approval: "approve_once",
          },
          approvals: [
            {
              approver: "harness:auto-approve-once",
              requestId: task.writeApproval?.requestId ?? null,
              tool: "fs_write",
              decision: "approve_once",
            },
          ],
          obligations: [],
          evidenceRefs: [
            {
              type: "tool-result",
              digest: `sha256:${sha256Hex(String(task.writeEnd?.output ?? ""))}`,
              state: "present",
            },
          ],
          outcomeRef: {
            type: "file-change",
            digest: `sha256:${sha256Hex(FIXED_SLUG)}`,
            state: "present",
            uri: "src/slug.mjs",
          },
          issuedAt: nowIso,
          issuer: null,
        },
        signer.privateKeyPem,
        "dirgha-hero-demo-key",
      );
      await ledger.append(
        {
          receiptId: "hero-shell-verify",
          actionId: "shell:node --test",
          actionDigest: shellDigest,
          decision: "ALLOW",
          reasonCode: "POLICY_APPROVAL_GRANTED",
          policy: {
            source: "src/safety/lokahi-runtime.ts",
            engine: "createRuntimePermissionEngine",
            profile: "developer",
            rule: "DefaultPermissionEngine",
            decision: "require_approval",
            reason: shellPolicy?.reason ?? "exec",
            allowed: shellPolicy?.allowed ?? true,
            requiresApproval: shellPolicy?.requiresApproval ?? true,
            approval: "approve_once",
          },
          approvals: [
            {
              approver: "harness:auto-approve-once",
              requestId: task.shellApproval?.requestId ?? null,
              tool: "shell",
              decision: "approve_once",
            },
          ],
          obligations: [],
          evidenceRefs: [
            {
              type: "tool-result",
              digest: `sha256:${sha256Hex(String(task.shellEnd?.output ?? ""))}`,
              state: "present",
            },
          ],
          outcomeRef: {
            type: "command-result",
            digest: `sha256:${sha256Hex(String(task.shellEnd?.output ?? ""))}`,
            state: "present",
            uri: "shell:node --test",
          },
          issuedAt: nowIso,
          issuer: null,
        },
        signer.privateKeyPem,
        "dirgha-hero-demo-key",
      );
      const bundle = await ledger.export({ scope: project });
      const bundlePath = join(evidenceOut, "evidence-bundle.json");
      const bundleText = `${JSON.stringify(bundle, null, 2)}\n`;
      writeFileSync(bundlePath, bundleText, "utf8");
      const parsedBundle = parseEvidenceBundle(bundleText);
      const verified = verifyBundle(parsedBundle, signer.publicKeyPem);
      const cliVerify = runSourceCli(
        ["evidence", "verify", "--in", bundlePath, "--key", pubPath, "--json"],
        ctx,
      );
      const cliJson = parseJson(cliVerify.stdout);
      const ok =
        verified.ok === true &&
        verified.verified === 2 &&
        cliVerify.status === 0 &&
        cliJson?.ok === true &&
        cliJson?.verified === 2;
      result.evidence.evidenceBundle = {
        receipts: 2,
        verifiedInProcess: verified.verified,
        verifiedOffline: verified.ok,
        cliExit: cliVerify.status,
        cliVerified: cliJson?.verified ?? null,
        bundlePath: "evidence/evidence-bundle.json",
      };
      return {
        ok,
        detail: `2 signed decision receipts; in-process verify=${verified.ok ? "ok" : "fail"} (${verified.verified}/2); dirgha evidence verify exit=${cliVerify.status} (${cliJson?.verified ?? "?"}/2)`,
      };
    }, { requires: "governed-task" });

    // ---------------------------------------------------------------------
    // Step 7 — Avatar usage / budget state
    // ---------------------------------------------------------------------
    await runStep("avatar-budget", "Avatar usage/budget state and cap enforcement", async () => {
      if (!cp) throw new Error("Avatar team was not created");
      const { repo, store, teamStore, workspaceId, team, avatars, budgetCents } = cp;
      const nowIso = new Date().toISOString();
      const charge1 = store.recordAvatarUsage(repo, workspaceId, avatars[0].id, 125, nowIso);
      const charge2 = store.recordAvatarUsage(repo, workspaceId, avatars[1].id, 75, nowIso);
      const over = store.recordAvatarUsage(repo, workspaceId, avatars[0].id, 500, nowIso);
      const afterOver = store.avatarById(repo, workspaceId, avatars[0].id);
      const list = store.listAvatars(repo, workspaceId);
      const members = teamStore.listTeamMembers(repo.db, workspaceId, team.id);
      const state = list.map((a) => ({
        name: a.name,
        templateId: a.templateId,
        budgetCents: a.budgetCents,
        spentCents: a.spentCents,
        remainingCents: a.budgetCents > 0 ? Math.max(0, a.budgetCents - a.spentCents) : null,
        status: a.status,
      }));
      const ok =
        charge1.ok === true &&
        charge2.ok === true &&
        over.ok === false &&
        over.reason === "budget_exceeded" &&
        afterOver?.spentCents === 125 &&
        members.length === 3 &&
        state.every((s) => s.budgetCents === budgetCents);
      result.evidence.budget = {
        team: team.name,
        members: members.length,
        budgetCents,
        avatars: state,
        rejectedOverBudget: over.ok === false && over.reason === "budget_exceeded",
        spentUnchangedAfterRejection: afterOver?.spentCents === 125,
      };
      return {
        ok,
        detail: `budget=${(budgetCents / 100).toFixed(2)} USD per avatar; spent: ${state.map((s) => `${s.name}=${(s.spentCents / 100).toFixed(2)}`).join(", ")}; over-budget charge ${over.ok ? "ACCEPTED (bad)" : `rejected (${over.reason})`}`,
      };
    }, { requires: "avatar-team" });

    if (cp) {
      try {
        cp.repo.close();
      } catch {
        // Closing an already-closed temp database is harmless.
      }
    }

    result.status = steps.every((s) => s.ok) ? "PASS" : "FAIL";
    result.durationMs = Date.now() - started;
    result.workDir = options.keep || options.outDir ? baseDir : undefined;
  } catch (error) {
    result.status = "FAIL";
    result.error = error instanceof Error ? error.message : String(error);
    result.durationMs = Date.now() - started;
    if (cp) {
      try {
        cp.repo.close();
      } catch {
        // ignore
      }
    }
  }

  if (!options.keep && !options.outDir) {
    try {
      rmSync(baseDir, { recursive: true, force: true });
    } catch {
      // A leftover temp dir is harmless; never fail the demo on cleanup.
    }
  }
  return result;
}

function renderHuman(result) {
  const lines = [];
  lines.push("dirgha hero demo — governed AI teammates (UN10)");
  lines.push("fresh temp HOME + temp git repo · offline · deterministic scripted provider · no API keys");
  lines.push("");
  for (const step of result.steps) {
    lines.push(`${step.ok ? "[PASS]" : "[FAIL]"} ${step.id.padEnd(18)} ${step.title}`);
    if (step.detail) lines.push(`       ${step.detail}`);
  }
  lines.push("");
  const passed = result.steps.filter((s) => s.ok).length;
  lines.push(`${result.status === "PASS" ? "RESULT PASS" : "RESULT FAIL"}  ${passed}/${result.steps.length} steps`);
  if (result.error) lines.push(`error: ${result.error}`);
  if (result.workDir) lines.push(`artifacts kept: ${result.workDir}`);
  lines.push("");
  return lines.join("\n");
}

export async function runHeroDemoCli(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    stderr.write(`hero-demo: ${parsed.error}\n\n${HELP}`);
    return 2;
  }
  const options = parsed.options;
  if (options.help) {
    stdout.write(HELP);
    return 0;
  }
  const result = await runHeroDemo({
    keep: options.keep,
    outDir: options.out ? resolve(process.cwd(), options.out) : undefined,
    ...(options.json
      ? {}
      : { onStep: (step) => stdout.write(`${step.ok ? "[PASS]" : "[FAIL]"} ${step.id}\n`) }),
  });
  if (options.json) {
    const payload = { ...result };
    if (!payload.workDir) delete payload.workDir;
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdout.write(renderHuman(result));
  }
  return result.status === "PASS" ? 0 : 1;
}

const isMain = (() => {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return resolve(invoked).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
  } catch {
    return false;
  }
})();

if (isMain) {
  runHeroDemoCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      stderr.write(`hero-demo failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
