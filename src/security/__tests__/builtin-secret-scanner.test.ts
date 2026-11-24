import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  scanDirectoryForSecrets,
  scanTextForSecrets,
} from "../builtin-secret-scanner.js";

// Assembled at runtime so no credential-shaped literal lives in the repository.
const AWS = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
const GH_PAT = ["ghp_", "a".repeat(36)].join("");
const ANTHROPIC = ["sk-ant-", "b".repeat(24)].join("");
const OPENROUTER = ["sk-or-v1-", "c".repeat(32)].join("");
const OPENAI = ["sk-proj-", "d".repeat(24)].join("");
const STRIPE = ["sk_live_", "e".repeat(24)].join("");
const SLACK = ["xoxb-", "1234567890-", "abcdefghijkl"].join("");
const GOOGLE = ["AIza", "f".repeat(35)].join("");
const PEM = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
const GENERIC = `API_KEY = "${"g".repeat(24)}"`;

describe("scanTextForSecrets rules", () => {
  it.each([
    [AWS, "builtin-aws-access-key"],
    [GH_PAT, "builtin-github-pat"],
    [ANTHROPIC, "builtin-anthropic-key"],
    [OPENROUTER, "builtin-openrouter-key"],
    [OPENAI, "builtin-openai-or-stripe-key"],
    [STRIPE, "builtin-openai-or-stripe-key"],
    [SLACK, "builtin-slack-token"],
    [GOOGLE, "builtin-google-api-key"],
    [PEM, "builtin-private-key-header"],
  ])("detects %s", (secret, ruleId) => {
    const findings = scanTextForSecrets(`const value = "${secret}";`);
    expect(findings.map((f) => f.ruleId)).toContain(ruleId);
    expect(findings[0].scanner).toBe("dirgha-builtin-secrets");
    expect(findings[0].severity).toBe("error");
  });

  it("flags generic assignments as warnings and ignores short values", () => {
    expect(scanTextForSecrets(GENERIC)).toEqual([
      expect.objectContaining({
        ruleId: "builtin-generic-secret-assignment",
        severity: "warning",
      }),
    ]);
    expect(scanTextForSecrets('API_KEY = "short"')).toEqual([]);
  });

  it("never leaks the matched literal in the message or redactedMatch", () => {
    const [finding] = scanTextForSecrets(`token=${AWS}`);
    expect(finding.message).not.toContain(AWS);
    expect(finding.redactedMatch).not.toContain(AWS);
    expect(finding.redactedMatch).toBe(`${AWS.slice(0, 6)}…${AWS.slice(-3)}`);
    expect(finding.message).toContain(finding.redactedMatch);
  });

  it("ignores inline suppressions and documented placeholders", () => {
    for (const line of [
      `API_KEY="${"h".repeat(24)}" # dirgha-ignore-secret`,
      `SECRET_KEY="${"i".repeat(24)}" example_key`,
      `API_KEY="${"j".repeat(24)}" your_api_key`,
      `API_KEY="${"k".repeat(24)}" placeholder`,
    ]) {
      expect(scanTextForSecrets(line)).toEqual([]);
    }
    expect(scanTextForSecrets(`API_KEY="${"l".repeat(24)}" changeme`)).not.toEqual([]);
  });

  it("reports 1-based line numbers, CRLF handling and the file label", () => {
    const text = `first line\r\n${AWS}\r\nlast`;
    const findings = scanTextForSecrets(text, "src/config.ts");
    expect(findings).toHaveLength(1);
    expect(findings[0].line).toBe(2);
    expect(findings[0].file).toBe("src/config.ts");
  });

  it("returns nothing for empty input and ordinary code", () => {
    expect(scanTextForSecrets("")).toEqual([]);
    expect(scanTextForSecrets("const x = 1;\nexport default x;")).toEqual([]);
  });
});

describe("scanDirectoryForSecrets", () => {
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dirgha-secrets-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("scans nested files and reports forward-slash relative paths", () => {
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    writeFileSync(join(root, "src", "deep", "leak.ts"), `const k = "${AWS}";`);
    writeFileSync(join(root, "clean.ts"), "const ok = true;");

    const { filesScanned, findings } = scanDirectoryForSecrets(root);

    expect(filesScanned).toBe(2);
    expect(findings).toHaveLength(1);
    expect(findings[0].file).toBe("src/deep/leak.ts");
    expect(findings[0].line).toBe(1);
  });

  it("skips ignored directories, binaries, NUL files and oversized files", () => {
    writeFileSync(join(root, "clean.ts"), "ok");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "leak.js"), `"${AWS}"`);
    writeFileSync(join(root, "image.png"), `"${AWS}"`);
    writeFileSync(join(root, "binary.dat"), `x\u0000${AWS}`);
    writeFileSync(join(root, "big.txt"), "x".repeat(512 * 1024 + 1) + AWS);

    const { findings, filesScanned } = scanDirectoryForSecrets(root);

    expect(findings).toEqual([]);
    expect(filesScanned).toBe(1);
  });

  it("honours excludeTests", () => {
    mkdirSync(join(root, "__tests__"));
    writeFileSync(join(root, "__tests__", "fixture.ts"), `"${AWS}"`);
    writeFileSync(join(root, "app.spec.ts"), `"${AWS}"`);

    expect(scanDirectoryForSecrets(root).findings).toHaveLength(2);
    expect(scanDirectoryForSecrets(root, { excludeTests: true }).findings).toEqual([]);
  });

  it("stops after maxFiles", () => {
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(root, `f${i}.ts`), `"${AWS}"`);
    }
    const result = scanDirectoryForSecrets(root, { maxFiles: 1 });
    expect(result.filesScanned).toBeLessThanOrEqual(1);
  });

  it("does not follow symlinks", () => {
    const outside = mkdtempSync(join(tmpdir(), "dirgha-outside-"));
    writeFileSync(join(outside, "secret.ts"), `"${AWS}"`);
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "ok.ts"), "ok");
    try {
      symlinkSync(outside, join(root, "linked"));
    } catch {
      rmSync(outside, { recursive: true, force: true });
      return;
    }
    const { findings } = scanDirectoryForSecrets(root);
    expect(findings).toEqual([]);
    rmSync(outside, { recursive: true, force: true });
  });
});
