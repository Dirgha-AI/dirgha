/**
 * Runtime configuration. Every value comes from the environment with a safe
 * local default; nothing secret has a default.
 */

export interface AppConfig {
  host: string;
  port: number;
  dbPath: string;
  /** 32-byte AES-256-GCM key material, hex or base64. Required to sign policies. */
  masterKey: string | null;
  corsOrigin: string;
  sessionTtlHours: number;
  approvalTtlSeconds: number;
  secureCookies: boolean;
}

function intFromEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const corsOrigin = env.CORS_ORIGIN?.trim() || "http://localhost:5173";
  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port: intFromEnv(env.PORT, 4100),
    dbPath: env.DIRGHA_DB_PATH?.trim() || "data/control-plane.sqlite",
    masterKey: env.DIRGHA_MASTER_KEY?.trim() || null,
    corsOrigin,
    sessionTtlHours: intFromEnv(env.DIRGHA_SESSION_TTL_HOURS, 24 * 7),
    approvalTtlSeconds: intFromEnv(env.DIRGHA_APPROVAL_TTL_SECONDS, 45),
    secureCookies: env.DIRGHA_SECURE_COOKIES === "1",
  };
}
