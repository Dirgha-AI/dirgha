/**
 * Reads the hardening-relevant fields out of `capacitor.config.json` so the
 * MASVS checks run against the real shipped configuration, not a hand-written
 * expectation. Unknown or missing fields default to the unsafe value, which
 * makes a missing setting a finding instead of a silent pass.
 */

export interface CapacitorHardeningSnapshot {
  readonly debugEnabled: boolean;
  readonly cleartextEnabled: boolean;
  readonly mixedContentEnabled: boolean;
  readonly androidScheme: string;
  readonly allowedHosts: readonly string[];
  readonly remoteServerUrl: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

export function readCapacitorHardening(
  config: unknown,
): CapacitorHardeningSnapshot {
  const root = asRecord(config);
  const server = asRecord(root.server);
  const android = asRecord(root.android);
  const rawAllowNavigation = server.allowNavigation;
  const allowedHosts = Array.isArray(rawAllowNavigation)
    ? rawAllowNavigation.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];

  return {
    debugEnabled: android.webContentsDebuggingEnabled === true,
    cleartextEnabled: server.cleartext === true,
    mixedContentEnabled: android.allowMixedContent === true,
    androidScheme:
      typeof server.androidScheme === "string" ? server.androidScheme : "",
    allowedHosts,
    remoteServerUrl: typeof server.url === "string" ? server.url : null,
  };
}

export function hostsToOrigins(hosts: readonly string[]): string[] {
  return hosts.map((host) =>
    host.includes("://") ? host : `https://${host}`,
  );
}
