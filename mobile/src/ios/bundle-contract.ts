/**
 * Same-bundle contract (M12).
 *
 * iOS ships the same web bundle and entry as Android: one Capacitor config,
 * one `webDir`, one entry document, and no platform-divergent business logic.
 * Platform identity is allowed only inside the capability adapters
 * (`mobile/src/ios/` and `mobile/src/platform/` by default), never in shared
 * business logic.
 */

export interface CapacitorConfigShape {
  appId: string;
  webDir: string;
  server?: { url?: string };
  /**
   * Platform blocks are allowed for native WebView hardening, but must never
   * override the shared bundle (`webDir` / `server`).
   */
  ios?: Record<string, unknown>;
  android?: Record<string, unknown>;
}

export interface SourceFile {
  path: string;
  text: string;
}

export interface BundleContractInput {
  capacitorConfig: CapacitorConfigShape;
  entry: { android: string; ios: string; exists: boolean };
  sources: SourceFile[];
  /** Directories allowed to branch on platform identity. */
  platformAllowlist?: string[];
}

export interface BundleContractResult {
  ok: boolean;
  violations: string[];
}

const PLATFORM_BRANCH =
  /(?:getPlatform\s*\(|Platform\.OS\b|platform\s*===?\s*["'](?:ios|android)["']|["'](?:ios|android)["']\s*===?\s*platform)/;

function normalize(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function allowlisted(path: string, allowlist: string[]): boolean {
  const normalized = normalize(path);
  return allowlist.some((prefix) => normalized.startsWith(normalize(prefix)));
}

/**
 * Keys that can fork the shared web bundle when set in a platform block:
 * `webDir` changes which assets the WebView loads and `server` can change the
 * origin it loads from. Other platform keys (WebView hardening, native chrome)
 * do not fork the bundle.
 */
const BUNDLE_FORK_KEYS = ["webDir", "server"] as const;

function forksSharedBundle(block: Record<string, unknown> | undefined): boolean {
  return block !== undefined && BUNDLE_FORK_KEYS.some((key) => key in block);
}

export function checkBundleContract(input: BundleContractInput): BundleContractResult {
  const violations: string[] = [];
  const { capacitorConfig, entry } = input;
  const allowlist = input.platformAllowlist ?? [
    "mobile/src/ios/",
    "src/ios/",
    "mobile/src/platform/",
    "src/platform/",
  ];

  if (!capacitorConfig.appId.trim()) violations.push("empty-app-id");
  if (!capacitorConfig.webDir.trim()) violations.push("empty-web-dir");
  if (forksSharedBundle(capacitorConfig.ios)) violations.push("platform-override:ios");
  if (forksSharedBundle(capacitorConfig.android)) violations.push("platform-override:android");

  if (normalize(entry.android) !== normalize(entry.ios)) {
    violations.push(`entry-divergent:${normalize(entry.android)}!=${normalize(entry.ios)}`);
  }
  if (!entry.exists) violations.push(`entry-missing:${normalize(entry.ios)}`);

  for (const source of input.sources) {
    if (allowlisted(source.path, allowlist)) continue;
    if (PLATFORM_BRANCH.test(source.text)) {
      violations.push(`platform-branch:${normalize(source.path)}`);
    }
  }

  return { ok: violations.length === 0, violations };
}
