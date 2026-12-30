/**
 * Crash recovery against the real SQLite store.
 *
 * Each test starts a real child process, writes through the real Repository,
 * kills it with SIGKILL at a point the child signals over IPC, reopens the
 * same file and checks the state is consistent: integrity_check ok,
 * foreign_key_check empty, uncommitted work absent, committed multi-table
 * writes durable, and a killed write loop a contiguous prefix of whole bundles.
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Repository } from "../src/db/repository.ts";
import { MIGRATIONS } from "../src/db/schema.ts";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const writerPath = join(packageRoot, "test", "fixtures", "crash-writer.mjs");
const T0 = "2030-01-01T00:00:00.000Z";

function tempDb(label: string): { dbPath: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), `dirgha-cp-crash-${label}-`));
  return { dbPath: join(dir, "control-plane.sqlite"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function countRows(repo: Repository, table: string, where = "", ...params: Array<string | number>): number {
  const row = repo.db.prepare(`SELECT COUNT(*) AS count FROM ${table} ${where}`).get(...params) as
    | { count?: number }
    | undefined;
  return Number(row?.count ?? 0);
}

function assertDatabaseHealthy(repo: Repository): void {
  const integrity = repo.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check?: string }>;
  assert.deepEqual(integrity.map((row) => row.integrity_check), ["ok"], "SQLite integrity_check after crash");
  assert.deepEqual(repo.db.prepare("PRAGMA foreign_key_check").all(), [], "no foreign key violations after crash");
  const journal = repo.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
  assert.equal(String(journal?.journal_mode).toLowerCase(), "wal");
  const version = repo.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  assert.equal(Number(version?.user_version), MIGRATIONS.length);
}

interface WriterMessage {
  phase: string;
  i?: number;
  workspaceId?: string;
  tokenId?: string;
  eventId?: string;
}

interface WriterHandle {
  stderr(): string;
  waitFor(predicate: (message: WriterMessage) => boolean, label: string): Promise<WriterMessage>;
  killAndWait(): Promise<void>;
}

function spawnWriter(mode: string, dbPath: string): WriterHandle {
  const child: ChildProcess = spawn(process.execPath, [writerPath, mode, dbPath], {
    cwd: packageRoot,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const messages: WriterMessage[] = [];
  const waiters: Array<{ predicate: (message: WriterMessage) => boolean; resolve: (m: WriterMessage) => void; reject: (e: Error) => void }> = [];
  let stderr = "";
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exitWaiters: Array<() => void> = [];
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.on("message", (raw: unknown) => {
    const message = raw as WriterMessage;
    messages.push(message);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]?.predicate(message)) waiters.splice(i, 1)[0]?.resolve(message);
    }
  });
  child.once("exit", (code, signal) => {
    exit = { code, signal };
    for (const waiter of waiters.splice(0)) {
      waiter.reject(new Error(`crash writer exited before the expected message (${code}/${signal}): ${stderr}`));
    }
    for (const resolve of exitWaiters.splice(0)) resolve();
  });
  child.once("error", (error) => {
    exit = { code: null, signal: null };
    for (const waiter of waiters.splice(0)) waiter.reject(error);
    for (const resolve of exitWaiters.splice(0)) resolve();
  });
  return {
    stderr: () => stderr,
    waitFor(predicate, label) {
      const found = messages.find(predicate);
      if (found) return Promise.resolve(found);
      if (exit) return Promise.reject(new Error(`crash writer exited before "${label}": ${stderr}`));
      return new Promise<WriterMessage>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for "${label}": ${stderr}`)), 15_000);
        waiters.push({
          predicate,
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
      });
    },
    async killAndWait() {
      if (exit) return;
      const exited = new Promise<void>((resolve) => exitWaiters.push(resolve));
      child.kill("SIGKILL");
      await exited;
    },
  };
}

describe("control-plane crash recovery", () => {
  it("rolls back an uncommitted transaction killed mid-write and reopens clean", async () => {
    const db = tempDb("uncommitted");
    const writer = spawnWriter("uncommitted", db.dbPath);
    try {
      const midWrite = await writer.waitFor((message) => message.phase === "mid-write", "mid-write");
      await writer.killAndWait();
      const repo = new Repository(db.dbPath);
      try {
        assertDatabaseHealthy(repo);
        assert.ok(repo.userById("usr_crash"), "the pre-transaction baseline user must survive");
        assert.equal(repo.workspaceById(midWrite.workspaceId as string), undefined, "uncommitted workspace must not appear");
        assert.equal(repo.apiTokenById(midWrite.tokenId as string), undefined, "uncommitted token must not appear");
        assert.deepEqual(repo.listWorkspacesForUser("usr_crash"), []);
        assert.equal(countRows(repo, "workspaces"), 0);
        assert.equal(countRows(repo, "workspace_members"), 0);
        assert.equal(countRows(repo, "api_tokens"), 0);
        assert.equal(countRows(repo, "events"), 0);
        repo.createWorkspace({
          id: "ws_after_recovery",
          name: "After recovery",
          slug: "after-recovery",
          createdBy: "usr_crash",
          createdAt: T0,
        });
        assert.equal(repo.memberRole("ws_after_recovery", "usr_crash"), "owner");
      } finally {
        repo.close();
      }
    } finally {
      await writer.killAndWait().catch(() => {});
      db.cleanup();
    }
  });

  it("keeps a committed multi-table write after SIGKILL without a clean close", async () => {
    const db = tempDb("committed");
    const writer = spawnWriter("committed", db.dbPath);
    try {
      const committed = await writer.waitFor((message) => message.phase === "committed", "committed");
      const { workspaceId, tokenId, eventId } = committed as { workspaceId: string; tokenId: string; eventId: string };
      await writer.killAndWait();
      const repo = new Repository(db.dbPath);
      try {
        assertDatabaseHealthy(repo);
        assert.equal(repo.workspaceById(workspaceId)?.name, "Workspace committed 1");
        assert.equal(repo.memberRole(workspaceId, "usr_crash"), "owner");
        const token = repo.apiTokenById(tokenId);
        assert.equal(token?.workspaceId, workspaceId);
        assert.equal(token?.role, "owner");
        const event = repo.db.prepare("SELECT id, workspace_id, type, seq FROM events WHERE id = ?").get(eventId) as
          | { id?: string; workspace_id?: string; type?: string; seq?: number }
          | undefined;
        assert.deepEqual(
          { id: event?.id, workspaceId: event?.workspace_id, type: event?.type, seq: event?.seq },
          { id: eventId, workspaceId, type: "crash.bundle", seq: 1 },
        );
        assert.deepEqual(
          repo.listWorkspacesForUser("usr_crash").map((row) => ({ id: row.id, role: row.role })),
          [{ id: workspaceId, role: "owner" }],
        );
      } finally {
        repo.close();
      }
      const reopened = new Repository(db.dbPath);
      try {
        assertDatabaseHealthy(reopened);
        assert.ok(reopened.workspaceById(workspaceId));
        assert.equal(countRows(reopened, "workspaces"), 1);
        assert.equal(countRows(reopened, "events"), 1);
      } finally {
        reopened.close();
      }
    } finally {
      await writer.killAndWait().catch(() => {});
      db.cleanup();
    }
  });

  it("leaves a contiguous prefix of whole bundles when killed in a write loop", async () => {
    for (let round = 0; round < 2; round += 1) {
      const db = tempDb(`loop-${round}`);
      const writer = spawnWriter("loop", db.dbPath);
      try {
        await writer.waitFor((message) => message.phase === "begin" && message.i === 3, "bundle 3 to begin");
        await writer.killAndWait();
        const repo = new Repository(db.dbPath);
        try {
          assertDatabaseHealthy(repo);
          const rows = repo.db.prepare("SELECT id FROM workspaces WHERE id LIKE 'ws_loop_%'").all() as Array<{ id?: string }>;
          const present = rows
            .map((row) => Number(/^ws_loop_(\d+)$/.exec(String(row.id))?.[1] ?? NaN))
            .sort((a, b) => a - b);
          assert.ok(present.length >= 2, `bundles 1..2 must be committed, saw ${JSON.stringify(present)}`);
          assert.deepEqual(
            present,
            Array.from({ length: present.length }, (_, index) => index + 1),
            "committed bundles must form a contiguous prefix",
          );
          const committedCount = present.length;
          for (let i = 1; i <= committedCount + 3; i += 1) {
            const expected = i <= committedCount;
            const workspaceId = `ws_loop_${i}`;
            assert.equal(Boolean(repo.workspaceById(workspaceId)), expected, `workspace bundle ${i}`);
            assert.equal(Boolean(repo.apiTokenById(`tok_loop_${i}`)), expected, `token bundle ${i}`);
            assert.equal(countRows(repo, "workspace_members", "WHERE workspace_id = ?", workspaceId), expected ? 1 : 0);
            assert.equal(countRows(repo, "events", "WHERE id = ?", `evt_loop_${i}`), expected ? 1 : 0);
            if (expected) {
              assert.equal(repo.apiTokenById(`tok_loop_${i}`)?.workspaceId, workspaceId);
              assert.equal(repo.memberRole(workspaceId, "usr_crash"), "owner");
              const event = repo.db
                .prepare("SELECT workspace_id, payload_json FROM events WHERE id = ?")
                .get(`evt_loop_${i}`) as { workspace_id?: string; payload_json?: string } | undefined;
              assert.equal(event?.workspace_id, workspaceId);
              assert.equal((JSON.parse(String(event?.payload_json)) as { i?: number }).i, i);
              const sequence = repo.db
                .prepare("SELECT last_seq FROM event_sequences WHERE workspace_id = ?")
                .get(workspaceId) as { last_seq?: number } | undefined;
              assert.equal(Number(sequence?.last_seq), 1);
            } else {
              assert.equal(countRows(repo, "event_sequences", "WHERE workspace_id = ?", workspaceId), 0);
            }
          }
          assert.equal(countRows(repo, "workspaces"), committedCount);
          assert.equal(countRows(repo, "workspace_members"), committedCount);
          assert.equal(countRows(repo, "api_tokens"), committedCount);
          assert.equal(countRows(repo, "events"), committedCount);
          repo.transaction(() => {
            repo.createWorkspace({
              id: "ws_loop_after",
              name: "After loop recovery",
              slug: "after-loop-recovery",
              createdBy: "usr_crash",
              createdAt: T0,
            });
          });
          assert.equal(repo.memberRole("ws_loop_after", "usr_crash"), "owner");
        } finally {
          repo.close();
        }
      } finally {
        await writer.killAndWait().catch(() => {});
        db.cleanup();
      }
    }
  });

  it(
    "creates the workspace row and its owner membership atomically",
    {
      todo:
        "Repository.createWorkspace runs two autocommit INSERTs (workspace, then owner membership); " +
        "SIGKILL between them leaves an orphan workspace. Wrap both in repo.transaction (SANC-423 gap).",
    },
    async () => {
      const db = tempDb("workspace-orphan");
      const writer = spawnWriter("workspace-orphan", db.dbPath);
      try {
        const between = await writer.waitFor(
          (message) => message.phase === "between-workspace-and-member",
          "between-workspace-and-member",
        );
        await writer.killAndWait();
        const repo = new Repository(db.dbPath);
        try {
          assertDatabaseHealthy(repo);
          const workspace = repo.workspaceById(between.workspaceId as string);
          if (workspace) {
            assert.equal(
              repo.memberRole(workspace.id, "usr_crash"),
              "owner",
              "a committed workspace row must never exist without its owner membership row",
            );
          }
        } finally {
          repo.close();
        }
      } finally {
        await writer.killAndWait().catch(() => {});
        db.cleanup();
      }
    },
  );
});
