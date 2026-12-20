/**
 * Deterministic SQL / schema migration audit for fixture files.
 *
 * Flags missing index coverage for WHERE predicates, full-table scan
 * patterns, destructive migrations without an explicit safety marker, and
 * unbounded writes. Emits a suggested draft migration that is pending
 * approval and never applied automatically.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  createOptimizationDraft,
  sha256Hex,
  type OptimizationDraft,
} from "./approval.js";

export interface SqlSource {
  path: string;
  content: string;
}

export type DbRule =
  | "missing_index"
  | "full_table_scan"
  | "destructive_migration"
  | "unbounded_write";

export interface DbFinding {
  id: string;
  rule: DbRule;
  severity: "high" | "medium" | "low";
  path: string;
  line: number;
  message: string;
  evidence: string;
  suggestion: string;
}

export interface DbAuditResult {
  findings: DbFinding[];
  riskFlags: string[];
  draft: OptimizationDraft;
  summary: string;
}

/** Replace SQL comments with spaces while preserving offsets and newlines. */
function stripSqlComments(sql: string): string {
  const chars = sql.split("");
  let index = 0;
  let quote: string | null = null;
  while (index < sql.length) {
    const ch = sql[index]!;
    const next = sql[index + 1];
    if (quote !== null) {
      if (ch === quote) {
        if (next === quote) {
          index += 2;
          continue;
        }
        quote = null;
      }
      index += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      index += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      while (index < sql.length && sql[index] !== "\n") {
        chars[index] = " ";
        index += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      chars[index] = " ";
      chars[index + 1] = " ";
      index += 2;
      while (index < sql.length && !(sql[index] === "*" && sql[index + 1] === "/")) {
        if (sql[index] !== "\n") chars[index] = " ";
        index += 1;
      }
      if (index < sql.length) {
        chars[index] = " ";
        chars[index + 1] = " ";
        index += 2;
      }
      continue;
    }
    index += 1;
  }
  return chars.join("");
}

function normalizeTable(raw: string): string {
  return raw
    .replace(/["`]/g, "")
    .toLowerCase()
    .split(".")
    .pop()!
    .trim();
}

function normalizeColumn(raw: string): string {
  const cleaned = raw.replace(/["`]/g, "").trim().toLowerCase();
  const match = /^[a-z_][a-z0-9_]*/.exec(cleaned);
  return match ? match[0] : cleaned;
}

interface Statement {
  path: string;
  raw: string;
  cleaned: string;
  line: number;
}

function splitStatements(path: string, content: string): Statement[] {
  const cleanedAll = stripSqlComments(content);
  const statements: Statement[] = [];
  let start = 0;
  const push = (end: number): void => {
    const cleaned = cleanedAll.slice(start, end);
    if (cleaned.trim().length === 0) return;
    const leading = cleaned.length - cleaned.trimStart().length;
    const line = 1 + (cleanedAll.slice(0, start + leading).match(/\n/g)?.length ?? 0);
    statements.push({
      path,
      raw: content.slice(start, end),
      cleaned: cleaned.trim(),
      line,
    });
  };
  for (let index = 0; index < cleanedAll.length; index += 1) {
    if (cleanedAll[index] === ";") {
      push(index);
      start = index + 1;
    }
  }
  if (start < cleanedAll.length) push(cleanedAll.length);
  return statements;
}

const STOPWORDS = new Set([
  "and",
  "or",
  "not",
  "null",
  "true",
  "false",
  "select",
  "from",
  "where",
  "between",
  "like",
  "in",
  "is",
]);

function collectIndexCoverage(statements: Statement[]): Map<string, Set<string>> {
  const coverage = new Map<string, Set<string>>();
  const add = (tableRaw: string, columnsRaw: string): void => {
    const table = normalizeTable(tableRaw);
    if (!coverage.has(table)) coverage.set(table, new Set());
    const first = columnsRaw.split(",")[0] ?? "";
    const column = normalizeColumn(first);
    if (column) coverage.get(table)!.add(column);
  };
  const indexRe =
    /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?[A-Za-z0-9_."]+\s+ON\s+(?:ONLY\s+)?([A-Za-z0-9_."]+)\s*(?:USING\s+[A-Za-z0-9_]+\s*)?\(([^)]*)\)/gi;
  const constraintRe =
    /ALTER\s+TABLE\s+(?:ONLY\s+)?([A-Za-z0-9_."]+)\s+ADD\s+(?:CONSTRAINT\s+[A-Za-z0-9_."]+\s+)?(?:PRIMARY\s+KEY|UNIQUE)\s*\(([^)]*)\)/gi;
  for (const statement of statements) {
    for (const match of statement.cleaned.matchAll(indexRe)) {
      add(match[1]!, match[2]!);
    }
    for (const match of statement.cleaned.matchAll(constraintRe)) {
      add(match[1]!, match[2]!);
    }
  }
  return coverage;
}

function safeIdentifier(value: string): string {
  return value.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "x";
}

function hasSafetyMarker(raw: string): boolean {
  return /--\s*safety:\s*(backup|expand-contract|approved)\b/i.test(raw)
    || /\/\*\s*safety:\s*(backup|expand-contract|approved)\b/i.test(raw);
}

/** Audit a set of SQL/migration fixture files deterministically. */
export function auditDatabaseFiles(sources: readonly SqlSource[]): DbAuditResult {
  const sorted = [...sources].sort((a, b) => a.path.localeCompare(b.path));
  const statements = sorted.flatMap((source) => splitStatements(source.path, source.content));
  const coverage = collectIndexCoverage(statements);
  const findings: DbFinding[] = [];
  const draftIndexes = new Set<string>();
  const draftNotes: string[] = [];

  for (const statement of statements) {
    const sql = statement.cleaned;
    const firstWord = /^([A-Za-z]+)/.exec(sql)?.[1]?.toUpperCase() ?? "";
    const evidence = sql.replace(/\s+/g, " ").slice(0, 160);

    if (firstWord === "SELECT") {
      const fromMatch = /\bFROM\s+([A-Za-z0-9_."]+)/i.exec(sql);
      if (fromMatch) {
        const tableRaw = fromMatch[1]!;
        const table = normalizeTable(tableRaw);
        const whereMatch =
          /\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|\bOFFSET\b|\bRETURNING\b|$)/i.exec(sql);
        const hasWhere = whereMatch !== null;
        const hasLimit = /\bLIMIT\b/i.test(sql);
        const selectStar = /^SELECT\s+\*/i.test(sql);
        const leadingWildcard = /\bLIKE\s+['"]%/i.test(sql);

        if (!hasWhere && !hasLimit) {
          findings.push({
            id: `${statement.path}:${statement.line}:full_table_scan`,
            rule: "full_table_scan",
            severity: "high",
            path: statement.path,
            line: statement.line,
            message: `SELECT on ${tableRaw} has no WHERE or LIMIT predicate (full-table scan)`,
            evidence,
            suggestion: `Add a selective WHERE predicate and LIMIT, or paginate on an indexed key for ${tableRaw}.`,
          });
        } else if (selectStar && !hasLimit) {
          findings.push({
            id: `${statement.path}:${statement.line}:full_table_scan`,
            rule: "full_table_scan",
            severity: "medium",
            path: statement.path,
            line: statement.line,
            message: `SELECT * on ${tableRaw} projects every column without a LIMIT`,
            evidence,
            suggestion: "Project only required columns and bound the result with LIMIT.",
          });
        } else if (leadingWildcard) {
          findings.push({
            id: `${statement.path}:${statement.line}:full_table_scan`,
            rule: "full_table_scan",
            severity: "medium",
            path: statement.path,
            line: statement.line,
            message: `Leading wildcard LIKE on ${tableRaw} prevents index use`,
            evidence,
            suggestion: "Use a prefix search, trigram/full-text index, or an indexed range predicate.",
          });
        }

        if (whereMatch) {
          const columns = new Set<string>();
          const columnRe =
            /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|!=|<>|>=|<=|>|<|\bLIKE\b|\bIN\b|\bIS\b|\bBETWEEN\b)/gi;
          for (const match of whereMatch[1]!.matchAll(columnRe)) {
            const column = normalizeColumn(match[1]!);
            if (column && !STOPWORDS.has(column)) columns.add(column);
          }
          const tableCoverage = coverage.get(table) ?? new Set<string>();
          for (const column of [...columns].sort()) {
            if (tableCoverage.has(column)) continue;
            const indexName = `idx_${safeIdentifier(table)}_${safeIdentifier(column)}`;
            const suggestion = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${indexName} ON ${tableRaw} (${column});`;
            findings.push({
              id: `${statement.path}:${statement.line}:missing_index:${table}.${column}`,
              rule: "missing_index",
              severity: "medium",
              path: statement.path,
              line: statement.line,
              message: `WHERE predicate on ${tableRaw}.${column} has no supporting index`,
              evidence,
              suggestion,
            });
            draftIndexes.add(suggestion);
          }
        }
      }
    }

    if (hasSafetyMarker(statement.raw)) continue;

    const destructive: Array<{ pattern: RegExp; label: string; suggestion: string }> = [
      {
        pattern: /^DROP\s+(?:TABLE|COLUMN|DATABASE|SCHEMA|INDEX)\b/i,
        label: "DROP statement",
        suggestion:
          "Expand-contract: stop reads/writes, keep a backup, rename to *_deprecated, wait one release, then drop.",
      },
      {
        pattern: /^TRUNCATE\b/i,
        label: "TRUNCATE statement",
        suggestion: "Archive or back up rows first; prefer batched DELETE with a WHERE predicate.",
      },
      {
        pattern: /\bALTER\s+TABLE\b[\s\S]*\bDROP\s+(?:COLUMN|CONSTRAINT)\b/i,
        label: "ALTER TABLE DROP",
        suggestion:
          "Expand-contract: add the replacement column/constraint, backfill and dual-write, switch reads, then drop later.",
      },
      {
        pattern: /\bALTER\s+TABLE\b[\s\S]*\bALTER\s+COLUMN\b[\s\S]*\bTYPE\b/i,
        label: "ALTER COLUMN TYPE",
        suggestion:
          "Add a new column with the target type, backfill in batches, dual-write, then swap and drop after verification.",
      },
      {
        pattern: /\bALTER\s+TABLE\b[\s\S]*\bRENAME\s+(?:COLUMN|TO)\b/i,
        label: "ALTER TABLE RENAME",
        suggestion: "Add the new name as a compatibility view/column, migrate callers, then remove the old name.",
      },
    ];
    for (const item of destructive) {
      if (!item.pattern.test(sql)) continue;
      findings.push({
        id: `${statement.path}:${statement.line}:destructive_migration:${safeIdentifier(item.label)}`,
        rule: "destructive_migration",
        severity: "high",
        path: statement.path,
        line: statement.line,
        message: `Destructive migration without safety marker: ${item.label}`,
        evidence,
        suggestion: item.suggestion,
      });
      draftNotes.push(`-- destructive: ${statement.path}:${statement.line} ${item.label}`);
      draftNotes.push(`-- safe plan: ${item.suggestion}`);
    }

    if (/^(?:DELETE\s+FROM|UPDATE)\b/i.test(sql) && !/\bWHERE\b/i.test(sql)) {
      const kind = firstWord;
      findings.push({
        id: `${statement.path}:${statement.line}:unbounded_write:${kind.toLowerCase()}`,
        rule: "unbounded_write",
        severity: "high",
        path: statement.path,
        line: statement.line,
        message: `Unbounded ${kind} without WHERE clause`,
        evidence,
        suggestion: `Add a WHERE predicate or batch by primary key before running ${kind}.`,
      });
      draftNotes.push(`-- unbounded write: ${statement.path}:${statement.line} ${kind}`);
    }
  }

  const riskFlags = [...new Set(findings.map((finding) => finding.rule))].sort();
  const lines: string[] = [
    "-- Dirgha optimizer draft migration (approval required)",
    "-- Deterministic draft; review before applying. Never auto-applied or pushed.",
  ];
  if (draftIndexes.size > 0) {
    lines.push("", "-- Suggested indexes (CONCURRENTLY outside a transaction block):");
    for (const statement of [...draftIndexes].sort()) lines.push(statement);
  }
  if (draftNotes.length > 0) {
    lines.push("", "-- Destructive / unbounded changes require an expand-contract plan:");
    lines.push(...draftNotes);
  }
  if (findings.length === 0) lines.push("-- No schema risks detected.");
  const content = `${lines.join("\n")}\n`;
  const digestSeed = sha256Hex(findings.map((finding) => finding.id).sort().join("\n")).slice(0, 12);
  const draft = createOptimizationDraft({
    draftId: `db-${digestSeed}`,
    title: "Schema / migration audit draft",
    filename: "optimizer-draft.sql",
    content,
    notes: [
      `${findings.length} finding(s): ${riskFlags.join(", ") || "none"}`,
      "Pending approval; never auto-applied or pushed.",
    ],
  });
  const summary = findings.length === 0
    ? "0 DB findings"
    : `${findings.length} DB finding(s): ${riskFlags.map((flag) => `${flag}=${findings.filter((f) => f.rule === flag).length}`).join(", ")}`;

  return { findings, riskFlags, draft, summary };
}

async function walkSql(root: string, dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      await walkSql(root, full, out);
    } else if (entry.isFile() && /\.sql$/i.test(entry.name)) {
      out.push(relative(root, full).split(sep).join("/"));
    }
  }
}

/** Read all `.sql` files under `root` (sorted) and audit them. */
export async function auditDatabaseDirectory(root: string): Promise<DbAuditResult> {
  const paths: string[] = [];
  await walkSql(root, root, paths);
  const sources: SqlSource[] = [];
  for (const path of paths) {
    sources.push({ path, content: await readFile(join(root, path), "utf8") });
  }
  return auditDatabaseFiles(sources);
}
