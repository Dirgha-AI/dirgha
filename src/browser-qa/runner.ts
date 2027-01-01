/**
 * Browser QA journey runner.
 *
 * Launches headless Chromium against a local fixture app, executes journey
 * steps (navigate/type/click/assertText), captures console errors/page errors,
 * and on failure writes hashed evidence (screenshot, console log, DOM
 * snapshot), a generated failing regression test, and an approval-gated draft
 * fix staged in an isolated git worktree. The pass path writes no fix.
 * Missing Chromium returns an honest `unavailable` artifact.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  closeChromium,
  CdpPage,
  findChromium,
  launchChromium,
  type BrowserHandle,
} from "./cdp.js";
import {
  sha256Hex,
  writeEvidenceBundle,
  writeRegressionTest,
} from "./artifacts.js";
import { DEFAULT_FIXTURE_DIR, startFixtureApp, type FixtureApp } from "./fixture-app.js";
import { proposeFix } from "./fix.js";
import { DEFAULT_JOURNEY } from "./journey.js";
import type {
  BrowserQaRun,
  EvidenceBundle,
  FixProposal,
  JourneyDefinition,
  JourneyStep,
  RegressionTestArtifact,
  StepResult,
} from "./types.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const STEP_SETTLE_MS = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function assertLoopbackUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`browser-qa: invalid URL "${raw}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("browser-qa: only http(s) loopback URLs are allowed");
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `browser-qa: refusing non-loopback host "${parsed.hostname}"; this loop targets local fixture apps only`,
    );
  }
  return parsed.toString();
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function executeStep(
  page: CdpPage,
  step: JourneyStep,
  baseUrl: string,
): Promise<StepResult> {
  const started = Date.now();
  try {
    switch (step.action) {
      case "navigate": {
        const target = new URL(step.path, baseUrl).toString();
        await page.navigate(target);
        await sleep(STEP_SETTLE_MS);
        return {
          id: step.id,
          action: step.action,
          ok: true,
          detail: `navigated to ${target}`,
          durationMs: Date.now() - started,
        };
      }
      case "type": {
        const res = await page.type(step.selector, step.text);
        if (!res.ok) throw new Error(res.error ?? "type failed");
        await sleep(STEP_SETTLE_MS);
        return {
          id: step.id,
          action: step.action,
          ok: true,
          detail: `typed into ${step.selector}`,
          durationMs: Date.now() - started,
        };
      }
      case "click": {
        const res = await page.click(step.selector);
        if (!res.ok) throw new Error(res.error ?? "click failed");
        await sleep(STEP_SETTLE_MS);
        return {
          id: step.id,
          action: step.action,
          ok: true,
          detail: `clicked ${step.selector}`,
          durationMs: Date.now() - started,
        };
      }
      case "assertText": {
        const actual = await page.textOf(step.selector);
        if (actual === null) throw new Error(`selector_not_found: ${step.selector}`);
        if (step.equals !== undefined && actual !== step.equals) {
          throw new Error(
            `expected text of ${step.selector} to equal ${JSON.stringify(step.equals)} but got ${JSON.stringify(actual)}`,
          );
        }
        if (step.contains !== undefined && !actual.includes(step.contains)) {
          throw new Error(
            `expected text of ${step.selector} to contain ${JSON.stringify(step.contains)} but got ${JSON.stringify(actual)}`,
          );
        }
        return {
          id: step.id,
          action: step.action,
          ok: true,
          detail: `text matched: ${actual}`,
          durationMs: Date.now() - started,
        };
      }
    }
  } catch (err) {
    return {
      id: step.id,
      action: step.action,
      ok: false,
      detail: errorMessage(err),
      durationMs: Date.now() - started,
    };
  }
}

export interface RunJourneyOptions {
  journey?: JourneyDefinition;
  /** Target loopback URL. When omitted (and fixture is not false) the in-repo fixture app is started. */
  url?: string;
  /** Start the in-repo fixture app (default true when url is omitted). */
  fixture?: boolean;
  /** Fixture directory override (default: repo fixtures/browser-qa). */
  fixtureDir?: string;
  /** Directory for run.json and failure evidence/regression artifacts. */
  outDir: string;
  /** Git repository used for the isolated draft fix worktree (default: cwd). */
  repoPath?: string;
  worktreeRoot?: string;
  auditFile?: string;
  /** Explicit Chromium path; a missing path yields the honest unavailable state. */
  chromiumExecutable?: string;
  now?: () => Date;
}

