import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ElnStore, buildElnArchive, exportElnAudit, runCli, } from "../src/index.js";
const testsDir = fileURLToPath(new URL(".", import.meta.url));
let scratch;
beforeEach(async () => {
    scratch = await mkdtemp(join(testsDir, ".tmp-"));
});
afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
});
async function cli(args) {
    const lines = [];
    const errors = [];
    const output = { log: (line) => lines.push(line), error: (line) => errors.push(line) };
    const code = await runCli(args, output);
    return { code, stdout: lines.length === 0 ? undefined : JSON.parse(lines.at(-1)) };
}
function store() {
    let tick = 0;
    const eln = new ElnStore({ clock: () => new Date(Date.UTC(2026, 11, 19, 15, 0, tick++)).toISOString() });
    eln.createRecord({
        record_id: "exp-1",
        kind: "experiment",
        title: "CLI export fixture",
        actor: { actor_id: "alice", roles: ["author"] },
        reason: "initial entry",
        content: { value: 1 },
    });
    eln.sign("exp-1", {
        actor: { actor_id: "alice", roles: ["author"] },
        meaning: "authored",
        components: ["a1", "a2"],
        reason: "submit",
    });
    return eln;
}
describe("ELN CLI validation commands", () => {
    it("validates a .eln archive and an audit export", async () => {
        const eln = store();
        const archivePath = join(scratch, "study.eln");
        await writeFile(archivePath, buildElnArchive(eln, { name: "CLI study", exported_at: "2026-12-19T15:05:00.000Z", allowUnsigned: true }));
        const archiveResult = await cli(["eln", "validate", archivePath, "--allow-unsigned"]);
        expect(archiveResult.code).toBe(0);
        expect(archiveResult.stdout).toMatchObject({ valid: true, errors: [] });
        const audit = exportElnAudit(eln.auditTrail(), { allowUnsigned: true });
        const jsonlPath = join(scratch, "audit.jsonl");
        const manifestPath = join(scratch, "audit-manifest.json");
        await writeFile(jsonlPath, audit.jsonl, "utf8");
        await writeFile(manifestPath, JSON.stringify(audit.manifest), "utf8");
        const auditResult = await cli(["audit", "verify", jsonlPath, manifestPath, "--allow-unsigned"]);
        expect(auditResult.code).toBe(0);
        expect(auditResult.stdout).toEqual({ valid: true, errors: [] });
        const tamperedPath = join(scratch, "tampered.jsonl");
        await writeFile(tamperedPath, audit.jsonl.replace("initial entry", "forged entry"), "utf8");
        const tamperedResult = await cli(["audit", "verify", tamperedPath, manifestPath, "--allow-unsigned"]);
        expect(tamperedResult.code).toBe(1);
        expect(tamperedResult.stdout).toMatchObject({ valid: false });
    });
    it("fails closed on a tampered archive and reports usage errors", async () => {
        const archivePath = join(scratch, "study.eln");
        const bytes = Buffer.from(buildElnArchive(store(), { name: "CLI study", exported_at: "2026-12-19T15:05:00.000Z", allowUnsigned: true }));
        const index = bytes.indexOf(Buffer.from("CLI export fixture"));
        bytes[index] = 0x58;
        await writeFile(archivePath, bytes);
        const result = await cli(["eln", "validate", archivePath, "--allow-unsigned"]);
        expect(result.code).toBe(1);
        expect(result.stdout).toMatchObject({ valid: false });
        expect((await cli(["eln", "validate"])).code).toBe(2);
        expect((await cli(["audit", "verify", join(scratch, "missing.jsonl"), join(scratch, "missing.json"), "--allow-unsigned"])).code).toBe(2);
    });
});
