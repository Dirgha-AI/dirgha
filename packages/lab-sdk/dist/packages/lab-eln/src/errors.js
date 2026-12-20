/** Typed, fail-closed errors for ELN/LIMS records. */
export class ElnError extends Error {
    code;
    details;
    constructor(code, message, details = {}) {
        super(message);
        this.name = "ElnError";
        this.code = code;
        this.details = { ...details };
    }
}
