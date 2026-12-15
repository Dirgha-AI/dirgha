/** JSON file I/O shared by the high-level API and CLI. */
export declare class LabSdkError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export declare function readJsonFile(path: string): Promise<unknown>;
