/**
 * Subcommand barrel — LAZY by design (T-395, G10 fix #1).
 *
 * This module used to statically import all 46 subcommand modules, so any
 * invocation that touched the barrel (typo detection on every verb, every
 * generic dispatch, `--version` with a verb) paid to resolve and load the
 * agent loop, provider SDKs, the MCP client graph, and every other verb's
 * module — CPU profile: ~111 ms of `node:path` module-resolution work
 * before user code ran.
 *
 * Now this file holds only a lightweight manifest: verb name, aliases, and
 * a dynamic-import loader per verb. Importing this module loads NO
 * subcommand module. `main.ts` uses `suggestCommand` (manifest-only, sync)
 * for typo detection and `loadSubcommand(verb)` to load exactly one module
 * for dispatch. `loadAllSubcommands()` exists for tests/callers that truly
 * need the full list; nothing on the startup path calls it.
 *
 * Trade-off: the manifest duplicates each module's `name`/`aliases`. A
 * drift-guard test (`__tests__/lazy-manifest.test.ts`) loads every module
 * and asserts manifest name/aliases match the exported subcommand, so a
 * rename that forgets the manifest fails CI instead of silently breaking
 * typo suggestions or dispatch.
 *
 * Do NOT add static imports of subcommand modules back to this file — that
 * reintroduces the startup cost this refactor removed.
 */
export interface SubcommandCtx {
  cwd: string;
  /** Offline/integration injectable model factory; production dispatch uses
   * the normal ProviderRegistry when this is omitted. */
  providerFactory?: (model: string) => import("../../kernel/types.js").Provider;
  /** Injectable stdin for tests; production dispatch reads process.stdin. */
  stdin?: NodeJS.ReadableStream;
}

export interface Subcommand {
  name: string;
  aliases?: string[];
  description: string;
  run(argv: string[], ctx: SubcommandCtx): Promise<number>;
}

/** Metadata + loader for one verb. Loading is deferred until `load()`. */
export interface SubcommandManifestEntry {
  name: string;
  aliases?: string[];
  load(): Promise<Subcommand>;
}

const entry = (
  name: string,
  load: () => Promise<Subcommand>,
  aliases?: string[],
): SubcommandManifestEntry =>
  aliases ? { name, aliases, load } : { name, load };

/**
 * Verb manifest in the historical `subcommands` array order. Keep in sync
 * with each module's exported `name`/`aliases` (drift-guard test enforces).
 */
