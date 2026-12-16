/** Deterministic in-memory instrument reservation scheduling. */
import type { ResourceReservation } from "../../lab-contracts/src/index.js";
export interface ReserveResourceInput {
    readonly campaign_id: string;
    readonly instrument_id: string;
    readonly starts_at: string;
    readonly ends_at: string;
}
export declare class ResourceScheduler {
    private readonly reservations;
    private sequence;
    /** Reserve a half-open interval [starts_at, ends_at). */
    reserve(input: ReserveResourceInput): ResourceReservation;
    /** Move a held reservation to active while its interval is current. */
    activate(reservation_id: string, now?: string | number | Date): ResourceReservation;
    release(reservation_id: string): ResourceReservation;
    /** Expire held/active reservations ending at or before `now`. Returns count. */
    expire(now?: string | number | Date): number;
    listForInstrument(instrument_id: string): ResourceReservation[];
    private ordered;
    private requireReservation;
    private setState;
}
