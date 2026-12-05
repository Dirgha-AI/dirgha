/**
 * Production runner for the agent panel (dirgha-M20).
 *
 * The webview cannot spawn processes, so the desktop build invokes the thin
 * Tauri command `agent_cli` (`desktop/src-tauri/src/agent_mailbox.rs`), which
 * runs the `dirgha` binary with the transport's argv array — std::process:Command
 * with `arg()` per element, never a shell string. That is the house pattern
 * for reaching native code (the `rpc_request` command in `lib.rs`); the
 * mailbox itself stays CLI JSON, so there is no new server and no direct
 * database access from the frontend.
 *
 * In the browser (web) build there is no Tauri host at all. That is reported
 * as the same typed missing-CLI error the panel already renders as a named
 * state, rather than a silent empty inbox.
 */

import {
  AgentCliMissingError,
  CliAgentTransport,
  type AgentPanelTransport,
  type CliRunner,
} from "./agentPanelTransport";

const AGENT_CLI_NOT_FOUND = "AGENT_CLI_NOT_FOUND";

function hasTauriHost(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window
  );
}

const desktopRunner: CliRunner = async (argv) => {
  if (!hasTauriHost()) {
    throw new AgentCliMissingError(
      "the agent panel runs the local `dirgha` CLI, which a browser page cannot start; open the panel in the desktop app",
    );
  }
  // Dynamic import: web-mode bundles still load this module (the panel is in
  // shared navigation), and the Tauri API is only touched on a desktop host.
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<{ exitCode: number; stdout: string; stderr: string }>(
      "agent_cli",
      { argv },
    );
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === AGENT_CLI_NOT_FOUND
    ) {
      const message = (error as { message?: unknown }).message;
      throw new AgentCliMissingError(
        typeof message === "string" && message.length > 0
          ? message
          : "the `dirgha` CLI was not found on PATH",
      );
    }
    throw error;
  }
};

/** The transport the desktop app uses when no fixture transport is injected. */
export function createDesktopAgentTransport(): AgentPanelTransport {
  return new CliAgentTransport(desktopRunner);
}
