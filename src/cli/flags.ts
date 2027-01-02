/**
 * Flag parser. Minimal but strict: supports --long, -s short flags,
 * --key=value and --key value.
 *
 * Boolean flags (BOOLEAN_FLAGS) never consume the next argv token. This
 * matters for `dirgha --json "prompt"` — without the allowlist, "prompt"
 * would be treated as the value of --json and the actual prompt would
 * be lost.
 *
 * Value flags (VALUE_FLAGS / VALUE_SHORT_FLAGS) consume the next
 * non-dash token, as they always have. Every other flag is UNKNOWN: it
 * is recorded in `unknownFlags`, set to `true`, and — critically — does
 * NOT consume the following token, so a typo'd `--modle prompt` leaves
 * the prompt intact for the caller to reject or warn about instead of
 * silently swallowing it as a flag value. `--name=value` always works,
 * known or not. The lists below were enumerated from actual
 * `flags.<name>` / `flags["<name>"]` reads across src/cli (2026-12-16);
 * add a flag here when a subcommand starts reading it as a string.
 * Flags for the SANC-309 work/PR/merge/agent stack are registered together
 * so the stacked branches do not conflict in this file.
 */

export interface ParsedFlags {
  flags: Record<string, string | boolean>;
  positionals: string[];
  /** Unknown non-equals flags, in argv order (equals-form legacy compatibility). */
  unknownFlags: string[];
  /** Unknown `--key=value` options, reserved for top-level diagnostics. */
  unknownEqualsFlags: string[];
  /** Repeatable value flags (for example `--add-dir`), in argv order. */
  multi: Record<string, string[]>;
  /** Value flags given with no value, in argv order (dashes stripped). */
  missingValueFlags: string[];
}

/** Value flags that may be repeated; each occurrence is kept in `multi`. */
const MULTI_VALUE_FLAGS = new Set<string>(["add-dir", "file"]);

/** Short aliases for repeatable value flags (e.g. `-f path` = `--file path`). */
const MULTI_SHORT_FLAGS: Record<string, string> = { f: "file" };

const BOOLEAN_FLAGS = new Set<string>([
  "json",
  "print",
  "help",
  "h",
  "version",
  "V",
  "force",
  "verbose",
  "yolo",
  "lokahi",
  "no-lokahi",
  "arniko",
  "no-arniko",
  "no-gpu",
  "sarif",
  "all",
  // Sandbox network opt-in/out are switches, not value carriers: without
  // this entry `--sandbox-allow-network "prompt"` would swallow the
  // prompt as the flag's value. (--sandbox itself takes a value.)
  "sandbox-allow-network",
  "sandbox-deny-network",
  // Enumerated 2026-12-16: read with `=== true` checks, never as strings.
  "dry-run",
  // Top-level launcher: resume the most recently updated session.
  "continue",
  // `dirgha run -i/--interactive` split-footer mode.
  "interactive",
  "i",
  "require-revocation-list",
  "open-pr",
  "keep-pack",
  // Accessibility switches: plain/screen-reader output is a boolean.
  "plain",
  // Onboarding / safe-mode switches (C11).
  "clean",
  "offline",
  "fixture",
  "keep-worktree",
  "apply",
  // PR loop switches: posting, formal review decisions and pre-approval.
  "post",
  "inline",
  "request-changes",
  "yes",
  "no-post",
  "no-replay",
  // Work board / agent switches (SANC-373).
  "tui",
  "pick",
  "remove",
  "keep-open",
  "no-branch",
  "no-color",
  // Work GitHub sync (SANC-681 D2/D3): pull issues instead of syncing a PR.
  "issues",
  // Work decisions (SANC-681 A10): publish the signed decision log as a Linear document.
  "sync-doc",
  "clear-cycle",
  "clear-parent",
  "clear-estimate",
  // PR review security pass switches.
  "security",
  "security-external",
  // Merge gate observe mode (G3).
  "observe",
  // Opt-in local span export (off by default).
  "otel",
  "lsp",
  "no-lsp",
  "animations",
  "no-animations",
  "debug-timing",
  "thinking",
  "print-logs",
  // Guard receipt opt-out (on by default when an identity key exists).
  "no-receipts",
  "no-self-test",
  // Headless MCP opt-out: `ask`/`run` load configured MCP servers by default.
  "no-mcp",
  // dirgha models route: restrict to providers whose key is set.
  "configured-only",
  "active",
  "user",
  "verify",
  // dirgha deploy: plan/render switches (never apply).
  "render",
  "terraform-plan",
  "list-targets",
  "existing-namespace",
]);

