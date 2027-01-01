/**
 * `host_exec` — act on one registered Dirgha host.
 *
 * This tool runs nothing itself. It builds the Action half of the runtime contract Dirgha
 * assimilated from a prior agent-runtime (`openhands/runtime/client/runtime.py`,
 * `openhands/runtime/impl/action_execution/action_execution_client.py`: a backend sends
 * `Action {action: "run", args: {command}}` to an Action Execution Server beside the target and
 * receives an `Observation` over REST), signs it, and sends it to `dirgha-hostd` on loopback.
 * The daemon verifies the signature against the key the host registered, runs the command, and
 * appends a hash-chained receipt before it answers.
 *
 * Two guarantees sit on top of that runtime shape and are enforced on the Rust side:
 * an Ed25519 signature over the envelope, and a receipt chain that
 * `dirgha-hostd verify-ledger --ledger <ledger> --pubkey <host.pub>` checks with the daemon stopped.
 * The action's canonical signing bytes must stay identical to
 * `ActionEnvelope::signing_message` in `crates/dirgha-core/src/host.rs`.
 */

import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as ed25519Sign,
  type KeyObject,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Tool, ToolContext } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";

/** PKCS#8 DER header that wraps a raw 32-byte Ed25519 seed. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const MANIFEST_SCHEMA = "dirgha.host.manifest/v1";
const ACTION_SCHEMA = "dirgha.host.action/v1";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 600_000;
const HTTP_GRACE_MS = 15_000;

export interface HostManifestShape {
  schema: string;
  host: {
    schema: string;
    id: string;
    public_key_hex: string;
    capabilities: string[];
    manifest_path: string;
  };
  listen: string;
  ledger_path: string;
  client_key_path: string;
  public_key_path: string;
  authorized_signer_public_keys: string[];
  key_sealing: string;
}

export interface HostObservationShape {
  action_id: string;
  host_id: string;
  verb: string;
  containment: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  duration_ms: number;
  receipt: Record<string, unknown> & { action_id?: string; host_id?: string };
}

/** The envelope that crosses the wire, unchanged from what `ActionEnvelope` deserialises. */
export interface SignedActionEnvelope {
  action_id: string;
  host_id: string;
  verb: string;
  command: string;
  timeout_ms: number;
  issued_at_unix: number;
  signer_public_key_hex: string;
  signature_hex: string;
  [field: string]: unknown;
}

/** A refusal raised while building an envelope. Carries the same codes the loopback path reports. */
export class HostSigningError extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "HostSigningError";
  }
}

export function defaultManifestPath(): string {
  return process.env.DIRGHA_HOSTD_MANIFEST ?? join(homedir(), ".dirgha", "hostd", "manifest.json");
}

function fail(content: string): ToolResult {
  return { content, isError: true, ok: false };
}

