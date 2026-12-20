import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditDatabaseDirectory, auditDatabaseFiles, type SqlSource } from "../index.js";

const sources: SqlSource[] = [
  {
    path: "migrations/001_schema.sql",
    content: `CREATE TABLE users (
  id integer PRIMARY KEY,
  email text NOT NULL,
  tenant_id integer NOT NULL,
  legacy text
);

CREATE INDEX idx_users_tenant ON users (tenant_id);
`,
  },
  {
    path: "queries/slow.sql",
    content: `-- slow query fixture
SELECT id, email FROM users WHERE tenant_id = 7;
SELECT id, email FROM users WHERE email = 'a@example.invalid';
SELECT * FROM orders;
SELECT id FROM events WHERE name LIKE '%needle';
`,
  },
  {
    path: "migrations/002_destructive.sql",
    content: `ALTER TABLE users DROP COLUMN legacy;
DELETE FROM sessions;
DROP TABLE old_events;
ALTER TABLE users ADD COLUMN bio text;
`,
  },
  {
    path: "migrations/003_safe.sql",
    content: `-- safety: expand-contract approved backup
ALTER TABLE users DROP COLUMN deprecated_col;
`,
  },
];

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("DB/schema migration audit", () => {
  it("flags missing indexes, full-table scans, destructive migrations and unbounded writes", () => {
    const result = auditDatabaseFiles(sources);
    const rules = new Set(result.findings.map((finding) => finding.rule));
    expect(rules).toEqual(
      new Set(["missing_index", "full_table_scan", "destructive_migration", "unbounded_write"]),
    );
    expect(result.riskFlags).toEqual([
      "destructive_migration",
      "full_table_scan",
      "missing_index",
      "unbounded_write",
    ]);

    const missing = result.findings.find((finding) => finding.rule === "missing_index");
    expect(missing?.path).toBe("queries/slow.sql");
    expect(missing?.message).toContain("users.email");
    expect(missing?.suggestion).toBe(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email ON users (email);",
    );
    // tenant_id is covered by the migration index, so it is not flagged.
    expect(result.findings.some((finding) => finding.message.includes("users.tenant_id"))).toBe(false);

    const fullScan = result.findings.find(
      (finding) => finding.rule === "full_table_scan" && finding.evidence.includes("FROM orders"),
    );
    expect(fullScan?.severity).toBe("high");
    expect(fullScan?.suggestion).toContain("WHERE");

    const destructive = result.findings.filter((finding) => finding.rule === "destructive_migration");
    expect(destructive.length).toBe(2); // DROP COLUMN and DROP TABLE; safe-marker file excluded
    expect(destructive.some((finding) => finding.path === "migrations/003_safe.sql")).toBe(false);
    expect(destructive.every((finding) => finding.suggestion.length > 0)).toBe(true);

    const unbounded = result.findings.find((finding) => finding.rule === "unbounded_write");
    expect(unbounded?.evidence).toContain("DELETE FROM sessions");
    expect(unbounded?.severity).toBe("high");
  });

  it("emits a deterministic draft migration pending approval with suggested indexes and plans", () => {
    const first = auditDatabaseFiles(sources);
    const second = auditDatabaseFiles([...sources].reverse());
    expect(first).toEqual(second);
    const draft = first.draft;
    expect(draft.status).toBe("pending_approval");
    expect(draft.approvalRequired).toBe(true);
    expect(draft.applied).toBe(false);
    expect(draft.pushed).toBe(false);
    expect(draft.filename).toBe("optimizer-draft.sql");
    expect(draft.content).toContain(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email ON users (email);",
    );
    expect(draft.content).toContain("Destructive / unbounded changes require an expand-contract plan");
    expect(draft.content).toContain("expand-contract");
    expect(first.summary).toContain("missing_index=2");
  });

  it("audits a fixture directory recursively in sorted order", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-db-audit-"));
    tempDirs.push(root);
    await mkdir(join(root, "migrations"), { recursive: true });
    await writeFile(
      join(root, "migrations/001.sql"),
      "SELECT * FROM widgets;\nTRUNCATE TABLE scratch;\n",
      "utf8",
    );
    const result = await auditDatabaseDirectory(root);
    expect(result.findings.map((finding) => finding.rule).sort()).toEqual([
      "destructive_migration",
      "full_table_scan",
    ]);
    expect(result.draft.status).toBe("pending_approval");
  });
});
