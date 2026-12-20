import { describe, expect, it } from "vitest";

import { buildExport, sanitizeFilename, toCsv } from "./enterpriseExport";

describe("sanitizeFilename", () => {
  it("turns a path traversal into one harmless segment", () => {
    const name = sanitizeFilename("../../etc/passwd");
    expect(name).toBe("etc-passwd");
    expect(name).not.toContain("/");
    expect(name).not.toContain("\\");
  });

  it("drops control characters and collapses punctuation runs", () => {
    expect(sanitizeFilename("Acme \n\t ../ Workspace")).toBe("Acme-..-Workspace");
  });

  it("keeps ordinary names and strips a trailing dot", () => {
    expect(sanitizeFilename("dirgha-audit-log")).toBe("dirgha-audit-log");
    expect(sanitizeFilename("report.")).toBe("report");
  });

  it("escapes a reserved device name", () => {
    expect(sanitizeFilename("CON")).toBe("_CON");
    expect(sanitizeFilename("lpt1.json")).toBe("_lpt1.json");
  });

  it("folds accents rather than deleting the letters", () => {
    expect(sanitizeFilename("café-équipe")).toBe("cafe-equipe");
  });

  it("caps the length and falls back when nothing survives", () => {
    const long = sanitizeFilename("a".repeat(400));
    expect(long.length).toBe(96);
    expect(sanitizeFilename("///")).toBe("dirgha-export");
    expect(sanitizeFilename("", "audit")).toBe("audit");
  });
});

describe("toCsv", () => {
  it("writes a header and quotes only what RFC 4180 requires", () => {
    const csv = toCsv(
      [
        { id: "trc_1", reason: 'bad, "quoted"\nreason', count: 3, missing: null },
        { id: "trc_2", reason: "plain", count: 0, missing: undefined },
      ],
      ["id", "reason", "count", "missing"],
    );
    expect(csv.split("\n")[0]).toBe("id,reason,count,missing");
    expect(csv).toContain('trc_1,"bad, ""quoted""\nreason",3,');
    expect(csv).toContain("trc_2,plain,0,");
  });

  it("neutralizes text a spreadsheet would run as a formula", () => {
    const csv = toCsv([{ value: "=HYPERLINK(\"http://x\")" }, { value: "+1" }, { value: "-1" }, { value: "@x" }], ["value"]);
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain("'+1");
    expect(csv).toContain("'-1");
    expect(csv).toContain("'@x");
  });

  it("leaves real numbers alone", () => {
    const csv = toCsv([{ count: -1 }], ["count"]);
    expect(csv.trim().split("\n")[1]).toBe("-1");
  });
});

describe("buildExport", () => {
  const rows = [
    { id: "trc_1", createdAt: "2026-12-19T00:00:00.000Z", valid: false, verificationReason: "chain_broken" },
  ];
  const options = {
    workspaceName: "Acme / ../ Workspace",
    generatedAt: new Date("2026-12-19T10:20:30Z"),
  };

  it("builds a JSON file whose name carries the sanitized workspace and timestamp", () => {
    const file = buildExport("audit-log", "json", rows, options);
    expect(file.filename).toBe("dirgha-audit-log-Acme-..-Workspace-20261219-102030.json");
    expect(file.mimeType).toBe("application/json");
    const parsed = JSON.parse(file.content) as {
      schemaVersion: string;
      kind: string;
      rowCount: number;
      rows: Array<{ id: string }>;
    };
    expect(parsed.schemaVersion).toBe("dirgha.export.v1");
    expect(parsed.kind).toBe("audit-log");
    expect(parsed.rowCount).toBe(1);
    expect(parsed.rows[0]?.id).toBe("trc_1");
  });

  it("builds a CSV file with the audit columns", () => {
    const file = buildExport("audit-log", "csv", rows, options);
    expect(file.filename.endsWith(".csv")).toBe(true);
    expect(file.mimeType).toBe("text/csv");
    expect(file.content.split("\n")[0]).toContain("verificationReason");
    expect(file.content).toContain("chain_broken");
  });

  it("never lets a hostile workspace name introduce a separator", () => {
    for (const name of ["../../etc", "C:\\Windows\\system32", "a\u0000b", "..", "CON"]) {
      const file = buildExport("activity", "json", [], { ...options, workspaceName: name });
      expect(file.filename).not.toMatch(/[/\\\u0000]/);
      expect(file.filename.startsWith("dirgha-activity-")).toBe(true);
    }
  });
});
