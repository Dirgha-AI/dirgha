import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportAuditLog, writeAuditExport } from "../export.js";
import { auditSubcommand } from "../../cli/subcommands/audit.js";
import { appendAudit } from "../writer.js";
import { defaultAuditPath } from "../export.js";

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("audit export", () => {
  it("exports filtered audit entries as NDJSON and JSON, skipping malformed lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-audit-export-"));
    tempDirs.push(dir);
    const path = join(dir, "events.jsonl");
    const entries = [
      { ts: "2026-12-19T00:00:00.000Z", kind: "tool", summary: "tool ran" },
      { ts: "2026-12-19T00:01:00.000Z", kind: "escalation", summary: "budget cap" },
      { ts: "2026-12-19T00:02:00.000Z", kind: "tool", summary: "tool again" },
    ];
    writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n{bad json\n", "utf8");

    const ndjson = exportAuditLog({ path });
    expect(ndjson.count).toBe(3);
    expect(ndjson.content.trim().split("\n")).toHaveLength(3);

    const json = exportAuditLog({ path, format: "json", kinds: ["escalation"] });
    expect(json.count).toBe(1);
    const parsed = JSON.parse(json.content);
    expect(parsed[0].kind).toBe("escalation");

    const since = exportAuditLog({ path, since: "2026-12-19T00:01:00.000Z" });
    expect(since.count).toBe(2);

    const out = join(dir, "out", "audit.ndjson");
    writeAuditExport(out, ndjson.content);
    expect(readFileSync(out, "utf8")).toBe(ndjson.content);
  });

  it("writes and exports through the CLI subcommand", async () => {
    await appendAudit({ kind: "escalation", actor: "s1", summary: "budget max_tokens", cap: "max_tokens" });
    // appendAudit writes to the hermetic HOME audit log.
    const onDisk = readFileSync(defaultAuditPath(), "utf8");
    expect(onDisk).toContain("max_tokens");

    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const code = await auditSubcommand.run(["export", "--format=json", "--filter=escalation"]);
    expect(code).toBe(0);
    const parsed = JSON.parse(chunks.join(""));
    expect(parsed.some((e: any) => e.kind === "escalation" && e.cap === "max_tokens")).toBe(true);
  });
});
