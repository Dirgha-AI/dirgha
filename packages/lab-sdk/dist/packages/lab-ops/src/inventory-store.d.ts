/** In-memory inventory for unique samples, reagents and consumables. */
import type { LabSample } from "../../lab-contracts/src/index.js";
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
export type SampleRegistration = LabSample & {
    readonly quantity: number;
    readonly unit: string;
};
export type StockRegistration = {
    readonly item_id: string;
    readonly name: string;
    readonly kind: Exclude<InventoryKind, "sample">;
    readonly quantity: number;
    readonly unit: string;
};
export declare class InventoryStore {
    private readonly items;
    private readonly reservations;
    private sequence;
    registerSample(input: SampleRegistration): InventoryRecord;
    registerStock(input: StockRegistration): InventoryRecord;
    get(item_id: string): InventoryRecord | undefined;
    list(kind?: InventoryKind): InventoryRecord[];
    available(item_id: string): number;
    reserve(item_id: string, quantity: number, campaign_id: string): InventoryReservation;
    release(reservation_id: string): InventoryReservation;
    private requireItem;
}
