/**
 * Opt-in schedule for the Chief of Staff digest.
 *
 * Off by default. A caller must opt in either with a stored schedule file
 * (`~/.dirgha/chief-of-staff/schedule.json`) or the environment flag
 * `DIRGHA_DIGEST_SCHEDULE_ENABLED=1`. The hook is a pure interval scheduler:
 * a host decides when to call `tick()`, and `tick()` never calls `run()` while
 * the schedule is disabled or not yet due.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DigestDocument } from "./types.js";

export const DIGEST_SCHEDULE_VERSION = 1 as const;
export const DIGEST_INTERVAL_MIN_MINUTES = 5;
export const DIGEST_INTERVAL_MAX_MINUTES = 10080;
export const DEFAULT_DIGEST_INTERVAL_MINUTES = 1440;

export interface DigestScheduleConfig {
  version: typeof DIGEST_SCHEDULE_VERSION;
  enabled: boolean;
  intervalMinutes: number;
  lastRunAt: string | null;
}

export const DEFAULT_DIGEST_SCHEDULE: DigestScheduleConfig = Object.freeze({
  version: DIGEST_SCHEDULE_VERSION,
  enabled: false,
  intervalMinutes: DEFAULT_DIGEST_INTERVAL_MINUTES,
  lastRunAt: null,
});

function digestHome(): string {
  const envHome = process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  return envHome || homedir();
}

export function digestSchedulePath(): string {
  return join(digestHome(), ".dirgha", "chief-of-staff", "schedule.json");
}

export function validateDigestIntervalMinutes(value: number): number {
  if (!Number.isInteger(value)) {
    throw new Error("Digest schedule interval must be a whole number of minutes");
  }
  if (value < DIGEST_INTERVAL_MIN_MINUTES || value > DIGEST_INTERVAL_MAX_MINUTES) {
    throw new Error(
      `Digest schedule interval must be between ${DIGEST_INTERVAL_MIN_MINUTES} and ` +
        `${DIGEST_INTERVAL_MAX_MINUTES} minutes (got ${value})`,
    );
  }
  return value;
}

export function parseDigestIntervalMinutes(raw: string): number {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error("Digest schedule interval must be a whole number of minutes");
  }
  return validateDigestIntervalMinutes(Number(text));
}

function envFlagEnabled(raw: string | undefined): boolean {
  if (!raw) return false;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

function validateLastRunAt(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error("Digest schedule lastRunAt must be an ISO-8601 timestamp or null");
  }
  return value;
}

export function parseDigestScheduleConfig(value: unknown): DigestScheduleConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Digest schedule config must be an object");
  }
  const r = value as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!["version", "enabled", "intervalMinutes", "lastRunAt"].includes(key)) {
      throw new Error(`Digest schedule config has unknown field "${key}"`);
    }
  }
  if (r.version !== undefined && r.version !== DIGEST_SCHEDULE_VERSION) {
    throw new Error(`Digest schedule config version must be ${DIGEST_SCHEDULE_VERSION}`);
  }
  if (typeof r.enabled !== "boolean") {
    throw new Error("Digest schedule config enabled must be a boolean");
  }
  const intervalMinutes =
    r.intervalMinutes === undefined
      ? DEFAULT_DIGEST_INTERVAL_MINUTES
      : validateDigestIntervalMinutes(r.intervalMinutes as number);
  return {
    version: DIGEST_SCHEDULE_VERSION,
    enabled: r.enabled,
    intervalMinutes,
    lastRunAt: validateLastRunAt(r.lastRunAt),
  };
}

export async function loadDigestSchedule(
  path: string = digestSchedulePath(),
): Promise<DigestScheduleConfig | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Digest schedule at ${path} is corrupt: invalid JSON`);
  }
  try {
    return parseDigestScheduleConfig(parsed);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Digest schedule at ${path} is corrupt: ${message}`);
  }
}

export async function saveDigestSchedule(
  config: DigestScheduleConfig,
  path: string = digestSchedulePath(),
): Promise<void> {
  const validated = parseDigestScheduleConfig(config);
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  await writeFile(temp, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  await rename(temp, path);
}

/**
 * Resolve the effective schedule from an optional stored config plus env.
 * With no stored config and no env flag, the result is disabled.
 */
export function resolveDigestSchedule(
  env: NodeJS.ProcessEnv = process.env,
  stored?: Partial<DigestScheduleConfig> | null,
): DigestScheduleConfig {
  let intervalMinutes = DEFAULT_DIGEST_INTERVAL_MINUTES;
  if (stored?.intervalMinutes !== undefined) {
    intervalMinutes = validateDigestIntervalMinutes(stored.intervalMinutes);
  } else if (env.DIRGHA_DIGEST_INTERVAL_MINUTES !== undefined && env.DIRGHA_DIGEST_INTERVAL_MINUTES.trim() !== "") {
    intervalMinutes = parseDigestIntervalMinutes(env.DIRGHA_DIGEST_INTERVAL_MINUTES);
  }
  return {
    version: DIGEST_SCHEDULE_VERSION,
    enabled:
      stored?.enabled === true || envFlagEnabled(env.DIRGHA_DIGEST_SCHEDULE_ENABLED),
    intervalMinutes,
    lastRunAt: validateLastRunAt(stored?.lastRunAt),
  };
}

export function nextDigestRunAt(
  schedule: DigestScheduleConfig,
  from: Date = new Date(),
): string | null {
  if (!schedule.enabled) return null;
  const intervalMs = schedule.intervalMinutes * 60_000;
  if (schedule.lastRunAt) {
    const candidate = Date.parse(schedule.lastRunAt) + intervalMs;
    if (!Number.isNaN(candidate) && candidate > from.getTime()) {
      return new Date(candidate).toISOString();
    }
  }
  return new Date(from.getTime() + intervalMs).toISOString();
}

export interface DigestScheduleHookOptions {
  schedule: DigestScheduleConfig;
  now?: () => Date;
  run: () => Promise<DigestDocument>;
  onDigest?: (digest: DigestDocument) => Promise<void> | void;
}

export interface DigestScheduleTickResult {
  ran: boolean;
  reason: "disabled" | "not_due" | "ran";
  digest: DigestDocument | null;
  nextRunAt: string | null;
}

export interface DigestScheduleHook {
  isEnabled(): boolean;
  nextRunAt(): string | null;
  tick(): Promise<DigestScheduleTickResult>;
}

export function createDigestScheduleHook(options: DigestScheduleHookOptions): DigestScheduleHook {
  let state: DigestScheduleConfig = parseDigestScheduleConfig(options.schedule);
  const now = options.now ?? (() => new Date());

  return {
    isEnabled(): boolean {
      return state.enabled;
    },
    nextRunAt(): string | null {
      return nextDigestRunAt(state, now());
    },
    async tick(): Promise<DigestScheduleTickResult> {
      if (!state.enabled) {
        return { ran: false, reason: "disabled", digest: null, nextRunAt: null };
      }
      const current = now();
      if (state.lastRunAt) {
        const dueAt = Date.parse(state.lastRunAt) + state.intervalMinutes * 60_000;
        if (current.getTime() < dueAt) {
          return {
            ran: false,
            reason: "not_due",
            digest: null,
            nextRunAt: new Date(dueAt).toISOString(),
          };
        }
      }
      const digest = await options.run();
      state = { ...state, lastRunAt: current.toISOString() };
      if (options.onDigest) await options.onDigest(digest);
      return {
        ran: true,
        reason: "ran",
        digest,
        nextRunAt: nextDigestRunAt(state, current),
      };
    },
  };
}
