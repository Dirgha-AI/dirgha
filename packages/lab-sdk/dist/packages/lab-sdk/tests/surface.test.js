/** Stable public surface of the Lab SDK: key APIs stay exported under these names. */
import { describe, expect, it } from "vitest";
import * as sdk from "../src/index.js";
const KEY_VALUES = [
    // simulation
    "WorkcellSimulator",
    "simulateCompiledProtocol",
    "verifyEventTrace",
    "canonicalJson",
    // ops
    "CalibrationStore",
    "InventoryStore",
    "ResourceScheduler",
    "WorkcellRegistry",
    "exportAuditLog",
    "verifyAuditExport",
    // fleet
    "aggregateFleetHealth",
    "sealFleetRelease",
    "verifyFleetRelease",
    "applyFleetRelease",
    "rollbackFleetRelease",
    // campaign
    "runCampaign",
    // console
    "classifySchema",
    "parseCliArgs",
    "runConsoleCli",
    // artifacts / ELN
    "LocalArtifactStore",
    "createElnRecord",
    "appendElnEntry",
    "sealElnRecord",
    "exportElnRecord",
    // standards-shaped adapters
    "importSila2Fixture",
    "importOpcUaFixture",
    "importLadsFixture",
];
describe("stable SDK surface", () => {
    it("exports every key API as a runtime value", () => {
        for (const name of KEY_VALUES) {
            expect(sdk, name).toHaveProperty(name);
            expect(typeof sdk[name], name).toBe("function");
        }
    });
    it("exports the versioned schema constants", () => {
        expect(sdk.LAB_ARTIFACT_SCHEMA).toBe("dirgha.lab.artifact/1");
        expect(sdk.LAB_ARTIFACT_INDEX_SCHEMA).toBe("dirgha.lab.artifact-index/1");
        expect(sdk.ELN_RECORD_SCHEMA).toBe("dirgha.lab.eln-record/1");
        expect(sdk.STANDARDS_IMPORT_SCHEMA).toBe("dirgha.lab.standards-import/1");
        expect(sdk.STANDARDS_FORMATS).toEqual(["sila2-shaped", "opc-ua-shaped", "lads-shaped"]);
    });
});
