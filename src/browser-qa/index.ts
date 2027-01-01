/**
 * Browser QA journey loop — public barrel.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export * from "./types.js";
export {
  DEFAULT_FIXTURE_DIR,
  startFixtureApp,
  type FixtureApp,
  type FixtureAppOptions,
} from "./fixture-app.js";
export { DEFAULT_JOURNEY } from "./journey.js";
export {
  assertLoopbackUrl,
  loadFixProposalFromArtifact,
  readRunArtifact,
  runArtifactSha256,
  runJourney,
  type RunJourneyOptions,
} from "./runner.js";
export {
  BROWSER_QA_FIX_RULES,
  BROWSER_QA_GIT_ALLOWLIST,
  applyApprovedFix,
  createApprovalRecord,
  isGitCommandAllowed,
  matchFixRuleForRun,
  proposeFix,
  pushFix,
  verifyApproval,
  type ApplyOptions,
  type BrowserQaFixRule,
  type CreateApprovalOptions,
  type ProposeFixOptions,
  type ProposeFixResult,
} from "./fix.js";
export {
  renderRegressionTest,
  sha256Hex,
  writeEvidenceBundle,
  writeRegressionTest,
} from "./artifacts.js";
export {
  chromiumCandidatesForPlatform,
  chromiumLaunchArgs,
  chromiumLaunchTimeoutMs,
  findChromium,
  pickPageTarget,
  playwrightChromiumCandidates,
} from "./cdp.js";
