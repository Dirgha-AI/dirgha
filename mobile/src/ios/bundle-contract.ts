/**
 * Same-bundle contract (M12).
 *
 * iOS ships the same web bundle and entry as Android: one Capacitor config,
 * one `webDir`, one entry document, and no platform-divergent business logic.
 * Platform identity is allowed only inside the capability adapters
 * (`mobile/src/ios/` by default), never in shared business logic.
 */

export interface CapacitorConfigShape {
  appId: string;
  webDir: string;
  server?: { url?: string };
  /** Platform-specific blocks would fork the shell; they are not allowed. */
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

export function checkBundleContract(input: BundleContractInput): BundleContractResult {
  const violations: string[] = [];
  const { capacitorConfig, entry } = input;
  const allowlist = input.platformAllowlist ?? ["mobile/src/ios/", "src/ios/"];

  if (!capacitorConfig.appId.trim()) violations.push("empty-app-id");
  if (!capacitorConfig.webDir.trim()) violations.push("empty-web-dir");
  if (capacitorConfig.ios) violations.push("platform-override:ios");
  if (capacitorConfig.android) violations.push("platform-override:android");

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
