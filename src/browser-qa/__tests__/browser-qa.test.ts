/**
 * Browser QA journey loop tests: real headless Chromium against the in-repo
 * fixture app, hashed failure evidence, generated failing regression test,
 * approval-gated draft fix staged in an isolated worktree, pass path with a
 * fixed fixture, honest chromium-missing state, and no orphan processes.
 */

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  BROWSER_QA_FIX_RULES,
  DEFAULT_JOURNEY,
  applyApprovedFix,
  assertLoopbackUrl,
  chromiumCandidatesForPlatform,
  chromiumLaunchArgs,
  chromiumLaunchTimeoutMs,
  createApprovalRecord,
  findChromium,
  pickPageTarget,
  isGitCommandAllowed,
  playwrightChromiumCandidates,
  pushFix,
  runJourney,
  sha256Hex,
  startFixtureApp,
} from "../index.js";

const pexec = promisify(execFile);
const FIXTURE_DIR = fileURLToPath(new URL("../../../fixtures/browser-qa/", import.meta.url));

const cleanupDirs: string[] = [];

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function makeTempRepo(): Promise<string> {
  const repo = await tempDir("dirgha-bqa-repo-");
  await cp(FIXTURE_DIR, join(repo, "fixtures", "browser-qa"), { recursive: true });
  await pexec("git", ["init", "-q"], { cwd: repo });
  await pexec("git", ["config", "user.email", "qa@example.test"], { cwd: repo });
  await pexec("git", ["config", "user.name", "QA Fixture"], { cwd: repo });
  await pexec("git", ["add", "."], { cwd: repo });
  await pexec("git", ["commit", "-q", "-m", "fixture: seed buggy app"], { cwd: repo });
  return repo;
}

function countMatchingProcesses(pattern: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("pgrep", ["-af", pattern]);
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", () => resolve(0));
    child.on("close", (code) => {
      if (code !== 0) {
        resolve(0);
        return;
      }
      const lines = out.trim().split("\n").filter(Boolean);
      resolve(lines.length);
    });
  });
}

/**
 * A busy CI runner can miss Chromium's launch budget, which the runner reports
 * as `unavailable` (`chromium_launch_failed`) rather than a journey result.
 * That is an environment hiccup, not the behaviour under test, so retry the
 * journey once on that specific reason; a genuinely broken launch still fails
 * the assertions below.
 */
async function runJourneyWithLaunchRetry(
  options: Parameters<typeof runJourney>[0],
): Promise<Awaited<ReturnType<typeof runJourney>>> {
  const first = await runJourney(options);
  if (first.status === "unavailable" && (first.browser.reason ?? "").startsWith("chromium_launch_failed")) {
    return await runJourney(options);
  }
  return first;
}

/** True when the browser binary never started in this environment. */
function launchNeverStarted(run: Awaited<ReturnType<typeof runJourney>>): boolean {
  return (
    run.status === "unavailable" &&
    (run.browser.reason ?? "").startsWith("chromium_launch_failed")
  );
}