/**
 * Long flags callers read as strings (`flags.model`, `flags["max-turns"]`,
 * ...). Only these consume the following token when written without `=`.
 */
const VALUE_FLAGS = new Set<string>([
  "log-level",
  // dirgha serve: pinned benchmark config file, receipt input path.
  "config",
  "in",
  // dirgha db migrate sqlite→postgres: source store and target connection.
  "sqlite",
  "postgres-url",
  // dirgha swarm: DAG control-plane state, run options and verify target.
  "state-dir",
  "root",
  "adapter",
  "workers",
  "workdir",
  "ttl-s",
  "timeout-s",
  "dir",
  // dirgha automations: schedule, timezone and overlap/missed policies.
  "schedule",
  "timezone",
  "overlap",
  "missed",
  "max-retries",
  "prompt",
  "command-file",
  "payload-file",

  // dirgha pr route/train: changed files, author, owner map, rules and plan.
  "files",
  "author",
  "owners",
  "rules",

  // dirgha work submit: optional explicit PR URL evidence.
  "pr-url",
  // dirgha pr review: finding triage transitions and external findings import (G3).
  "triage",
  "import",
  // dirgha work metrics: reporting window start (ISO date).
  "since",
  // dirgha work decisions: Linear document title and explicit document id.
  "doc-title",
  "doc-id",
  // dirgha work sync: issue sync direction and PR base-branch status rules.
  "direction",
  "rule",
  // dirgha robot: dataset/episode input, the sidecar interpreter, a named task
  // and the licence-checked model registry.
  "dataset",
  "episode",
  "robot",
  "mjcf-path",
  "model-path",
  "task",
  "tasks-dir",
  "models-dir",
  "licence",
  "source",
  "python",
  "package",
  "expect-dof",
  "expect-horizon",
  "public-key",
  "accept",
  "approval",
  "audit-file",
  "chromium",
  "decision",
  "note",
  "repo",
  "url",
  // Linear Agent Signals (C11).
  "signal",
  "options",
  "parameter",
  "result",
  "burst-window-ms",
  "proposal",
  "rules-file",
  "receipts",
  "worktree-root",
  "accept-timeout",
  "action",
  "actor",
  "agent",
  "amount",
  "api-base",
  "approval",
  "approval-file",
  "approver",
  "artifact",
  "annotations",
  "body",
  "pr",
  "title",
  "audit-dir",
  "kind",
  "requester",
  "requester-kind",
  "risk",
  "summary",
  "target",
  "action",
  "idempotency-key",
  "step-up",
  "diff-ref",
  "context-ref",
  "decider",
  "url",
  "status",
  "ask-timeout",
  "base",
  "branch",
  "issue-file",
  "budget-usd",
  "bundle-id",
  "color",
  "cwd",
  "compliance",
  "concurrency",
  "days",
  "diff",
  "email",
  "event",
  "endpoint",
  "expected-count",
  "expected-head",
  "explain",
  "file",
  "from",
  "gate",
  "from-ahimsa",
  "gateway",
  "home",
  "host",
  "id",
  "input",
  "issuer",
  "jurisdiction",
  "jurisdictions",
  "key",
  "key-id",
  "signing-key",
  "nonce",
  "entry",
  "log",
  "lokahi-mode",
  "head",
  "manifest-path",
  "md",
  "max-attempts",
  "max-findings",
  "max-bytes",
  "interval-ms",
  "max-cost-usd",
  "max-identical-content-repeats",
  "max-identical-errors",
  "max-identical-refusals",
  "max-no-progress-turns",
  "max-price",
  "max-repeated-tool-calls",
  "max-sandbox-calls",
  "max-sandbox-ms",
  "max-tokens",
  "max-tool-calls",
  "max-turns",
  "replay-limit",
  "max-turns-without-progress",
  "message",
  "mode",
  "model",
  "bug-finder",
  "name",
  "note",
  "org",
  "out",
  "corpus",
  "baseline",
  "at",
  "output-format",
  "format",
  "path",
  "payload",
  "policy",
  "policy-version",
  "port",
  "preset",
  "profile",
  "provider",
  "provider-timeout-ms",
  "max-wall-clock-ms",
  "json-schema",
  "input-format",
  "pubkey",
  "reason",
  // dirgha run: reasoning effort for thinking models.
  "reasoning",
  "release-version",
  "repo",
  "report-key",
  "residency",
  "resume",
  "retries",
  "revoke",
  "sandbox",
  "scanners",
  "session",
  "skill",
  "step",
  "system",
  "target",
  "temperature",
  "theme",
  "timeout-ms",
  "token",
  "username",
  "password",
  "attach",
  "tool",
  "avatar",
  "role",
  "trajectories",
  "trust-store",
  "ttl",
  "vram",
  "wait",
  "workspace",
  // dirgha eval bench: suite selection, task limit, sandbox placement and the
  // SWE-bench test command / clone cache.
  "limit",
  "repo-cache",
  "sandbox-parent",
  "suite",
  "task-timeout-ms",
  "test-command",
  // dirgha models route: budget, capability needs, price caps and rank limit.
  "budget",
  "max-input-price",
  "max-output-price",
  "needs",
  "pr",
  "criteria",
  "receipt",
  "receipt-out",
  "proposer",
  "approve",
  "work-item",
  "secret-env",
  "title",
  "description",
  "team",
  "project",
  "label",
  "priority",
  "query",
  "search",
  "assignee",
  "cycle",
  "parent",
  "estimate",
  "sort",
  "order",
  "start",
  "end",
  "target-date",
  "lead",
  "command",
  "add-label",
  "remove-label",
  "comment",
  "to",
  "type",
  "view",
  "ref",
  "plan",
  "rationale",
  "evidence",
  "owner",
  "reviewer",
  "checks",
  "findings",
  "policy-file",
  "changelog",
  "decision-file",
  "webhook-secret",
  "linear-key",
  "base-url",
  "api-key",
  "findings-file",
  "review",
  "dossier",
  "decision-out",
  "merge",
  "cost-usd",
  "head-sha",
  "as-agent",
  "reviewer-kind",
  // dirgha work transition/review/history: workflow state-machine inputs.
  "event",
  "actor-kind",
  "verdict",
  "run-id",
  "dag-node",
  "dag-run",
  "artifact-sha256",
  // dirgha work transition: signed pr.merge.decision receipt for the merge guard.
  "merge-decision",

  "proposals",
  "policy-reason",
  "required-approvals",
  "command",
  "body",
  "signature",
  "now",
  "timestamp",
  "reason-code",
  "proposed-action",
  "action-id",
  "item",
  "interval",
  "max-parallel",
  "max-ticks",
  "board",
  "worker",
  "workflow",
  // dirgha kiln: recipe/offer/harness inputs, licence record and live trainer.
  "recipe",
  "offer",
  "partner-id",
  "partner-public-key",
  "harness-run",
  "price-ceiling",
  "licences",
  "output-dir",
  "trainer-script",
  // dirgha kiln loop: dataset registry, sealed eval, serving policy, endpoint.
  "store",
  "eval",
  "manifest",
  "baseline-predictions",
  "candidate-predictions",
  "gate-file",
  "run-receipt",
  "run-public-key",
  "eval-report",
  "map",
  "predictor",
  "deploy-receipt",
  "receipt-out",
  "provider-id",
  "price",
  "terms-url",
  // dirgha linear-agent: OAuth actor=app and proactive session creation.
  "client-id",
  "redirect-uri",
  "scopes",
  "state",
  "client-secret-env",
  "code",
  "expected-state",
  "issue",
  "region",
  // dirgha deploy: target request fields.
  "cluster-name",
  "namespace",
  "image-digest",
  "master-key-env",
  "master-key-secret",
  "project-id",
  "subscription-id",
]);
/**
 * Single-letter flags callers read as strings (-m model, -t temperature,
 * -s system, -a accept alias in verify).
 */
