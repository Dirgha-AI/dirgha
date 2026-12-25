import type { ConnectionInfo } from "../../generated/app-server";

/**
 * Whether a connection is configured well enough to run a Turn.
 *
 * A stored, environment, legacy-config or OAuth credential is a real
 * configuration. A local endpoint (Ollama, vLLM) needs no key, but the
 * built-in template reports `configured: true` even when nothing is
 * listening, so it only counts once the user saved it as a connection
 * (`explicit`) or selected it for a Session.
 */
export function connectionIsUsable(connection: ConnectionInfo): boolean {
  if (!connection.enabled || !connection.configured) return false;
  if (connection.credentialSource === "not_required") return connection.explicit;
  return connection.credentialSource !== "missing";
}

export function hasUsableProvider(
  connections: readonly ConnectionInfo[] | null | undefined,
  selectedConnectionId?: string | null,
): boolean {
  if (!connections || connections.length === 0) return false;
  return connections.some(
    (connection) =>
      connectionIsUsable(connection) ||
      (connection.id === selectedConnectionId &&
        connection.enabled &&
        connection.configured &&
        connection.credentialSource === "not_required"),
  );
}
