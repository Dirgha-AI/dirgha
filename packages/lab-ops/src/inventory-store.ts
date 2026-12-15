/** In-memory inventory for unique samples, reagents and consumables. */

import type { LabSample } from "../../lab-contracts/src/index.js";
import { LabOpsError } from "./errors.js";
import { compareStrings, requireNonEmptyString, requireNonNegativeQuantity, requirePositiveQuantity, snapshot } from "./internal.js";

export type InventoryKind = "sample" | "reagent" | "consumable";

export interface InventoryRecord {
  readonly item_id: string;
  readonly kind: InventoryKind;
  readonly name: string;
  readonly quantity: number;
  readonly unit: string;
  readonly sample?: LabSample;
}

export interface InventoryReservation {
  readonly reservation_id: string;
  readonly item_id: string;
  readonly campaign_id: string;
  readonly quantity: number;
  readonly unit: string;
  readonly state: "held" | "released";
}

export type SampleRegistration = LabSample & { readonly quantity: number; readonly unit: string };
export type StockRegistration = { readonly item_id: string; readonly name: string; readonly kind: Exclude<InventoryKind, "sample">; readonly quantity: number; readonly unit: string };

export class InventoryStore {
  private readonly items = new Map<string, InventoryRecord>();
  private readonly reservations = new Map<string, InventoryReservation>();
  private sequence = 0;

  registerSample(input: SampleRegistration): InventoryRecord {
    if (typeof input !== "object" || input === null) throw new LabOpsError("INVALID_INPUT", "Sample must be an object");
    requireNonEmptyString(input.sample_id, "sample_id");
    requireNonEmptyString(input.kind, "kind");
    requireNonEmptyString(input.unit, "unit");
    requireNonNegativeQuantity(input.quantity, "quantity");
    if (this.items.has(input.sample_id)) {
      const existing = this.items.get(input.sample_id)!;
      throw new LabOpsError(
        existing.kind === "sample" ? "DUPLICATE_SAMPLE" : "ITEM_ALREADY_EXISTS",
        `Inventory item ${input.sample_id} already exists`,
        { item_id: input.sample_id },
      );
    }
    const record: InventoryRecord = {
      item_id: input.sample_id,
      kind: "sample",
      name: input.sample_id,
      quantity: input.quantity,
      unit: input.unit,
      sample: snapshot({ sample_id: input.sample_id, kind: input.kind, ...(input.metadata === undefined ? {} : { metadata: input.metadata }) }),
    };
    this.items.set(record.item_id, record);
    return snapshot(record);
  }

  registerStock(input: StockRegistration): InventoryRecord {
    if (typeof input !== "object" || input === null) throw new LabOpsError("INVALID_INPUT", "Stock item must be an object");
    requireNonEmptyString(input.item_id, "item_id");
    requireNonEmptyString(input.name, "name");
    requireNonEmptyString(input.unit, "unit");
    if (input.kind !== "reagent" && input.kind !== "consumable") {
      throw new LabOpsError("INVALID_INPUT", "Stock kind must be reagent or consumable");
    }
    requireNonNegativeQuantity(input.quantity, "quantity");
    if (this.items.has(input.item_id)) {
      throw new LabOpsError("ITEM_ALREADY_EXISTS", `Inventory item ${input.item_id} already exists`, { item_id: input.item_id });
    }
    const record: InventoryRecord = {
      item_id: input.item_id,
      kind: input.kind,
      name: input.name,
      quantity: input.quantity,
      unit: input.unit,
    };
    this.items.set(record.item_id, record);
    return snapshot(record);
  }

  get(item_id: string): InventoryRecord | undefined {
    requireNonEmptyString(item_id, "item_id");
    const item = this.items.get(item_id);
    return item === undefined ? undefined : snapshot(item);
  }

  list(kind?: InventoryKind): InventoryRecord[] {
    if (kind !== undefined && !["sample", "reagent", "consumable"].includes(kind)) {
      throw new LabOpsError("INVALID_INPUT", "Unknown inventory kind", { kind });
    }
    return [...this.items.values()]
      .filter((item) => kind === undefined || item.kind === kind)
      .sort((left, right) => compareStrings(left.item_id, right.item_id))
      .map((item) => snapshot(item));
  }

  available(item_id: string): number {
    const item = this.requireItem(item_id);
    const held = [...this.reservations.values()]
      .filter((reservation) => reservation.item_id === item_id && reservation.state === "held")
      .reduce((total, reservation) => total + reservation.quantity, 0);
    return item.quantity - held;
  }

  reserve(item_id: string, quantity: number, campaign_id: string): InventoryReservation {
    const item = this.requireItem(item_id);
    requirePositiveQuantity(quantity, "quantity");
    requireNonEmptyString(campaign_id, "campaign_id");
    if (quantity > this.available(item_id)) {
      throw new LabOpsError("INSUFFICIENT_STOCK", `Insufficient ${item.item_id}: requested ${quantity} ${item.unit}`, {
        item_id,
        requested: quantity,
        available: this.available(item_id),
        unit: item.unit,
      });
    }
    const reservation: InventoryReservation = {
      reservation_id: `inventory-reservation-${String(++this.sequence).padStart(6, "0")}`,
      item_id,
      campaign_id,
      quantity,
      unit: item.unit,
      state: "held",
    };
    this.reservations.set(reservation.reservation_id, reservation);
    return snapshot(reservation);
  }

  release(reservation_id: string): InventoryReservation {
    requireNonEmptyString(reservation_id, "reservation_id");
    const reservation = this.reservations.get(reservation_id);
    if (reservation === undefined) {
      throw new LabOpsError("INVENTORY_RESERVATION_NOT_FOUND", `Unknown inventory reservation ${reservation_id}`, { reservation_id });
    }
    if (reservation.state === "released") {
      throw new LabOpsError("INVENTORY_RESERVATION_RELEASED", `Inventory reservation ${reservation_id} is already released`, { reservation_id });
    }
    const updated = { ...reservation, state: "released" as const };
    this.reservations.set(reservation_id, updated);
    return snapshot(updated);
  }

  private requireItem(item_id: string): InventoryRecord {
    requireNonEmptyString(item_id, "item_id");
    const item = this.items.get(item_id);
    if (item === undefined) throw new LabOpsError("ITEM_NOT_FOUND", `Unknown inventory item ${item_id}`, { item_id });
    return item;
  }
}
