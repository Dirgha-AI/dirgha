/**
 * Where a workspace choice is written.
 *
 * Choosing a workspace in the selector must mean the same thing as choosing it
 * on the Control plane page: the next surface that reads the connection sees
 * it. The adapter keeps that one storage path instead of a second copy.
 */

import {
  loadConnection,
  saveConnection,
} from "../controlplane/controlPlaneConnection";

export interface ScopeWorkspaceStore {
  read(): string | null;
  write(workspaceId: string | null): void;
}

export const controlPlaneWorkspaceStore: ScopeWorkspaceStore = {
  read: () => {
    try {
      return loadConnection().workspaceId;
    } catch {
      return null;
    }
  },
  write: (workspaceId) => {
    try {
      const connection = loadConnection();
      if (connection.workspaceId === workspaceId) return;
      saveConnection({ ...connection, workspaceId });
    } catch {
      // Storage unavailable: the in-memory selection still works this session.
    }
  },
};

/** A store with no disk behind it, for tests and previews. */
export function memoryWorkspaceStore(initial: string | null = null): ScopeWorkspaceStore {
  let value = initial;
  return {
    read: () => value,
    write: (workspaceId) => {
      value = workspaceId;
    },
  };
}
