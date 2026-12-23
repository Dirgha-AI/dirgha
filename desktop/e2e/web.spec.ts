import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { harnessEnv } from "./harnessEnv";

const desktopRoot = process.cwd();
const repoRoot = resolve(desktopRoot, "..");
const DIST = join(desktopRoot, "dist");
const REPLY = "DETERMINISTIC-LOCAL-REPLY-4242";
const live = harnessEnv("DIRGHA_WEB_LIVE") === "1";
const installedRuntime = harnessEnv("DIRGHA_WEB_PACKAGE_DIR");
const standaloneBinary = harnessEnv("DIRGHA_WEB_BINARY");

type Instance = { instance_id: string; port: number; token: string };

function freePort(server: Server): number {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Local provider did not bind a TCP port");
  }
  return address.port;
}

function startProvider(): Promise<{ server: Server; port: number; calls: string[] }> {
  const calls: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      calls.push(`${request.method} ${request.url}`);
      if (request.method === "GET" && request.url?.endsWith("/models")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "deterministic-local",
                object: "model",
                created: 0,
                owned_by: "local",
              },
            ],
          }),
        );
        return;
      }
      if (
        request.method !== "POST" ||
        !request.url?.endsWith("/chat/completions")
      ) {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const completion = {
        id: "chatcmpl-local",
        object: "chat.completion",
        created: 1,
        model: "deterministic-local",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: REPLY },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      };
      if (!body.stream) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(completion));
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const chunk = (delta: Record<string, unknown>, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-local",
          object: "chat.completion.chunk",
          created: 1,
          model: "deterministic-local",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      response.write(chunk({ role: "assistant", content: REPLY }, null));
      response.write(chunk({}, "stop"));
      response.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-local",
          object: "chat.completion.chunk",
          created: 1,
          model: "deterministic-local",
          choices: [],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    });
  });
  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () =>
      resolveStart({ server, port: freePort(server), calls }),
    );
  });
}

async function waitForInstance(dir: string, service: ChildProcess): Promise<Instance> {
  const instancePath = join(dir, "instance.json");
  const tokenPath = join(dir, "token");
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (service.exitCode !== null) {
      throw new Error(`App server exited early with code ${service.exitCode}`);
    }
    if (existsSync(instancePath) && existsSync(tokenPath)) {
      const record = JSON.parse(readFileSync(instancePath, "utf8"));
      if (record.port && record.instance_id) {
        return {
          instance_id: record.instance_id,
          port: record.port,
          token: readFileSync(tokenPath, "utf8").trim(),
        };
      }
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("App server did not publish its instance record in 30s");
}

async function controlRpc<T>(
  instance: Instance,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${instance.port}/control/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${instance.token}`,
      "X-DeepCode-Instance": instance.instance_id,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await response.json()) as {
    result?: T;
    error?: { message?: string };
  };
  if (!response.ok || body.error) {
    throw new Error(`${method} failed: ${JSON.stringify(body)}`);
  }
  return body.result as T;
}

test("real app server: launch, session, message and deterministic reply", async ({
  page,
}) => {
  test.setTimeout(120000);
  expect(
    existsSync(DIST),
    "desktop/dist is missing; run `npm run build:web` in desktop/ first",
  ).toBe(true);

  const root = mkdtempSync(join(tmpdir(), "dirgha-web-e2e-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const db = join(root, "state.sqlite3");
  const serviceDir = join(db + ".service");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "README.md"), "# web e2e workspace\n");
  const runtimeRoot = installedRuntime ?? join(root, "runtime");
  if (!installedRuntime) {
    cpSync(join(repoRoot, "app_server"), join(runtimeRoot, "app_server"), {
      recursive: true,
      filter: (source) =>
        !source.split(/[\\/]/).includes("__pycache__") &&
        !source.endsWith("web_assets"),
    });
    cpSync(
      DIST,
      join(runtimeRoot, "app_server", "_upstream", "app_server", "web_assets"),
      { recursive: true },
    );
  }

  const provider = live ? null : await startProvider();
  if (provider) {
    writeFileSync(
      join(home, "deepcode_config.json"),
      JSON.stringify({
        agents: {
          defaults: {
            connection: "local-deterministic",
            provider: "auto",
            model: "deterministic-local",
          },
        },
        providers: {
          profiles: {
            "local-deterministic": {
              label: "Deterministic local",
              template: "custom",
              protocol: "openai_chat",
              auth: "none",
              apiBase: `http://127.0.0.1:${provider.port}/v1`,
              modelCatalog: "manual",
              manualModels: ["deterministic-local"],
              enabled: true,
            },
          },
        },
      }),
    );
  }

  const python = harnessEnv("DIRGHA_TEST_PYTHON") ?? "python3";
  const serviceArgs = ["--serve", "--database", db, "--port", "0"];
  const service = spawn(
    standaloneBinary ?? python,
    standaloneBinary ? serviceArgs : ["-m", "app_server", ...serviceArgs],
    {
      cwd: runtimeRoot,
      env: {
        ...process.env,
        DEEPCODE_HOME: home,
        PYTHONPATH: runtimeRoot,
      },
      stdio: "ignore",
    },
  );

  try {
    const instance = await waitForInstance(serviceDir, service);
    const issued = await controlRpc<{ ticket: string }>(
      instance,
      "auth/issue",
      {},
    );
    const url = `http://127.0.0.1:${instance.port}/#ticket=${issued.ticket}`;

    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("dialog", (dialog) => dialog.accept());

    await page.goto(url);
    await expect(
      page
        .getByRole("button", { name: "Open project folder", exact: true })
        .first(),
    ).toBeEnabled();
    expect(page.url()).not.toContain("ticket=");
    await page
      .getByRole("button", { name: "Open project folder", exact: true })
      .first()
      .click();
    await page.getByLabel("Project folder", { exact: true }).fill(workspace);
    await page.getByRole("button", { name: "Open project", exact: true }).click();
    await page.getByRole("button", { name: "Trust folder", exact: true }).click();
    const trustDialog = page.getByRole("alertdialog");
    await expect(trustDialog).toContainText("Agent access for new Turns");
    await trustDialog
      .getByRole("button", { name: "Trust folder", exact: true })
      .click();
    await expect(page.getByText("Trusted", { exact: true }).first()).toBeVisible();

    await page
      .getByRole("button", { name: /New (session|task)/i })
      .first()
      .click();
    const composer = page
      .getByRole("textbox", { name: /message|prompt|instruction/i })
      .first();
    await expect(composer).toBeEnabled();
    await composer.fill("Reply deterministically from the local provider.");
    await composer.press("Enter");

    const conversation = page.getByRole("region", { name: "Conversation" });
    if (provider) {
      await expect(conversation).toContainText(REPLY, { timeout: 60000 });
      expect(provider.calls.some((call) => call.endsWith("/chat/completions"))).toBe(
        true,
      );

      // The reply is persisted with the session, so it survives a reload.
      await page.reload();
      await expect(page.getByRole("region", { name: "Conversation" })).toContainText(
        REPLY,
        { timeout: 30000 },
      );
    }
    expect(errors).toEqual([]);
  } finally {
    service.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
      if (service.exitCode !== null) return resolveExit();
      const timer = setTimeout(() => {
        service.kill("SIGKILL");
        resolveExit();
      }, 5000);
      service.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
    provider?.server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
