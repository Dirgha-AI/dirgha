/** Control plane entrypoint: opens the database and listens on 127.0.0.1:4100. */

import { createServer } from "node:http";
import { loadConfig, type AppConfig } from "./config.ts";
import { Repository } from "./db/repository.ts";
import { describeDatabaseTarget } from "./db/postgres/database.ts";
import { createApp } from "./app.ts";
import { createStepUpProofVerifier } from "./auth/webauthn.ts";
import { EventBus } from "./events/bus.ts";
import { deployEnvIssues, formatDeployEnvIssues, EXIT_CONFIG } from "./deploy/env.ts";
import { startBillingReconciliationScheduler } from "./billing/scheduler.ts";
import { startAutomationScheduler } from "./automations/store.ts";
import { startRetentionScheduler } from "./retention/service.ts";
import { startSiemScheduler } from "./siem/exporter.ts";
import { withResolvedMasterKey } from "./kms/master-key.ts";

export interface RunningServer {
  url: string;
  close(): Promise<void>;
}

export async function startServer(initialConfig: AppConfig = loadConfig()): Promise<RunningServer> {
  // With KMS configured the master key is unwrapped through the KMS here; a
  // KMS failure throws and the process refuses to start (fail closed).
  const config = await withResolvedMasterKey(initialConfig);
  const repo = new Repository(config.databaseUrl || config.dbPath);
  const events = new EventBus();
  // With WebAuthn enabled a `webauthn` proof is verified by the in-tree
  // assertion verifier and `totp` keeps the built-in RFC 6238 check; without
  // the flag nothing is injected and the decision path is unchanged.
  const app = createApp({
    config,
    repo,
    events,
    stepUpVerifier: config.webauthnStepUp?.enabled ? createStepUpProofVerifier({ repo, config }) : undefined,
  });
  const server = createServer((req, res) => {
    app.handle(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[control-plane] unhandled request error: ${message}\n`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: { code: "internal_error", message: "Internal server error" } }));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });

  const url = `http://${config.host}:${config.port}`;
  // Periodic Razorpay subscription reconciliation (T-309): started only when
  // explicitly enabled in config, stopped on close. Off by default.
  const reconciliation = startBillingReconciliationScheduler(app.ctx);
  // Due-run sweep for workspace automations; env-gated (DIRGHA_AUTOMATIONS_ENABLED=1),
  // unref'd, and stopped on close.
  const automations = startAutomationScheduler(app.ctx);
  // Automatic retention sweep for expired approvals, rotated audit exports and
  // closed rate-limit windows. Off when DIRGHA_RETENTION_INTERVAL_MS=0.
  const retention = startRetentionScheduler(app.ctx);
  // SIEM export flush for every enabled workspace sink. Off when
  // DIRGHA_SIEM_INTERVAL_MS=0; manual flush routes still work.
  const siem = startSiemScheduler(app.ctx);
  const masterKeyLabel = !config.masterKey
    ? "NOT configured - policy signing will refuse"
    : config.masterKeySource === "kms"
      ? "configured (KMS envelope)"
      : config.masterKeySource === "env"
        ? config.kms
          ? "configured (plaintext env; KMS configured but unwrapped)"
          : "configured"
        : config.kms
          ? "configured (KMS envelope)"
          : "configured";
  process.stdout.write(
    `dirgha control plane listening on ${url} (db: ${
      config.databaseUrl ? `postgres ${describeDatabaseTarget(config.databaseUrl)}` : config.dbPath
    }, master key: ${masterKeyLabel}, billing reconciliation: ${
      reconciliation ? `every ${reconciliation.intervalMs}ms` : "off"
    }, automations: ${automations ? `every ${automations.intervalMs}ms` : "off"}, siem: ${
      siem ? `every ${siem.intervalMs}ms` : "off"
    })\n`,
  );

  return {
    url,
    async close() {
      automations?.stop();
      retention?.stop();
      await siem?.stop();
      reconciliation?.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      repo.close();
    },
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("server.ts")) {
  // Configuration is resolved before anything opens a socket. A bad value is a
  // named startup refusal, never a crash on the first request.
  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`dirgha-control-plane: configuration error: ${message}\n`);
    process.exit(EXIT_CONFIG);
  }

  const deployIssues = deployEnvIssues();
  if (deployIssues.length > 0) {
    process.stderr.write(`${formatDeployEnvIssues(deployIssues)}\n`);
    process.exit(EXIT_CONFIG);
  }

  let running: RunningServer;
  try {
    running = await startServer(config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`dirgha-control-plane: startup error: ${message}\n`);
    process.exit(EXIT_CONFIG);
  }
  const shutdown = async (): Promise<void> => {
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