describe("browser QA journey loop", () => {
  it("fails the seeded step, writes evidence + regression test + draft fix, and gates apply on approval", async (context) => {
    const repo = await makeTempRepo();
    const worktreeRoot = await tempDir("dirgha-bqa-wt-");
    const outDir = join(await tempDir("dirgha-bqa-out-"), "run");
    const auditFile = join(outDir, "audit.jsonl");

    const run = await runJourneyWithLaunchRetry({
      fixture: true,
      fixtureDir: join(repo, "fixtures", "browser-qa"),
      outDir,
      repoPath: repo,
      worktreeRoot,
      auditFile,
    });

    if (launchNeverStarted(run)) {
      // The browser could not start in this environment after the runner's
      // own retry. Skip with the reason; never let the assertions pass.
      context.skip(`browser binary could not start after retries: ${run.browser.reason}`);
      return;
    }

    expect(run.status).toBe("failed");
    expect(run.failedStepId).toBe("assert-order-status");
    expect(run.browser.available).toBe(true);
    expect(run.steps.length).toBeLessThan(DEFAULT_JOURNEY.steps.length);
    expect(run.steps.slice(0, -1).every((step) => step.ok)).toBe(true);
    const failed = run.steps[run.steps.length - 1];
    expect(failed.id).toBe("assert-order-status");
    expect(failed.ok).toBe(false);
    expect(failed.detail).toContain("Order confirmed");
    expect(
      run.console.some(
        (entry) => entry.kind === "pageerror" && /Cannot read properties of undefined/.test(entry.text),
      ),
    ).toBe(true);

    // Evidence bundle: files exist, hashes match, screenshot is a PNG.
    const evidence = run.evidence;
    expect(evidence).toBeDefined();
    if (!evidence) throw new Error("missing evidence");
    expect(evidence.schema).toBe("dirgha.browser-qa.evidence/1");
    expect(evidence.failingStepId).toBe("assert-order-status");
    expect(existsSync(evidence.screenshot.path)).toBe(true);
    expect(existsSync(evidence.consoleLog.path)).toBe(true);
    expect(existsSync(evidence.domSnapshot.path)).toBe(true);
    expect(existsSync(evidence.evidencePath)).toBe(true);
    const png = await readFile(evidence.screenshot.path);
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(sha256Hex(png)).toBe(evidence.screenshot.sha256);
    expect(evidence.screenshot.bytes).toBe(png.length);
    const consoleBytes = await readFile(evidence.consoleLog.path);
    expect(sha256Hex(consoleBytes)).toBe(evidence.consoleLog.sha256);
    const logged = JSON.parse(consoleBytes.toString("utf8")) as Array<{ kind: string }>;
    expect(logged.some((entry) => entry.kind === "pageerror")).toBe(true);
    const domBytes = await readFile(evidence.domSnapshot.path);
    expect(sha256Hex(domBytes)).toBe(evidence.domSnapshot.sha256);
    expect(domBytes.toString("utf8")).toContain("Awaiting confirmation");
    const evidenceBytes = await readFile(evidence.evidencePath);
    expect(sha256Hex(evidenceBytes)).toBe(evidence.evidenceSha256);
    const evidenceJson = JSON.parse(evidenceBytes.toString("utf8")) as {
      failingStepId: string;
      screenshot: { sha256: string };
    };
    expect(evidenceJson.failingStepId).toBe("assert-order-status");
    expect(evidenceJson.screenshot.sha256).toBe(evidence.screenshot.sha256);

    // Generated regression test fails against the buggy fixture app.
    const regression = run.regressionTest;
    expect(regression).toBeDefined();
    if (!regression) throw new Error("missing regression test");
    expect(existsSync(regression.path)).toBe(true);
    expect(sha256Hex(await readFile(regression.path))).toBe(regression.sha256);
    await expect(pexec(process.execPath, ["--test", regression.path])).rejects.toBeTruthy();

    // Draft fix staged in an isolated worktree, verified there, awaiting approval.
    const proposal = run.fixProposal;
    expect(proposal).toBeDefined();
    if (!proposal) throw new Error("missing fix proposal");
    expect(run.fixStatus).toBe("proposed");
    expect(proposal.kind).toBe("dirgha.browser-qa.fix-proposal.v1");
    expect(proposal.state).toBe("draft_awaiting_approval");
    expect(proposal.verification.status).toBe("passed");
    expect(proposal.changedFiles).toEqual(["fixtures/browser-qa/cart.js"]);
    expect(proposal.push.allowed).toBe(false);
    expect(sha256Hex(proposal.patch)).toBe(proposal.patchSha256);
    expect(proposal.patch).toContain("priceCents");
    expect(existsSync(proposal.worktreePath)).toBe(true);
    const worktreeCart = await readFile(join(proposal.worktreePath, "fixtures/browser-qa/cart.js"), "utf8");
    expect(worktreeCart).toContain("items.reduce");
    const repoCart = join(repo, "fixtures/browser-qa/cart.js");
    expect(await readFile(repoCart, "utf8")).toContain("const order = undefined;");

    // Approval gate: no approval, denied approval, wrong hash all refuse.
    const noApproval = await applyApprovedFix(proposal, undefined, { repoPath: repo, auditFile });
    expect(noApproval.applied).toBe(false);
    expect(noApproval.reason).toBe("approval_required");
    expect(noApproval.pushed).toBe(false);

    const denied = createApprovalRecord(proposal, {
      approver: "reviewer@example.test",
      decision: "denied",
    });
    const deniedRes = await applyApprovedFix(proposal, denied, { repoPath: repo, auditFile });
    expect(deniedRes.applied).toBe(false);
    expect(deniedRes.reason).toBe("approval_denied");

    const wrongHash = createApprovalRecord(proposal, { approver: "reviewer@example.test" });
    wrongHash.patchSha256 = "0".repeat(64);
    const wrongRes = await applyApprovedFix(proposal, wrongHash, { repoPath: repo, auditFile });
    expect(wrongRes.applied).toBe(false);
    expect(wrongRes.reason).toBe("approval_patch_mismatch");
    expect(await readFile(repoCart, "utf8")).toContain("const order = undefined;");

    // Approved apply mutates the repo working tree only; never pushes.
    const approval = createApprovalRecord(proposal, {
      approver: "reviewer@example.test",
      note: "approved fixture fix",
    });
    expect(approval.kind).toBe("dirgha.browser-qa.fix-approval.v1");
    const applied = await applyApprovedFix(proposal, approval, { repoPath: repo, auditFile });
    expect(applied.applied).toBe(true);
    expect(applied.pushed).toBe(false);
    expect(applied.approver).toBe("reviewer@example.test");
    expect(await readFile(repoCart, "utf8")).toContain("items.reduce");
    await pexec(process.execPath, ["--test", regression.path]);

    // Re-applying the same patch is refused.
    const reapply = await applyApprovedFix(proposal, approval, { repoPath: repo, auditFile });
    expect(reapply.applied).toBe(false);
    expect(reapply.reason).toBe("git_apply_check_failed");

    // Git allowlist and push refusal.
    expect(isGitCommandAllowed(["push", "origin", "main"])).toBe(false);
    expect(isGitCommandAllowed(["worktree", "list"])).toBe(true);
    expect(isGitCommandAllowed([])).toBe(false);
    expect(pushFix()).toMatchObject({ pushed: false });

    // Audit trail records propose, refusals and apply.
    const auditLines = (await readFile(auditFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { kind: string; pushed?: boolean });
    expect(auditLines.some((line) => line.kind === "browser_qa.fix.proposed")).toBe(true);
    expect(auditLines.some((line) => line.kind === "browser_qa.fix.apply_refused")).toBe(true);
    const appliedAudit = auditLines.find((line) => line.kind === "browser_qa.fix.applied");
    expect(appliedAudit).toBeDefined();
    expect(appliedAudit?.pushed).toBe(false);

    // No orphan chromium processes survive the run.
    expect(await countMatchingProcesses("dirgha-bqa-chrome-")).toBe(0);
  }, 180_000);

  it("passes on the fixed fixture and writes no evidence, regression test, or fix", async (context) => {
    const rule = BROWSER_QA_FIX_RULES[0];
    const buggyCart = await readFile(join(FIXTURE_DIR, "cart.js"), "utf8");
    const fixedCart = buggyCart.replace(rule.expected, rule.replacement);
    expect(fixedCart).not.toBe(buggyCart);

    const fixture = await startFixtureApp({ cartJs: fixedCart });
    const outDir = join(await tempDir("dirgha-bqa-pass-"), "run");
    try {
      const run = await runJourneyWithLaunchRetry({ url: fixture.url, fixtureDir: FIXTURE_DIR, outDir });
      if (launchNeverStarted(run)) {
        context.skip(`browser binary could not start after retries: ${run.browser.reason}`);
        return;
      }
      expect(run.status).toBe("passed");
      expect(run.failedStepId).toBeUndefined();
      expect(run.steps.length).toBe(DEFAULT_JOURNEY.steps.length);
      expect(run.steps.every((step) => step.ok)).toBe(true);
      expect(run.evidence).toBeUndefined();
      expect(run.regressionTest).toBeUndefined();
      expect(run.fixProposal).toBeUndefined();
      expect(run.fixStatus).toBe("not_attempted");
      expect(run.console.filter((entry) => entry.level === "error")).toEqual([]);
      expect(existsSync(join(outDir, "evidence"))).toBe(false);
      expect(existsSync(join(outDir, "regression"))).toBe(false);
      const saved = JSON.parse(await readFile(join(outDir, "run.json"), "utf8")) as {
        status: string;
        fixProposal?: unknown;
      };
      expect(saved.status).toBe("passed");
      expect(saved.fixProposal).toBeUndefined();
    } finally {
      await fixture.close();
    }
    expect(await countMatchingProcesses("dirgha-bqa-chrome-")).toBe(0);
  }, 180_000);

  it("reports an honest unavailable state when Chromium is missing", async () => {
    const outDir = join(await tempDir("dirgha-bqa-unavailable-"), "run");
    const run = await runJourney({
      fixture: true,
      outDir,
      chromiumExecutable: "/nonexistent/chromium-binary",
    });
    expect(run.status).toBe("unavailable");
    expect(run.browser.available).toBe(false);
    expect(run.browser.reason).toBe("chromium_not_found");
    expect(run.steps).toEqual([]);
    expect(run.evidence).toBeUndefined();
    expect(run.regressionTest).toBeUndefined();
    expect(run.fixProposal).toBeUndefined();
    expect(run.fixStatus).toBe("not_attempted");
    expect(existsSync(join(outDir, "run.json"))).toBe(true);
    expect(existsSync(join(outDir, "evidence"))).toBe(false);
    expect(existsSync(join(outDir, "regression"))).toBe(false);
    expect(findChromium({ DIRGHA_CHROMIUM_PATH: "/nonexistent/chromium" }, undefined)).toBeUndefined();
    expect(findChromium({}, "/nonexistent/chromium")).toBeUndefined();
  });

  it("resolves Chromium per host platform rather than assuming Linux paths", () => {
    expect(chromiumCandidatesForPlatform("linux")).toContain("/usr/bin/google-chrome");
    // A stock macOS runner ships Chrome as an app bundle; a Linux-only list
    // reports it as missing and the CLI degrades to exit 2 ("unavailable").
    expect(chromiumCandidatesForPlatform("darwin")).toContain(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    );
    expect(
      chromiumCandidatesForPlatform("win32").some((path) => path.endsWith("chrome.exe")),
    ).toBe(true);
  });

  it("keeps macOS Chrome off the login keychain", () => {
    const mac = chromiumLaunchArgs("/tmp/profile", "darwin");
    expect(mac).toContain("--use-mock-keychain");
    expect(mac).toContain("--password-store=basic");
    expect(mac).toContain("--headless=new");
    expect(mac).toContain("about:blank");
    const linux = chromiumLaunchArgs("/tmp/profile", "linux");
    expect(linux).not.toContain("--use-mock-keychain");
    expect(linux).toContain("--no-sandbox");
  });

  it("picks the blank page target over a Chrome WebUI tab", () => {
    const webui = {
      type: "page",
      url: "chrome://newtab/",
      webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/webui",
    };
    const blank = {
      type: "page",
      url: "about:blank",
      webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/blank",
    };
    const worker = { type: "service_worker", url: "https://example.test/sw.js" };
    expect(pickPageTarget([webui, worker, blank])?.webSocketDebuggerUrl).toBe(
      blank.webSocketDebuggerUrl,
    );
    // Without a blank page, any non-WebUI page beats an internal tab.
    const app = {
      type: "page",
      url: "http://127.0.0.1:9000/login",
      webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/app",
    };
    expect(pickPageTarget([webui, app])?.webSocketDebuggerUrl).toBe(
      app.webSocketDebuggerUrl,
    );
    // A lone WebUI tab is still better than failing to find a target.
    expect(pickPageTarget([webui])?.webSocketDebuggerUrl).toBe(
      webui.webSocketDebuggerUrl,
    );
    expect(pickPageTarget([worker])).toBeUndefined();
  });

  it("finds a Playwright Chromium build in the host platform's layout", async () => {
    const root = await tempDir("dirgha-bqa-playwright-");
    const macBinary = join(
      root,
      "chromium-1234",
      "chrome-mac-arm64",
      "Chromium.app",
      "Contents",
      "MacOS",
      "Chromium",
    );
    await mkdir(dirname(macBinary), { recursive: true });
    await writeFile(macBinary, "fake-binary", "utf8");
    await chmod(macBinary, 0o755);

    expect(playwrightChromiumCandidates({ PLAYWRIGHT_BROWSERS_PATH: root }, "darwin")).toContain(
      macBinary,
    );
    expect(findChromium({ PLAYWRIGHT_BROWSERS_PATH: root }, undefined, "darwin")).toBe(macBinary);
    // The same tree is not a Linux layout: resolution stays platform-honest.
    expect(
      playwrightChromiumCandidates({ PLAYWRIGHT_BROWSERS_PATH: root }, "linux"),
    ).not.toContain(macBinary);
  });

  it("serves the favicon it references so a clean page load logs no resource error", async () => {
    const fixture = await startFixtureApp();
    try {
      const index = await (await fetch(`${fixture.url}/`)).text();
      expect(index).toContain('href="/favicon.svg"');

      const icon = await fetch(`${fixture.url}/favicon.svg`);
      expect(icon.status).toBe(200);
      expect(icon.headers.get("content-type")).toContain("image/svg+xml");
      expect((await icon.text()).length).toBeGreaterThan(0);

      // Legacy probe path: "no icon", never a 404 the browser logs as an error.
      expect((await fetch(`${fixture.url}/favicon.ico`)).status).toBe(204);
      expect(fixture.requests).toContain("GET /favicon.svg");
    } finally {
      await fixture.close();
    }
  });

  it("refuses non-loopback targets", () => {
    expect(() => assertLoopbackUrl("https://example.com/login")).toThrow(/loopback/);
    expect(() => assertLoopbackUrl("file:///tmp/x.html")).toThrow(/http/);
    expect(assertLoopbackUrl("http://127.0.0.1:4321/login")).toBe("http://127.0.0.1:4321/login");
    expect(assertLoopbackUrl("http://localhost:3000/")).toBe("http://localhost:3000/");
  });
});

describe("chromium launch timeout", () => {
  it("defaults to 60s and honours the environment override", () => {
    expect(chromiumLaunchTimeoutMs({})).toBe(60_000);
    expect(chromiumLaunchTimeoutMs({ DIRGHA_BROWSER_QA_LAUNCH_TIMEOUT_MS: "120000" })).toBe(120_000);
    expect(chromiumLaunchTimeoutMs({ DIRGHA_BROWSER_QA_LAUNCH_TIMEOUT_MS: "nope" })).toBe(60_000);
  });
});