const VALUE_SHORT_FLAGS = new Set<string>(["a", "m", "t", "s", "u", "p"]);

/**
 * Value flags whose bare spelling is a meaningful switch (`pr review --step`,
 * `agent inbox --wait` = 30s, `pr review --approve`). A missing value stays
 * `true` for these instead of being reported in `missingValueFlags`.
 * `--sandbox` and `--theme` validate their own bare form in src/cli/main.ts.
 */
const OPTIONAL_VALUE_FLAGS = new Set<string>([
  "approve",
  "import",
  "step",
  "branch",
  "base",
  "color",
  "wait",
  "receipts",
  "sandbox",
  "theme",
]);

/**
 * Additional flag classifications for one command invocation. These are
 * additive: command-local options cannot disable or rewrite shared defaults.
 */
export interface ParseFlagOptions {
  booleanFlags?: ReadonlySet<string>;
  valueFlags?: ReadonlySet<string>;
  shortValueFlags?: ReadonlySet<string>;
}

/** Whether a raw option takes a separate value under parseFlags semantics. */
export function isValueFlagToken(arg: string, options: ParseFlagOptions = {}): boolean {
  if (arg.startsWith("--") && !arg.includes("=")) {
    const key = arg.slice(2);
    return VALUE_FLAGS.has(key) || options.valueFlags?.has(key) === true;
  }
  if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
    const key = arg.slice(1);
    return VALUE_SHORT_FLAGS.has(key) || options.shortValueFlags?.has(key) === true;
  }
  return false;
}

