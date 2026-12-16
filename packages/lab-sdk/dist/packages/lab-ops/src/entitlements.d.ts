/**
 * Entitlement hooks: feature gating behind an interface, with a static
 * provider for offline deployments. This module carries no billing, payment or
 * subscription logic; providers only answer which features are enabled.
 */
export declare const LAB_FEATURES: readonly ["tenancy", "rbac", "audit_export", "scheduled_execution", "fleet_operations"];
export type LabFeature = (typeof LAB_FEATURES)[number];
export interface EntitlementContext {
    readonly tenant_id?: string;
}
export interface EntitlementProvider {
    readonly provider_id: string;
    /** All known flags for the context, with unknown features absent or false. */
    featureFlags(context?: EntitlementContext): Readonly<Record<string, boolean>>;
    /** Enabled only when a flag is explicitly true; anything unknown is false. */
    isEnabled(feature: string, context?: EntitlementContext): boolean;
}
export interface StaticEntitlementOptions {
    readonly provider_id?: string;
    readonly flags?: Readonly<Record<string, boolean>>;
    /** Per-tenant overrides merged over `flags`; unknown tenants inherit `flags`. */
    readonly tenant_flags?: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
}
export declare class StaticEntitlementProvider implements EntitlementProvider {
    readonly provider_id: string;
    private readonly flags;
    private readonly tenantFlags;
    constructor(options?: StaticEntitlementOptions);
    featureFlags(context?: EntitlementContext): Readonly<Record<string, boolean>>;
    isEnabled(feature: string, context?: EntitlementContext): boolean;
    /** Fail closed for callers that need a feature rather than a boolean. */
    requireFeature(feature: string, context?: EntitlementContext): void;
}
