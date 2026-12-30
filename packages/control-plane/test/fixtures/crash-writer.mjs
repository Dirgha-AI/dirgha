/**
 * Child-process writer for test/crash-recovery.test.ts.
 *
 * Runs the real Repository against the SQLite file named on argv and reports
 * over IPC so the parent can SIGKILL it at an exact point in a write:
 *
 *   uncommitted      BEGIN IMMEDIATE, insert a workspace + owner membership +
 *                    API token, signal `mid-write`, and wait to be killed
 *                    before COMMIT.
 *   committed        Commit a workspace + membership + token + event in one
 *                    transaction, signal `committed`, and wait to be killed
 *                    without a clean close.
 *   loop             Write numbered workspace/membership/token/event bundles
 *                    in one transaction each, signalling `begin` before and
 *                    `committed` after every bundle.
 *   workspace-orphan Create a workspace through Repository.createWorkspace but
 *                    block between its workspace INSERT and its owner-membership
 *                    INSERT, signalling `between-workspace-and-member`.
 */

import { Repository } from "../../src/db/repository.ts";

const [mode, dbPath] = process.argv.slice(2);
if (!mode || !dbPath) throw new Error("usage: crash-writer.mjs <mode> <dbPath>");

const T0 = "2030-01-01T00:00:00.000Z";

function send(message) {
  if (typeof process.send === "function") process.send(message);
}

function waitForKill() {
  // Keep the event loop alive; the parent sends SIGKILL.
  setInterval(() => {}, 60_000);
}

const repo = new Repository(dbPath);
repo.createUser({
  id: "usr_crash",
  email: "crash-writer@example.test",
  name: "Crash Writer",
  passwordHash: "not-used",
  createdAt: T0,
});

function writeWorkspaceAndToken(prefix, i) {
  const workspaceId = `ws_${prefix}_${i}`;
  const tokenId = `tok_${prefix}_${i}`;
  repo.createWorkspace({
    id: workspaceId,
    name: `Workspace ${prefix} ${i}`,
    slug: `workspace-${prefix}-${i}`,
    createdBy: "usr_crash",
    createdAt: T0,
  });
  repo.createApiToken({
    id: tokenId,
    workspaceId,
    name: `token ${prefix} ${i}`,
    tokenPrefix: "drg_test",
    tokenHash: `hash_${prefix}_${i}`,
    role: "owner",
    createdBy: "usr_crash",
    createdAt: T0,
  });
  return { workspaceId, tokenId, eventId: `evt_${prefix}_${i}` };
}

function writeBundle(prefix, i) {
  const ids = writeWorkspaceAndToken(prefix, i);
  repo.appendEvent({
    id: ids.eventId,
    workspaceId: ids.workspaceId,
    type: "crash.bundle",
    payloadJson: JSON.stringify({ i, padding: "x".repeat(64 * 1024) }),
    createdAt: T0,
  });
  return ids;
}

if (mode === "uncommitted") {
  repo.db.exec("BEGIN IMMEDIATE");
  const ids = writeWorkspaceAndToken("uncommitted", 1);
  send({ phase: "mid-write", ...ids });
  waitForKill();
} else if (mode === "committed") {
  let ids;
  repo.transaction(() => {
    ids = writeBundle("committed", 1);
  });
  send({ phase: "committed", ...ids });
  waitForKill();
} else if (mode === "loop") {
  for (let i = 1; i <= 10_000; i += 1) {
    send({ phase: "begin", i });
    let ids;
    repo.transaction(() => {
      ids = writeBundle("loop", i);
    });
    send({ phase: "committed", i, ...ids });
  }
} else if (mode === "workspace-orphan") {
  repo.addMember = (input) => {
    send({ phase: "between-workspace-and-member", workspaceId: input.workspaceId });
    // Block synchronously until SIGKILL: the workspace INSERT has already
    // autocommitted, and the membership INSERT must never run.
    for (;;) {}
  };
  repo.createWorkspace({
    id: "ws_orphan",
    name: "Orphan",
    slug: "orphan",
    createdBy: "usr_crash",
    createdAt: T0,
  });
} else {
  throw new Error(`unknown mode ${mode}`);
}
