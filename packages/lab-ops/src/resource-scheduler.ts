/** Deterministic in-memory instrument reservation scheduling. */

import type { ResourceReservation } from "../../lab-contracts/src/index.js";
import { LabOpsError } from "./errors.js";
import { compareStrings, nowMs, requireNonEmptyString, snapshot, timestampMs } from "./internal.js";

export interface ReserveResourceInput {
  readonly campaign_id: string;
  readonly instrument_id: string;
  readonly starts_at: string;
  readonly ends_at: string;
}

export class ResourceScheduler {
  private readonly reservations = new Map<string, ResourceReservation>();
  private sequence = 0;

  /** Reserve a half-open interval [starts_at, ends_at). */
  reserve(input: ReserveResourceInput): ResourceReservation {
    if (typeof input !== "object" || input === null) {
      throw new LabOpsError("RESERVATION_INVALID", "Reservation must be an object");
    }
    requireNonEmptyString(input.campaign_id, "campaign_id");
    requireNonEmptyString(input.instrument_id, "instrument_id");
    const start = timestampMs(input.starts_at, "starts_at");
    const end = timestampMs(input.ends_at, "ends_at");
    if (end <= start) throw new LabOpsError("RESERVATION_INVALID", "ends_at must be after starts_at");

    const conflict = this.ordered(input.instrument_id).find((reservation) =>
      (reservation.state === "held" || reservation.state === "active")
      && start < Date.parse(reservation.ends_at)
      && end > Date.parse(reservation.starts_at),
    );
    if (conflict !== undefined) {
      throw new LabOpsError("RESERVATION_CONFLICT", `Instrument ${input.instrument_id} is already reserved`, {
        instrument_id: input.instrument_id,
        conflicting_reservation_id: conflict.reservation_id,
      });
    }

    const reservation_id = `reservation-${String(++this.sequence).padStart(6, "0")}`;
    const reservation: ResourceReservation = {
      reservation_id,
      campaign_id: input.campaign_id,
      instrument_id: input.instrument_id,
      starts_at: input.starts_at,
      ends_at: input.ends_at,
      state: "held",
    };
    this.reservations.set(reservation_id, reservation);
    return snapshot(reservation);
  }

  /** Move a held reservation to active while its interval is current. */
  activate(reservation_id: string, now: string | number | Date = Date.now()): ResourceReservation {
    const reservation = this.requireReservation(reservation_id);
    if (reservation.state !== "held") {
      throw new LabOpsError("RESERVATION_NOT_ACTIVE", `Reservation ${reservation_id} is ${reservation.state}`, { reservation_id, state: reservation.state });
    }
    const current = nowMs(now);
    if (current < Date.parse(reservation.starts_at) || current >= Date.parse(reservation.ends_at)) {
      throw new LabOpsError("RESERVATION_NOT_ACTIVE", `Reservation ${reservation_id} is outside its active interval`, { reservation_id });
    }
    return this.setState(reservation, "active");
  }

  release(reservation_id: string): ResourceReservation {
    const reservation = this.requireReservation(reservation_id);
    if (reservation.state === "released" || reservation.state === "expired") {
      throw new LabOpsError("RESERVATION_NOT_ACTIVE", `Reservation ${reservation_id} is ${reservation.state}`, { reservation_id, state: reservation.state });
    }
    return this.setState(reservation, "released");
  }

  /** Expire held/active reservations ending at or before `now`. Returns count. */
  expire(now: string | number | Date = Date.now()): number {
    const current = nowMs(now);
    let count = 0;
    for (const reservation of this.reservations.values()) {
      if ((reservation.state === "held" || reservation.state === "active") && Date.parse(reservation.ends_at) <= current) {
        this.reservations.set(reservation.reservation_id, { ...reservation, state: "expired" });
        count += 1;
      }
    }
    return count;
  }

  listForInstrument(instrument_id: string): ResourceReservation[] {
    requireNonEmptyString(instrument_id, "instrument_id");
    return this.ordered(instrument_id).map((reservation) => snapshot(reservation));
  }

  private ordered(instrument_id: string): ResourceReservation[] {
    return [...this.reservations.values()]
      .filter((reservation) => reservation.instrument_id === instrument_id)
      .sort((left, right) => Date.parse(left.starts_at) - Date.parse(right.starts_at)
        || Date.parse(left.ends_at) - Date.parse(right.ends_at)
        || compareStrings(left.reservation_id, right.reservation_id));
  }

  private requireReservation(reservation_id: string): ResourceReservation {
    requireNonEmptyString(reservation_id, "reservation_id");
    const reservation = this.reservations.get(reservation_id);
    if (reservation === undefined) throw new LabOpsError("RESERVATION_NOT_FOUND", `Unknown reservation ${reservation_id}`, { reservation_id });
    return reservation;
  }

  private setState(reservation: ResourceReservation, state: "active" | "released"): ResourceReservation {
    const updated = { ...reservation, state };
    this.reservations.set(updated.reservation_id, updated);
    return snapshot(updated);
  }
}
