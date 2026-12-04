/**
 * fleet — Parallel multi-agent work in isolated git worktrees.
 *
 * Each agent runs v2's agent-loop inside its own worktree. The parent
 * observes every agent through a single EventStream and can apply the
 * resulting diffs back with 3-way, merge, or cherry-pick strategies.
 *
 *   runFleet({ goal, … })           → N parallel agents decomposed from goal
 *   runTripleshot(goal, …)          → 3 stylistic variants + LLM judge
 *   applyBack(worktree, strategy)   → land diff back in parent tree
 *   createWorktree/destroyWorktree  → low-level worktree lifecycle
 *   fleetCommand(argv, opts)        → CLI dispatch for positional `fleet …`
 *   registerFleetSlash(registry)    → wire /fleet /triple /worktrees in REPL
 */

export * from './types.js';
export {
  createWorktree,
  destroyWorktree,
  deleteBranch,
  listWorktrees,
  getRepoRoot,
  getHeadSha,
  slug,
  detachFromCleanup,
} from './worktree.js';
export { applyBack } from './apply-back.js';
export { runFleet, decomposeGoal } from './runner.js';
export { runTripleshot } from './tripleshot.js';
export type { TripleshotConfig } from './tripleshot.js';
export {
  HostClient,
  HostDeniedError,
  HostRemoteRefusedError,
  HostUnreachableError,
  isLoopback,
  ruleForHost,
  validHostIdentity,
  HOST_DENIED_CODE,
  HOST_KEY_UNPINNED_CODE,
  HOST_NOT_LOOPBACK_CODE,
  HOST_REMOTE_NOT_ENABLED_CODE,
  HOST_UNREACHABLE_CODE,
  type HostDispatchResult,
  type HostGrant,
  type HostPolicy,
  type HostPolicyRule,
} from './host-client.js';
export {
  HostSession,
  HostPinStore,
  HostPinError,
  ReplayGuard,
  BoundedQueue,
  CancelledError,
  QueueFullError,
  ReplayRefusedError,
  SessionProtocolError,
  UnreachableError,
  backoffFor,
  displayFingerprint,
  isValidSessionId,
  normalizeFingerprint,
  parseSessionFrame,
  CANCELLED_CODE,
  DEFAULT_RECONNECT,
  PIN_MISMATCH_CODE,
  PIN_REQUIRED_CODE,
  PIN_REVOKED_CODE,
  QUEUE_FULL_CODE,
  REMOTE_NOT_ENABLED_CODE,
  REPLAY_CODE,
  SESSION_INVALID_CODE,
  SESSION_SCHEMA,
  UNREACHABLE_CODE,
  type HostActionEnvelope,
  type HostDuplex,
  type HostFrame,
  type HostPin,
  type HostSessionOptions,
  type PinCheck,
  type ReconnectPolicy,
} from './host-session.js';
export {
  fleetCommand,
  registerFleetSlash,
  openWorktreeByBranch,
  type FleetCommandOptions,
  type SlashOptions,
} from './cli-command.js';