export const SUBCOMMAND_MANIFEST: readonly SubcommandManifestEntry[] = [
  entry("doctor", async () => (await import("./doctor.js")).doctorSubcommand),
  entry("login", async () => (await import("./login.js")).loginSubcommand),
  entry("logout", async () => (await import("./logout.js")).logoutSubcommand),
  entry("setup", async () => (await import("./setup.js")).setupSubcommand),
  entry("completion", async () => (await import("./completion.js")).completionSubcommand),
  entry("audit", async () => (await import("./audit.js")).auditSubcommand),
  entry("stats", async () => (await import("./stats.js")).statsSubcommand),
  entry("status", async () => (await import("./status.js")).statusSubcommand),
  entry("init", async () => (await import("./init.js")).initSubcommand),
  entry("keys", async () => (await import("./keys.js")).keysSubcommand),
  entry("identity", async () => (await import("./identity.js")).identitySubcommand),
  entry("models", async () => (await import("./models.js")).modelsSubcommand),
  entry("memory", async () => (await import("./memory.js")).memorySubcommand),
  entry("ledger", async () => (await import("./ledger.js")).ledgerSubcommand),
  entry("cost", async () => (await import("./cost.js")).costSubcommand),
  entry("spend", async () => (await import("./spend.js")).spendSubcommand),
  entry("scaffold", async () => (await import("./scaffold.js")).scaffoldSubcommand),
  entry("telemetry", async () => (await import("./telemetry.js")).telemetrySubcommand),
  entry("undo", async () => (await import("./undo.js")).undoSubcommand),
  entry("update", async () => (await import("./update.js")).updateSubcommand),
  entry("upgrade", async () => (await import("./update.js")).upgradeSubcommand),
  entry("uninstall", async () => (await import("./update.js")).uninstallSubcommand),
  entry("audit-codebase", async () => (await import("./audit-codebase.js")).auditCodebaseSubcommand),
  entry("kb", async () => (await import("./kb.js")).kbSubcommand),
  entry("wiki", async () => (await import("./wiki.js")).wikiSubcommand),
  entry("knowledge", async () => (await import("./knowledge.js")).knowledgeSubcommand),
  entry("rules", async () => (await import("./rules.js")).rulesSubcommand),
  entry("tools", async () => (await import("./tools.js")).toolsSubcommand),
  entry("skills", async () => (await import("./skills.js")).skillsSubcommand),
  entry("verify", async () => (await import("./verify.js")).verifySubcommand),
  entry("formal", async () => (await import("./formal.js")).formalSubcommand),
  entry("chat", async () => (await import("./chat.js")).chatSubcommand),
  entry("ask", async () => (await import("./ask.js")).askSubcommand),
  entry("run", async () => (await import("./run.js")).runSubcommand),
  entry("shell", async () => (await import("./shell.js")).shellSubcommand, ["pty"]),
  entry("compact", async () => (await import("./compact.js")).compactSubcommand),
  entry("export-session", async () => (await import("./export-session.js")).exportSessionSubcommand, ["export"]),
  entry("import-session", async () => (await import("./import-session.js")).importSessionSubcommand, ["import"]),
  entry("sessions", async () => (await import("./sessions.js")).sessionsSubcommand),
  entry("resume", async () => (await import("./resume.js")).resumeSubcommand),
  entry("hardware", async () => (await import("./hardware.js")).hardwareSubcommand, ["sysinfo", "system"]),
  entry("web", async () => (await import("./web.js")).webSubcommand),
  entry("state", async () => (await import("./state.js")).stateSubcommand),
  entry("history", async () => (await import("./history.js")).historySubcommand, ["h"]),
  entry("hunks", async () => (await import("./hunks.js")).hunksSubcommand, ["hunk"]),
  entry("ping", async () => (await import("./ping.js")).pingSubcommand),
  entry("voice", async () => (await import("./voice.js")).voiceSubcommand),
  entry("register", async () => (await import("./register.js")).registerSubcommand, ["reg"]),
  entry("node", async () => (await import("./node.js")).nodeSubcommand),
  entry("gpu", async () => (await import("./gpu.js")).gpuSubcommand, ["gpus"]),
  entry("kiln", async () => (await import("./kiln.js")).kilnSubcommand),
  entry("serve", async () => (await import("./serve.js")).serveSubcommand),
  entry("scan", async () => (await import("./scan.js")).scanSubcommand, ["arniko"]),
  entry("policy", async () => (await import("./policy.js")).policySubcommand, ["lokahi"]),
  entry("approvals", async () => (await import("./approvals.js")).approvalsSubcommand),
  entry("guard", async () => (await import("./guard.js")).guardSubcommand),
  entry("redteam", async () => (await import("./redteam.js")).redteamSubcommand),
  entry("demo", async () => (await import("./demo.js")).demoSubcommand),
  entry("teleop", async () => (await import("./teleop.js")).teleopSubcommand),
  entry("robot", async () => (await import("./robot.js")).robotSubcommand),
  entry("robotics", async () => (await import("./robotics.js")).roboticsSubcommand),
  entry("desktop", async () => (await import("./desktop.js")).desktopSubcommand, ["ui", "workbench"]),
  entry("science", async () => (await import("./science.js")).scienceSubcommand, ["sci"]),
  entry("lab", async () => (await import("./lab.js")).labSubcommand, ["wetlab"]),
  entry("cluster", async () => (await import("./cluster.js")).clusterSubcommand, ["cl", "swarm-infer"]),
  entry("integrations", async () => (await import("./integrations.js")).integrationsSubcommand),
  entry("agent", async () => (await import("./agent.js")).agentSubcommand),
  entry("agents", async () => (await import("./agents.js")).agentsSubcommand),
  entry("stack", async () => (await import("./stack.js")).stackSubcommand),
  entry("triage", async () => (await import("./triage.js")).triageSubcommand),
  entry("evidence", async () => (await import("./evidence.js")).evidenceSubcommand),
  entry("receipt", async () => (await import("./receipt.js")).receiptSubcommand),
  entry("receipts", async () => (await import("./receipts.js")).receiptsSubcommand),
  entry("call", async () => (await import("./call.js")).callSubcommand),
  entry("review", async () => (await import("./review.js")).reviewSubcommand),
  entry("jobs", async () => (await import("./jobs.js")).jobsSubcommand),
  entry("wallet", async () => (await import("./wallet.js")).walletSubcommand),
  entry("market", async () => (await import("./market.js")).marketSubcommand),
  entry("eval", async () => (await import("./eval.js")).evalSubcommand),
  entry("optimize", async () => (await import("./optimize.js")).optimizeSubcommand, ["perf"]),
  entry("support", async () => (await import("./support.js")).supportSubcommand),
  entry("avatar", async () => (await import("./avatar.js")).avatarSubcommand),
  entry("team", async () => (await import("./team.js")).teamSubcommand),
  entry("browser-qa", async () => (await import("./browser-qa.js")).browserQaSubcommand),
  entry("release", async () => (await import("./release.js")).releaseSubcommand),
  entry("digest", async () => (await import("./digest.js")).digestSubcommand, ["chief-of-staff"]),
  entry("savvy", async () => (await import("./savvy.js")).savvySubcommand),
  entry("plugin", async () => (await import("./plugin.js")).pluginSubcommand),
  entry("mcp", async () => (await import("./mcp.js")).mcpSubcommand),
  entry("acp", async () => (await import("./acp.js")).acpSubcommand),
  entry("computer", async () => (await import("./computer.js")).computerSubcommand),
  entry("pr", async () => (await import("./pr.js")).prSubcommand),
  entry("hooks", async () => (await import("./hooks.js")).hooksSubcommand),
  entry("work", async () => (await import("./work.js")).workSubcommand),
  entry("db", async () => (await import("./db.js")).dbSubcommand),
  entry("swarm", async () => (await import("./swarm.js")).swarmSubcommand),
  entry("merge", async () => (await import("./merge.js")).mergeSubcommand),
  entry("loop", async () => (await import("./loop.js")).loopSubcommand),
  entry("automations", async () => (await import("./automations.js")).automationsSubcommand),

  entry("codemap", async () => (await import("./codemap.js")).codemapSubcommand, ["repomap"]),
  entry("linear-agent", async () => (await import("./linear-agent.js")).linearAgentSubcommand),
  entry("linear-code", async () => (await import("./linear-code.js")).linearCodeSubcommand),
  entry("lsp", async () => (await import("./lsp.js")).lspSubcommand),
  entry("prompt", async () => (await import("./prompt.js")).promptSubcommand, ["prompts"]),
  entry("modules", async () => (await import("./modules.js")).modulesSubcommand, ["module"]),
  entry("monitor", async () => (await import("./monitor.js")).monitorSubcommand),
  entry("deploy", async () => (await import("./deploy.js")).deploySubcommand),
  entry("comments", async () => (await import("./comments.js")).commentsSubcommand),
  entry("server", async () => (await import("./server.js")).serverSubcommand),
  entry("attach", async () => (await import("./server.js")).attachSubcommand),
];

