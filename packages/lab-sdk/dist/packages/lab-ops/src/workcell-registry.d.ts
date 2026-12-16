/** Registry and fail-closed readiness checks for LabDriver instances. */
import { type CalibrationRecord, type DriverHealth, type DriverIdentity, type LabDriver } from "../../lab-contracts/src/index.js";
export interface WorkcellReady {
    readonly identity: DriverIdentity;
    readonly health: DriverHealth;
    readonly calibration: CalibrationRecord;
}
export declare class WorkcellRegistry {
    private readonly drivers;
    private readonly identities;
    /** Identify and register a driver. Duplicate instruments are refused. */
    register(driver: LabDriver): Promise<DriverIdentity>;
    getDriver(instrument_id: string): LabDriver;
    list(): DriverIdentity[];
    identify(instrument_id: string): Promise<DriverIdentity>;
    healthSnapshot(instrument_id: string): Promise<DriverHealth>;
    calibrationSnapshot(instrument_id: string): Promise<CalibrationRecord>;
    /** Allow only a healthy driver with a currently valid calibration. */
    requireReady(instrument_id: string, now?: string | number | Date): Promise<WorkcellReady>;
    private requireDriver;
    private validateIdentity;
    private validateCalibration;
    private calibrationErrors;
    private readDriver;
}