export function parseFlags(argv: readonly string[], options: ParseFlagOptions = {}): ParsedFlags {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  const unknownFlags: string[] = [];
  const unknownEqualsFlags: string[] = [];
  const multi: Record<string, string[]> = {};
  const missingValueFlags: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        const key = arg.slice(2, eq);
        flags[key] = arg.slice(eq + 1);
        if (
          !BOOLEAN_FLAGS.has(key) &&
          !VALUE_FLAGS.has(key) &&
          !options.booleanFlags?.has(key) &&
          !options.valueFlags?.has(key)
        ) {
          unknownEqualsFlags.push(key);
        }
        if (MULTI_VALUE_FLAGS.has(key)) {
          multi[key] = [...(multi[key] ?? []), arg.slice(eq + 1)];
        }
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key) || options.booleanFlags?.has(key) === true) {
          flags[key] = true;
          continue;
        }
        if (MULTI_VALUE_FLAGS.has(key)) {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith("-")) {
            multi[key] = [...(multi[key] ?? []), next];
            flags[key] = next;
            i++;
          } else {
            flags[key] = true;
          }
          continue;
        }
        if (VALUE_FLAGS.has(key) || options.valueFlags?.has(key) === true) {
          const next = argv[i + 1];
          if (next !== undefined && (!next.startsWith("-") || next === "-")) {
            flags[key] = next;
            i++;
          } else {
            flags[key] = true;
            if (!OPTIONAL_VALUE_FLAGS.has(key)) missingValueFlags.push(key);
          }
          continue;
        }
        // Unknown flag: record it, never eat the next token. The token
        // after a typo'd flag is usually the prompt the user meant to send.
        flags[key] = true;
        unknownFlags.push(key);
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      const key = arg.slice(1);
      const multiKey = MULTI_SHORT_FLAGS[key];
      if (multiKey) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          multi[multiKey] = [...(multi[multiKey] ?? []), next];
          flags[multiKey] = next;
          i++;
        } else {
          flags[multiKey] = true;
          missingValueFlags.push(key);
        }
        continue;
      }
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      if (VALUE_SHORT_FLAGS.has(key) || options.shortValueFlags?.has(key) === true) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
          missingValueFlags.push(key);
        }
        continue;
      }
      flags[key] = true;
      unknownFlags.push(key);
    } else {
      positionals.push(arg);
    }
  }

  return { flags, positionals, unknownFlags, unknownEqualsFlags, multi, missingValueFlags };
}
