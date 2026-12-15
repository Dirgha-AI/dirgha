/** JSON file I/O shared by the high-level API and CLI. */
import { readFile } from "node:fs/promises";
export class LabSdkError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = "LabSdkError";
        this.code = code;
    }
}
export async function readJsonFile(path) {
    let text;
    try {
        text = await readFile(path, "utf8");
    }
    catch (error) {
        throw new LabSdkError("FILE_READ_FAILED", `Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
        return JSON.parse(text);
    }
    catch (error) {
        throw new LabSdkError("INVALID_JSON", `Invalid JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
}
