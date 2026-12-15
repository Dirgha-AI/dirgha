/** Internal validation and snapshot helpers shared by the operations stores. */
export declare function requireNonEmptyString(value: unknown, field: string): asserts value is string;
export declare function requireFiniteNumber(value: unknown, field: string): asserts value is number;
export declare function requireNonNegativeQuantity(value: unknown, field: string): asserts value is number;
export declare function requirePositiveQuantity(value: unknown, field: string): asserts value is number;
export declare function timestampMs(value: unknown, field: string): number;
export declare function nowMs(value?: string | number | Date): number;
export declare function snapshot<T>(value: T): T;
export declare function compareStrings(left: string, right: string): number;
