import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const doc = () => readFileSync(join(repoRoot, "docs", "arniko-w2-final-rulings.md"), "utf8");

describe("Arniko W2 FINAL rulings document", () => {
  it("records both rulings as recommendations with Kimi's input", () => {
    const text = doc();
    expect(text).toContain("# Arniko W2 FINAL rulings");
    expect(text).toMatch(/recommendations for a Captain and owner ruling/i);
    expect(text).toMatch(/Kimi K3\.1 Pro/);
    expect(text).toContain("a0ec5003-cd57-4f13-bd12-9b9355c88cd0");
  });

  it("limits pre-open fetch to allowlisted metadata and forbids FINAL bytes", () => {
    const text = doc();
    expect(text).toMatch(/commit tree SHA/i);
    expect(text).toMatch(/fork\/mirror/);
    expect(text).toMatch(/labels, results/i);
    expect(text).toMatch(/snapshot_sha256/);
    expect(text).toMatch(/`FINAL_OPENED`/);
  });

  it("covers licence, retention, deletion and the D6 owner gate", () => {
    const text = doc().toLowerCase();
    for (const term of ["authorization_expiry_utc", "retention_terms", "licence", "deletion", "d6"]) {
      expect(text).toContain(term.toLowerCase());
    }
    expect(text).toMatch(/owner/);
  });
});
