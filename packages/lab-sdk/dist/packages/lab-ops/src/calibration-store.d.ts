/** In-memory, fail-closed calibration records. */
import { type CalibrationRecord } from "../../lab-contracts/src/index.js";
export type CalibrationInput = CalibrationRecord;
export declare class CalibrationStore {
    private readonly records;
    /** Register a new instrument calibration. Re-registration is refused. */
    register(input: CalibrationInput): CalibrationRecord;
    /** Replace an existing calibration after validating the complete record. */
    update(input: CalibrationInput): CalibrationRecord;
    get(instrument_id: string): CalibrationRecord | undefined;
    /**
     * Return a usable calibration or throw. A record is usable only when it is
     * structurally valid, belongs to the requested instrument, has status valid,
     * and expires strictly after `now`.
     */
    requireValid(instrument_id: string, now?: string | number | Date): CalibrationRecord;
    /** Records explicitly marked expired, or valid records whose expiry passed. */
    listExpired(now?: string | number | Date): CalibrationRecord[];
    /** Records explicitly marked invalid, excluding records with other statuses. */
    listInvalid(): CalibrationRecord[];
    private write;
    private sorted;
}
