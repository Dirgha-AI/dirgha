/** Errors raised by the offline fleet operations package. */
export class FleetError extends Error {
    code;
    details;
    constructor(code, message, details = {}) {
        super(message);
        this.name = "FleetError";
        this.code = code;
        this.details = { ...details };
    }
}
