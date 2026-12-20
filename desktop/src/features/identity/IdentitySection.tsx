/**
 * Identity & access (Organization group) — the settings section wrapper.
 *
 * It resolves one client for the dialog's lifetime from the app's existing
 * control-plane connection and hands it to `IdentityPanel`. With no usable
 * connection it injects `unavailableIdentityClient`, so the section says the
 * identity service is not configured instead of rendering an empty account.
 *
 * This module owns both storage hooks: choosing an organization persists the
 * workspace id (never a secret), and signing out clears this device's stored
 * token + workspace selection (writes "" — no credential is introduced).
 */

import { useState } from "react";

import {
  connectionUsable,
  loadConnection,
  saveConnection,
  type ControlPlaneConnection,
} from "../controlplane/controlPlaneConnection";
import { IdentityPanel } from "./IdentityPanel";
import {
  createControlPlaneIdentityClient,
  unavailableIdentityClient,
  type IdentityClient,
} from "./identityClient";

export function identityClientFromConnection(
  connection: ControlPlaneConnection = loadConnection(),
): IdentityClient {
  if (!connectionUsable(connection)) {
    return unavailableIdentityClient(
      "No identity service is configured for this app yet. Connect a control plane, then return here.",
    );
  }
  return createControlPlaneIdentityClient({
    connection,
    onWorkspaceChange: (workspaceId) => {
      saveConnection({ ...loadConnection(), workspaceId });
    },
    onLocalSignOut: () => {
      saveConnection({ ...loadConnection(), token: "", workspaceId: null });
    },
  });
}

export function IdentitySection() {
  const [client] = useState(() => identityClientFromConnection());
  return <IdentityPanel client={client} />;
}
