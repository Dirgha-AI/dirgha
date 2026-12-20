export const INTERNAL_EVENT_TYPES: readonly string[];

export interface ProviderEventAdapter {
  signature: {
    kind: "shared_token" | "hmac_sha256";
    header: string;
    prefix?: string;
  };
  normalize(body: Record<string, unknown>, headers: Record<string, string>): {
    type: string;
    action: string;
    dedupeKey: string;
    occurredAt: string | null;
    resource: { kind: string; id: string; url: string | null; title: string | null };
    actor: { id: unknown; name: string | null } | null;
    summary: string;
  };
}

export const PROVIDER_EVENT_ADAPTERS: Readonly<Record<string, ProviderEventAdapter>>;

export class EventError extends Error {
  code: string;
  constructor(message: string, code?: string);
}

export interface InternalEvent {
  id: string;
  provider: string;
  type: string;
  action: string;
  dedupeKey: string;
  occurredAt: string | null;
  resource: { kind: string; id: string; url: string | null; title: string | null };
  actor: { id: unknown; name: string | null } | null;
  summary: string;
  payloadDigest: string;
  receivedAt?: string;
}

export interface SignatureVerdict {
  ok: boolean;
  code: string;
  reason?: string;
}

export interface DedupeStore {
  has(key: string): boolean | Promise<boolean>;
  add(key: string, event?: InternalEvent): boolean | Promise<boolean>;
}

export function getEventAdapter(providerId: string): ProviderEventAdapter;

export function verifyProviderWebhook(input: {
  providerId: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  secret: string | null | undefined;
}): SignatureVerdict;

export function normalizeProviderEvent(input: {
  providerId: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody?: string;
  body?: unknown;
}): InternalEvent;

export function createMemoryDedupe(): DedupeStore & { size(): number };

export function ingestProviderWebhook(input: {
  providerId: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  secret: string | null | undefined;
  dedupe?: DedupeStore | null;
  now?: () => Date;
}): Promise<{ ok: true; status: "accepted" | "duplicate"; event: InternalEvent }>;
