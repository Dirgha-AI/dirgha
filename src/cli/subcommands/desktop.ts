/**
 * `dirgha desktop` — Launch the Dirgha Desktop execution workbench.
 *
 * Serves the compiled desktop workbench bundle from `desktop/dist/`
 * on localhost:1420 (or custom port via --port=).
 * In --dev mode, launches the Vite dev server with HMR.
 *
 * Usage:
 *   dirgha desktop              Open at http://127.0.0.1:1420
 *   dirgha desktop --port=8080  Custom port
 *   dirgha desktop --dev        Interactive development mode
 *   dirgha desktop --json       Output JSON metadata and keep running
 */

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { stdout, stderr } from "node:process";
import { fileURLToPath } from "node:url";
import { style, defaultTheme } from "../../tui/theme.js";
import type { Subcommand, SubcommandCtx } from "./index.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/**
 * Package root resolved from this module's own location — never from
 * `process.cwd()` or the caller's working directory. This file lives at
 * `<root>/src/cli/subcommands/desktop.ts` in source and at
 * `<root>/dist/cli/subcommands/desktop.js` when built; both are three
 * directories below the package root.
 */
export function resolvePackageRoot(moduleUrl: string = import.meta.url): string {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), "../../..");
}

/** Absolute path of the desktop bundle directory (`<package-root>/desktop`). */
export function resolveDesktopRoot(moduleUrl: string = import.meta.url): string {
  return path.join(resolvePackageRoot(moduleUrl), "desktop");
}

/** Absolute path of the built desktop distribution (`<package-root>/desktop/dist`). */
export function resolveDesktopDistRoot(moduleUrl: string = import.meta.url): string {
  return path.join(resolveDesktopRoot(moduleUrl), "dist");
}

function parsePort(argv: string[]): number {
  for (const a of argv) {
    if (a.startsWith("--port=")) {
      const n = Number(a.slice("--port=".length));
      if (Number.isFinite(n) && n > 0 && n < 65536) return n;
    }
  }
  return 1420;
}

export const desktopSubcommand: Subcommand = {
  name: "desktop",
  aliases: ["ui", "workbench"],
  description: "Launch Dirgha Desktop execution workbench (Tauri / React 19)",
  async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
    if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
      stdout.write(
        "usage: dirgha desktop [--port=<n>] [--dev] [--json]\n" +
          "  Open at http://127.0.0.1:1420; --dev runs the Vite dev server, --json prints URL JSON and keeps serving\n",
      );
      return 0;
    }
    const isDev = argv.includes("--dev");
    const json = argv.includes("--json");
    const port = parsePort(argv);

    // Resolve relative to the package root (import.meta.url), NEVER
    // process.cwd()/ctx.cwd — a cwd-relative lookup reported a bogus
    // `<cwd>/desktop/dist` for every non-repo invocation.
    const desktopRoot = resolveDesktopRoot();
    const distRoot = resolveDesktopDistRoot();

    if (isDev) {
      stdout.write(`${style(defaultTheme.accent, "⚡")} Starting Dirgha Desktop in dev mode (Vite HMR)...\n`);
      // T-74 (accept): Windows: npm is npm.cmd and Node >=18.20.2
      // (CVE-2024-27980) refuses to spawn .cmd files with shell:false, so a
      // shell is required there. The only argv entries are the literals below
      // - `desktopRoot` reaches npm through the `cwd` option, never through
      // the command line - so there is no interpolated value for the shell to
      // reinterpret. Pinned by child-process-shell-budget.test.ts.
      const isWin = process.platform === "win32";
      const child = spawn(isWin ? "npm.cmd" : "npm", ["run", "dev"], {
        cwd: desktopRoot,
        stdio: "inherit",
        shell: isWin,
      });
      return new Promise<number>((resolve) => {
        child.on("close", (code) => resolve(code ?? 0));
      });
    }

    if (!existsSync(distRoot)) {
      stderr.write(
        `${style(defaultTheme.warning, "!")} Desktop distribution not found at ${distRoot}.\n` +
          `  Published packages ship desktop/dist; if it is missing, build it from a source checkout:\n` +
          `  npm --prefix ${desktopRoot} run build:web\n` +
          `  Source: https://github.com/Dirgha-AI/dirgha#build-native\n`
      );
      return 1;
    }

    const server = createServer(async (req, res) => {
      try {
        const urlPath = (req.url || "/").split("?")[0];
        let filePath = path.join(distRoot, urlPath === "/" ? "index.html" : urlPath);

        // Security check: ensure path is within distRoot
        if (!filePath.startsWith(distRoot)) {
          res.writeHead(403);
          res.end("Forbidden");
          return;
        }

        let fileStat;
        try {
          fileStat = await stat(filePath);
          if (fileStat.isDirectory()) {
            filePath = path.join(filePath, "index.html");
            fileStat = await stat(filePath);
          }
        } catch {
          // SPA fallback to index.html for client-side routing
          filePath = path.join(distRoot, "index.html");
          fileStat = await stat(filePath);
        }

        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || "application/octet-stream";
        const content = await readFile(filePath);

        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": content.length,
          "Cache-Control": ext === ".html" ? "no-cache" : "max-age=31536000",
        });
        res.end(content);
      } catch (err) {
        res.writeHead(500);
        res.end("Internal Server Error");
      }
    });

    return new Promise<number>((resolve) => {
      server.listen(port, "127.0.0.1", () => {
        const url = `http://127.0.0.1:${port}`;
        if (json) {
          stdout.write(JSON.stringify({ url, status: "ready", mode: "desktop" }) + "\n");
        } else {
          stdout.write(`\n${style(defaultTheme.success, "✓")} Dirgha Desktop Workbench running at ${style(defaultTheme.accent, url)}\n`);
          stdout.write(`  Serving the static desktop web bundle from ${distRoot}\n`);
          stdout.write(`  The workbench's RPC/engine runs in the native app-server (Tauri shell), not in this server.\n`);
          stdout.write(`  Press Ctrl+C to stop.\n\n`);
        }
      });

      server.on("error", (err) => {
        stderr.write(`Failed to start desktop server on port ${port}: ${err.message}\n`);
        resolve(1);
      });

      const cleanup = () => {
        server.close(() => resolve(0));
      };

      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
    });
  },
};
