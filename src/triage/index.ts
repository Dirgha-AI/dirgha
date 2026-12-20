/**
 * CI-failure triage loop (offline, deterministic, approval-gated).
 *
 * Public entry points:
 *  - `analyzeCiLog` parses GitHub Actions / compiler / test / lint / build
 *    failure logs into structured, grouped diagnoses without any network I/O.
 *  - `stageFixup` creates an isolated local worktree, applies a deterministic
 *    or scripted fixer, commits locally and opens a pending approval record.
 *  - `decideFixupApproval` records an explicit human decision.
 *  - `applyApprovedFixup` applies an approved fixup locally with a
 *    fast-forward merge; it never pushes.
 */

export * from "./types.js";
export { analyzeCiLog } from "./analyze.js";
export {
  createFixContext,
  resolveInsideWorkdir,
  ruleBasedFixer,
} from "./fixer.js";
export {
  TRIAGE_ALLOWED_GIT_SUBCOMMANDS,
  TriageGitError,
  appendTriageAudit,
  applyApprovedFixup,
  createFixupApprovalRequest,
  decideFixupApproval,
  defaultTriageAuditPath,
  fixupApprovalId,
  readTriageAudit,
  runTriageGit,
  stageFixup,
} from "./stage.js";
