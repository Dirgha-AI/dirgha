/**
 * Deploy-time environment contract for the container image.
 *
 * The control plane already has safe defaults for every value, which is right
 * for a developer checkout. A cloud deployment is different: two values have no
 * safe default, and getting either wrong fails later, on the first request, in
 * a way an operator cannot see from a container log tail:
 *
 *   - `DIRGHA_DB_PATH` must be absolute so SQLite lives on the mounted volume.
 *     A relative default writes the database into the image layer, where it
 *     disappears on the next task replacement.
 *   - `DIRGHA_MASTER_KEY` is what encrypts workspace signing keys. Without it
 *     the first policy-signing request returns `503 master_key_unconfigured`.
 *
 * `DIRGHA_REQUIRE_DEPLOY_ENV=1` turns those two into startup checks. The cloud
 * image bakes the flag in; a local `npm run dev` leaves it unset, so existing
 * behaviour and tests are untouched. A refusal exits with `EX_CONFIG` (78) and
 * one line per bad variable, each naming the variable first.
 */

export interface DeployEnvIssue {
  /** The environment variable to fix. */
  variable: string;
  /** What is wrong and what to do about it. */
  message: string;
}

/** Exit code for a configuration error (sysexits.h `EX_CONFIG`). */
export const EXIT_CONFIG = 78;

export function deployEnvIssues(env: NodeJS.ProcessEnv = process.env): DeployEnvIssue[] {
  if (env.DIRGHA_REQUIRE_DEPLOY_ENV !== "1") return [];

  const issues: DeployEnvIssue[] = [];

  const databaseUrl = env.DIRGHA_DATABASE_URL?.trim();
  if (databaseUrl) {
    if (!/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
      issues.push({
        variable: "DIRGHA_DATABASE_URL",
        message: "must be a postgres:// or postgresql:// connection string",
      });
    }
  } else {
    const dbPath = env.DIRGHA_DB_PATH?.trim();
    if (!dbPath) {
      issues.push({
        variable: "DIRGHA_DB_PATH",
        message: "required: name the SQLite file on the mounted volume, for example /data/dirgha.db",
      });
    } else if (!dbPath.startsWith("/")) {
      issues.push({
        variable: "DIRGHA_DB_PATH",
        message: "must be an absolute path on the mounted volume, for example /data/dirgha.db",
      });
    }
  }

  const masterKey = env.DIRGHA_MASTER_KEY?.trim();
  if (!masterKey) {
    issues.push({
      variable: "DIRGHA_MASTER_KEY",
      message:
        "required: without it workspace signing keys cannot be encrypted and policy signing returns 503 master_key_unconfigured",
    });
  }

  return issues;
}

/** One stderr line per issue, each starting with the variable it names. */
export function formatDeployEnvIssues(issues: DeployEnvIssue[]): string {
  return issues
    .map((issue) => `dirgha-control-plane: configuration error: ${issue.variable}: ${issue.message}`)
    .join("\n");
}