async function writeRunJson(outDir: string, run: BrowserQaRun): Promise<string> {
  await mkdir(outDir, { recursive: true });
  const runPath = join(outDir, "run.json");
  await writeFile(runPath, `${JSON.stringify(run, null, 2)}\n`, "utf8");
  return runPath;
}

/**
 * Launch Chromium, retrying once after a backoff when the first launch fails.
 * A loaded CI runner can miss the launch budget; a second attempt with a
 * clean profile usually succeeds. The final error is the last launch failure,
 * so a genuinely broken browser still reports `chromium_launch_failed`.
 */
const LAUNCH_ATTEMPTS = 2;
const LAUNCH_RETRY_BACKOFF_MS = 2_000;

async function launchChromiumWithRetry(executable: string): Promise<BrowserHandle> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= LAUNCH_ATTEMPTS; attempt += 1) {
    try {
      return await launchChromium({ executable });
    } catch (error) {
      lastError = error;
      if (attempt < LAUNCH_ATTEMPTS) {
        await new Promise((resolve) =>
          setTimeout(resolve, LAUNCH_RETRY_BACKOFF_MS * attempt),
        );
      }
    }
  }
  throw lastError;
}

export async function runJourney(options: RunJourneyOptions): Promise<BrowserQaRun> {
  const journey = options.journey ?? DEFAULT_JOURNEY;
  const nowFn = options.now ?? (() => new Date());
  const startedAt = nowFn().toISOString();
  const outDir = options.outDir;
  const runId = `bqa_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  const useFixture = options.url === undefined && options.fixture !== false;
  let targetUrl: string | null = options.url ?? null;
  if (options.url !== undefined) targetUrl = assertLoopbackUrl(options.url);

  const baseRun = {
    schema: "dirgha.browser-qa.run/1" as const,
    kind: "dirgha.browser-qa.run" as const,
    runId,
    journeyId: journey.id,
    title: journey.title,
    startedAt,
    targetUrl,
    outDir,
  };

  const executable = findChromium(process.env, options.chromiumExecutable);
  if (!executable) {
    const run: BrowserQaRun = {
      ...baseRun,
      status: "unavailable",
      finishedAt: nowFn().toISOString(),
      browser: { available: false, reason: "chromium_not_found" },
      steps: [],
      console: [],
      fixStatus: "not_attempted",
      fixDetail: "chromium is not installed or not executable; no journey was run",
    };
    await writeRunJson(outDir, run);
    return run;
  }

  let fixture: FixtureApp | undefined;
  let browser: BrowserHandle | undefined;
  let page: CdpPage | undefined;
  const steps: StepResult[] = [];
  let failedStepId: string | undefined;

  try {
    if (useFixture) {
      fixture = await startFixtureApp({
        ...(options.fixtureDir ? { fixtureDir: options.fixtureDir } : {}),
      });
      targetUrl = fixture.url;
    }
    if (!targetUrl) throw new Error("browser-qa: no target URL available");

    try {
      browser = await launchChromiumWithRetry(executable);
      page = new CdpPage(browser.session, { now: nowFn });
      await page.enable();
    } catch (err) {
      const run: BrowserQaRun = {
        ...baseRun,
        targetUrl,
        status: "unavailable",
        finishedAt: nowFn().toISOString(),
        browser: { available: false, executable, reason: `chromium_launch_failed: ${errorMessage(err)}` },
        steps: [],
        console: [],
        fixStatus: "not_attempted",
        fixDetail: "chromium could not be launched; no journey was run",
      };
      await writeRunJson(outDir, run);
      return run;
    }

    for (const step of journey.steps) {
      const result = await executeStep(page, step, targetUrl);
      steps.push(result);
      if (!result.ok) {
        failedStepId = step.id;
        break;
      }
    }

    const consoleEntries = [...page.consoleEntries];
    if (!failedStepId) {
      const run: BrowserQaRun = {
        ...baseRun,
        targetUrl,
        status: "passed",
        finishedAt: nowFn().toISOString(),
        browser: { available: true, executable },
        steps,
        console: consoleEntries,
        fixStatus: "not_attempted",
        fixDetail: "journey passed; no fix proposed",
      };
      await writeRunJson(outDir, run);
      return run;
    }

    const failingStep = steps.find((s) => s.id === failedStepId) ?? steps[steps.length - 1];
    const screenshot = await page.screenshot();
    const domSnapshot = await page.domSnapshot();
    const evidence: EvidenceBundle = await writeEvidenceBundle({
      outDir,
      journeyId: journey.id,
      failingStepId: failingStep.id,
      failingStepAction: failingStep.action,
      detail: failingStep.detail,
      url: await page.currentUrl().catch(() => targetUrl ?? ""),
      screenshot,
      consoleEntries,
      domSnapshot,
      now: nowFn(),
    });

    const fixtureDir = fixture?.fixtureDir ?? options.fixtureDir ?? DEFAULT_FIXTURE_DIR;
    const regressionTest: RegressionTestArtifact = await writeRegressionTest(outDir, {
      journeyId: journey.id,
      failingStepId: failingStep.id,
      cartModulePath: join(fixtureDir, "cart.js"),
      fixtureDir,
    });

    const run: BrowserQaRun = {
      ...baseRun,
      targetUrl,
      status: "failed",
      finishedAt: nowFn().toISOString(),
      browser: { available: true, executable },
      steps,
      failedStepId: failingStep.id,
      console: consoleEntries,
      evidence,
      regressionTest,
    };

    try {
      const proposed = await proposeFix(
        {
          journeyId: journey.id,
          failedStepId: failingStep.id,
          console: consoleEntries,
          evidence,
        },
        {
          repoPath: options.repoPath ?? process.cwd(),
          regressionTestPath: regressionTest.path,
          ...(options.worktreeRoot ? { worktreeRoot: options.worktreeRoot } : {}),
          ...(options.auditFile ? { auditFile: options.auditFile } : {}),
          now: nowFn(),
        },
      );
      if (proposed.kind === "proposal") {
        run.fixProposal = proposed.proposal as FixProposal;
        run.fixStatus = "proposed";
        run.fixDetail = `draft fix staged in isolated worktree (${proposed.proposal.state})`;
      } else {
        run.fixStatus = "not_applicable";
        run.fixDetail = proposed.detail;
      }
    } catch (err) {
      run.fixStatus = "error";
      run.fixDetail = errorMessage(err);
    }

    await writeRunJson(outDir, run);
    return run;
  } finally {
    await closeChromium(browser).catch(() => {});
    if (fixture) await fixture.close().catch(() => {});
  }
}

export async function readRunArtifact(path: string): Promise<BrowserQaRun> {
  const raw = JSON.parse(await readFile(path, "utf8")) as Partial<BrowserQaRun>;
  if (raw && raw.kind === "dirgha.browser-qa.run") return raw as BrowserQaRun;
  throw new Error("browser-qa: not a browser QA run artifact");
}

export async function loadFixProposalFromArtifact(path: string): Promise<FixProposal> {
  const raw = JSON.parse(await readFile(path, "utf8")) as
    | Partial<BrowserQaRun>
    | Partial<FixProposal>;
  if (raw && raw.kind === "dirgha.browser-qa.fix-proposal.v1") {
    return raw as FixProposal;
  }
  if (raw && raw.kind === "dirgha.browser-qa.run") {
    const run = raw as BrowserQaRun;
    if (run.fixProposal) return run.fixProposal;
    throw new Error(
      `browser-qa: run has no fix proposal (status=${run.status}, fixStatus=${run.fixStatus ?? "none"})`,
    );
  }
  throw new Error("browser-qa: artifact does not contain a fix proposal");
}

export function runArtifactSha256(run: BrowserQaRun): string {
  return sha256Hex(`${JSON.stringify(run, null, 2)}\n`);
}