function privateKeyFromSeed(seed: Buffer): KeyObject {
  if (seed.length !== 32) {
    throw new Error(`signing key must be 32 bytes, got ${seed.length}`);
  }
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

function publicKeyHex(key: KeyObject): string {
  const spki = createPublicKey(key).export({ format: "der", type: "spki" });
  return Buffer.from(spki).subarray(-32).toString("hex");
}

/** Byte-for-byte the message `ActionEnvelope::signing_message()` signs in `dirgha-core`. */
export function actionSigningMessage(envelope: {
  action_id: string;
  host_id: string;
  verb: string;
  command: string;
  timeout_ms: number;
  issued_at_unix: number;
}): Buffer {
  return Buffer.from(
    [
      ACTION_SCHEMA,
      envelope.action_id,
      envelope.host_id,
      envelope.verb,
      envelope.command,
      envelope.timeout_ms,
      envelope.issued_at_unix,
    ].join("\n"),
    "utf8",
  );
}

export async function readHostManifest(path: string): Promise<HostManifestShape> {
  const raw = await readFile(path, "utf8");
  const manifest = JSON.parse(raw) as HostManifestShape;
  if (manifest?.schema !== MANIFEST_SCHEMA) {
    throw new Error(`HOST_MANIFEST_INVALID: unexpected schema '${String(manifest?.schema)}'`);
  }
  if (!manifest.host?.id || !manifest.host.public_key_hex || !manifest.listen) {
    throw new Error("HOST_MANIFEST_INVALID: host.id, host.public_key_hex and listen are required");
  }
  return manifest;
}

/**
 * Build and sign one envelope against a host manifest. Shared by the loopback `host_exec` path and
 * the remote session path, so the canonical signing bytes and the registered-signer check exist in
 * exactly one place.
 */
export async function signHostAction(
  manifest: HostManifestShape,
  command: string,
  timeoutMs: number,
): Promise<SignedActionEnvelope> {
  let signingKey: KeyObject;
  try {
    const seed = Buffer.from((await readFile(manifest.client_key_path, "utf8")).trim(), "hex");
    signingKey = privateKeyFromSeed(seed);
  } catch (error) {
    throw new HostSigningError("HOST_KEY_INVALID", (error as Error).message);
  }
  const operatorKeyHex = publicKeyHex(signingKey);
  if (!manifest.authorized_signer_public_keys?.includes(operatorKeyHex)) {
    throw new HostSigningError("HOST_KEY_INVALID", `operator key is not registered with host '${manifest.host.id}'`);
  }

  const envelope: SignedActionEnvelope = {
    action_id: randomBytes(16).toString("hex"),
    host_id: manifest.host.id,
    verb: "run",
    command,
    timeout_ms: timeoutMs,
    issued_at_unix: Math.floor(Date.now() / 1000),
    signer_public_key_hex: operatorKeyHex,
    signature_hex: "",
  };
  envelope.signature_hex = ed25519Sign(null, actionSigningMessage(envelope), signingKey).toString("hex");
  return envelope;
}

export const hostExecTool: Tool = {
  name: "host_exec",
  description:
    "Run one command on a registered Dirgha host through its action execution server (dirgha-hostd, loopback only). Nothing runs in this process: the envelope is signed with the host's registered key, the host verifies it, and the result comes back as an observation with a hash-chained receipt that `dirgha-hostd verify-ledger` checks offline. `manifest_path` defaults to $DIRGHA_HOSTD_MANIFEST or ~/.dirgha/hostd/manifest.json.",
  inputSchema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "The command the host runs verbatim, through cmd /C (Windows) or sh -c.",
      },
      timeout_ms: {
        type: "integer",
        minimum: 1,
        maximum: MAX_TIMEOUT_MS,
        description: `Kill the command on the host after this many milliseconds. Defaults to ${DEFAULT_TIMEOUT_MS}.`,
      },
      manifest_path: {
        type: "string",
        description: "Host manifest to act on. Defaults to $DIRGHA_HOSTD_MANIFEST or ~/.dirgha/hostd/manifest.json.",
      },
    },
    required: ["command"],
  },
  timeoutMs: 0,
  async execute(input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const args = (input ?? {}) as { command?: unknown; timeout_ms?: unknown; manifest_path?: unknown };
    const command = typeof args.command === "string" ? args.command.trim() : "";
    if (!command) {
      return fail("command is required");
    }
    const timeoutMs = Math.min(
      Math.max(Number(args.timeout_ms ?? DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS, 1),
      MAX_TIMEOUT_MS,
    );
    const manifestPath =
      typeof args.manifest_path === "string" && args.manifest_path.length > 0
        ? args.manifest_path
        : defaultManifestPath();

    let manifest: HostManifestShape;
    try {
      manifest = await readHostManifest(manifestPath);
    } catch (error) {
      return fail(`HOST_MANIFEST_UNREADABLE (${manifestPath}): ${(error as Error).message}`);
    }
    if (!manifest.host.capabilities?.includes("run")) {
      return fail(`VERB_NOT_SUPPORTED: host '${manifest.host.id}' does not advertise 'run'`);
    }

    let envelope: SignedActionEnvelope;
    try {
      envelope = await signHostAction(manifest, command, timeoutMs);
    } catch (error) {
      const signing = error as HostSigningError;
      return fail(`${signing.code ?? "HOST_KEY_INVALID"}: ${signing.message.replace(/^HOST_KEY_INVALID: /, "")}`);
    }

    let status: number;
    let body: string;
    try {
      const response = await fetch(`http://${manifest.listen}/v1/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(envelope),
        signal: AbortSignal.any([
          ctx.signal,
          AbortSignal.timeout(timeoutMs + HTTP_GRACE_MS),
        ]),
      });
      status = response.status;
      body = await response.text();
    } catch (error) {
      return fail(`HOST_UNREACHABLE (${manifest.listen}): ${(error as Error).message}`);
    }
    if (status !== 200) {
      return fail(`HOST_ACTION_REFUSED (${status}): ${body}`);
    }

    let observation: HostObservationShape;
    try {
      observation = JSON.parse(body) as HostObservationShape;
    } catch (error) {
      return fail(`OBSERVATION_INVALID: ${(error as Error).message}`);
    }
    if (observation.host_id !== manifest.host.id) {
      return fail(`OBSERVATION_UNTRUSTED: observation names host '${observation.host_id}'`);
    }
    if (observation.receipt?.action_id !== observation.action_id) {
      return fail("OBSERVATION_UNTRUSTED: receipt names a different action");
    }
    if (observation.receipt?.host_id !== manifest.host.id) {
      return fail("OBSERVATION_UNTRUSTED: receipt names a different host");
    }
    if (typeof observation.containment !== "string" || observation.containment.length === 0) {
      return fail("OBSERVATION_UNTRUSTED: observation declares no containment tier");
    }

    const verification = `dirgha-hostd verify-ledger --ledger ${manifest.ledger_path} --pubkey ${manifest.host.manifest_path.replace(/host\.json$/, "host.pub")}`;
    return {
      content: JSON.stringify(
        {
          host_id: observation.host_id,
          verb: observation.verb,
          containment: observation.containment,
          exit_code: observation.exit_code,
          stdout: observation.stdout,
          stderr: observation.stderr,
          timed_out: observation.timed_out,
          duration_ms: observation.duration_ms,
          receipt: observation.receipt,
          ledger_path: manifest.ledger_path,
          verify_with: verification,
        },
        null,
        2,
      ),
      isError: false,
      ok: true,
      value: observation,
      metadata: { hostId: observation.host_id, actionId: observation.action_id, exitCode: observation.exit_code },
    };
  },
};
