/** Errors raised by the offline lab operations stores. */
export class LabOpsError extends Error {
    code;
    details;
    constructor(code, message, details = {}) {
        super(message);
        this.name = "LabOpsError";
        this.code = code;
        this.details = { ...details };
    }
}
