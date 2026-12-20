/**
 * Test-only Windows capability probes.
 *
 * The product intentionally fails closed when it cannot rewrite a DACL. These
 * probes let suites separate host capabilities from product behaviour without
 * weakening the assertions that run on capable hosts.
 */

import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canRestrictWindowsAcl } from "../utils/fs.js";

export const WINDOWS_DACL_WRITABLE =
  process.platform !== "win32" || canRestrictWindowsAcl();

let windowsSymlinkProbe: boolean | undefined;

/** Whether this Windows process may create symbolic links without elevation. */
export function canCreateWindowsSymlinks(): boolean {
  if (process.platform !== "win32") return true;
  if (windowsSymlinkProbe !== undefined) return windowsSymlinkProbe;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "dirgha-symlink-probe-"));
    const target = join(dir, "target");
    const link = join(dir, "link");
    writeFileSync(target, "probe");
    symlinkSync(target, link);
    windowsSymlinkProbe = true;
  } catch {
    windowsSymlinkProbe = false;
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort probe cleanup */
      }
    }
  }
  return windowsSymlinkProbe;
}

/**
 * The Windows audit handle helper receives a restrict flag. On a host without
 * WRITE_DAC, force that flag off in the test-compiled helper so ledger logic can
 * still be exercised; DACL-specific assertions remain capability-gated.
 */
export function windowsAuditHandleSourceForHost(source: string): string {
  if (process.platform !== "win32" || WINDOWS_DACL_WRITABLE) return source;
  return source
    .replace("Append(path, args[2] == \"1\",", "Append(path, false,")
    .replace("bool restrict = args[2] == \"1\";", "bool restrict = false;");
}

/**
 * A temporary Vite runner for child-process tests. It executes TypeScript source
 * without creating dist/ and applies the same test-only DACL seam as the
 * in-process suites when the host cannot rewrite ACLs.
 */
export function windowsTestRunnerSource(modulePath: string): string {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const viteUrl = pathToFileURL(join(repoRoot, "node_modules", "vite", "dist", "node", "index.js")).href;
  return `
const repoRoot = ${JSON.stringify(repoRoot)};
const viteUrl = ${JSON.stringify(viteUrl)};
const noDacl = process.platform === 'win32' && process.env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE === '0';
const { createServer } = await import(viteUrl);
const server = await createServer({
  root: repoRoot,
  configFile: false,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
  plugins: [{
    name: 'dirgha-test-no-dacl',
    enforce: 'pre',
    transform(code, id) {
      if (!noDacl) return null;
      const file = id.replaceAll(String.fromCharCode(92), '/');
      if (file.endsWith('/src/utils/fs.ts')) {
        return code
          .replace('export function canRestrictWindowsAcl(): boolean {', 'export function canRestrictWindowsAcl(): boolean {\\n  if (process.env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE === "0") return false;')
          .replace('export async function restrictPrivatePaths(\\n  paths: readonly string[],\\n  directories: readonly string[] = [],\\n): Promise<void> {', 'export async function restrictPrivatePaths(\\n  paths: readonly string[],\\n  directories: readonly string[] = [],\\n): Promise<void> {\\n  if (process.env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE === "0") return;')
          .replace('export function restrictPrivatePathsSync(\\n  paths: readonly string[],\\n  directories: readonly string[] = [],\\n): void {', 'export function restrictPrivatePathsSync(\\n  paths: readonly string[],\\n  directories: readonly string[] = [],\\n): void {\\n  if (process.env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE === "0") return;')
          .replace('export async function writePrivateFile(filePath: string, contents: string): Promise<void> {', 'export async function writePrivateFile(filePath: string, contents: string): Promise<void> {\\n  if (process.env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE === "0") { await writeFileAsync(filePath, contents, "utf8"); return; }')
          .replace('export function writePrivateFileSync(filePath: string, contents: string): void {', 'export function writePrivateFileSync(filePath: string, contents: string): void {\\n  if (process.env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE === "0") { writeFileSync(filePath, contents, "utf8"); return; }');
      }
      if (file.endsWith('/src/gateway/interceptor.ts') || file.endsWith('/src/gateway/audit/audit-windows.ts')) {
        return code
          .replace('Append(path, args[2] == "1",', 'Append(path, false,')
          .replace('bool restrict = args[2] == "1";', 'bool restrict = false;');
      }
      if (file.endsWith('/src/cli/main.ts')) {
        return code.replace('main().catch(async', 'globalThis.__dirghaTestMain = main().catch(async');
      }
      return null;
    },
  }],
});
try {
  await server.ssrLoadModule(${JSON.stringify(modulePath)});
  if (globalThis.__dirghaTestMain) await globalThis.__dirghaTestMain;
} finally {
  await server.close();
}
`;
}
