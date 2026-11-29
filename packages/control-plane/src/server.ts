/** Control plane entrypoint: opens the database and listens on 127.0.0.1:4100. */

import { createServer } from "node:http";
import { loadConfig, type AppConfig } from "./config.ts";
import { Repository } from "./db/repository.ts";
import { createApp } from "./app.ts";
import { EventBus } from "./events/bus.ts";

export interface RunningServer {
  url: string;
  close(): Promise<void>;
}

export async function startServer(config: AppConfig = loadConfig()): Promise<RunningServer> {
  const repo = new Repository(config.dbPath);
  const events = new EventBus();
  const app = createApp({ config, repo, events });
  const server = createServer((req, res) => {
    void app.handle(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });

  const url = `http://${config.host}:${config.port}`;
  process.stdout.write(
    `dirgha control plane listening on ${url} (db: ${config.dbPath}, master key: ${
      config.masterKey ? "configured" : "NOT configured — policy signing will refuse"
    })\n`,
  );

  return {
    url,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      repo.close();
    },
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("server.ts")) {
  const running = await startServer();
  const shutdown = async (): Promise<void> => {
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