/** Sync manifest lookup by name or alias. Loads no subcommand module. */
export function findSubcommandManifest(
  verb: string,
): SubcommandManifestEntry | undefined {
  return SUBCOMMAND_MANIFEST.find(
    (e) => e.name === verb || (e.aliases ?? []).includes(verb),
  );
}

export function isKnownVerb(verb: string): boolean {
  return findSubcommandManifest(verb) !== undefined || TOP_LEVEL_VERBS.includes(verb);
}

/**
 * Load exactly one subcommand module by verb (name or alias). Returns
 * undefined without loading anything when the verb is unknown — the common
 * typo/help paths stay cheap. ESM caching makes repeat loads free.
 */
export async function loadSubcommand(
  verb: string,
): Promise<Subcommand | undefined> {
  const manifestEntry = findSubcommandManifest(verb);
  if (!manifestEntry) return undefined;
  return manifestEntry.load();
}

/**
 * Load every subcommand module. For tests and any caller that genuinely
 * needs the full registry — never call this on the CLI startup path.
 */
export async function loadAllSubcommands(): Promise<Subcommand[]> {
  return Promise.all(SUBCOMMAND_MANIFEST.map((e) => e.load()));
}

/**
 * Async replacement for the former synchronous `findSubcommand`. Kept under
 * the old name so existing callers fail loudly at the type level (missing
 * `await`) instead of silently receiving a manifest entry with no `run`.
 */
export const findSubcommand = loadSubcommand;

// Verbs dispatched directly in main.ts / the launcher before loadSubcommand.
const TOP_LEVEL_VERBS = [
  'login',
  'logout',
  'setup',
  'auth',
  'fleet',
  'orchestra',
  'submit-paper',
  'help',
  'version',
  'gateway',
  'proxy',
  'connect',
];

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, (_i, i) =>
    Array.from({ length: n + 1 }, (_j, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i-1] === b[j-1]
        ? dp[i-1][j-1]
        : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
  return dp[m][n];
}

/**
 * Returns the closest known command name if the given verb is an unrecognised
 * typo: edit distance ≤ 1 for short words, ≤ 2 for words of 5+ characters (so
 * a transposition like `udpate` still suggests `update`, while short prompts
 * such as `test` or `hi` are not "corrected" into `cost` or `kb`). The pool
 * holds canonical names and top-level verbs only — never hidden aliases.
 * Returns undefined if the verb is an exact match (caller handles it) or
 * nothing is close enough.
 *
 * Manifest-only (T-395): this runs on EVERY invocation with a verb, before
 * dispatch, so it must not load any subcommand module. The candidate pool is
 * manifest names/aliases + TOP_LEVEL_VERBS — identical to the pre-refactor
 * pool built from loaded subcommand objects.
 */
export function suggestCommand(verb: string): string | undefined {
  // Exact match — caller dispatches normally, no suggestion needed.
  if (findSubcommandManifest(verb)) return undefined;
  if (TOP_LEVEL_VERBS.includes(verb)) return undefined;

  // Candidate pool: canonical subcommand names + top-level verbs only.
  // Hidden/short aliases (`h`, `ui`, `cl`, …) are excluded so a stray word
  // like `hi` or `fix` is not "corrected" into an alias the user never typed.
  const candidates: string[] = [
    ...TOP_LEVEL_VERBS,
    ...SUBCOMMAND_MANIFEST.map(e => e.name),
  ];

  let best: string | undefined;
  let bestDist = Infinity;
  for (const candidate of candidates) {
    const d = levenshtein(verb, candidate);
    if (d < bestDist) {
      bestDist = d;
      best = candidate;
    }
  }

  const maxDistance = verb.length >= 5 ? 2 : 1;
  return bestDist <= maxDistance ? best : undefined;
}
