/**
 * Entitlement hooks: feature gating behind an interface, with a static
 * provider for offline deployments. This module carries no billing, payment or
 * subscription logic; providers only answer which features are enabled.
 */
import { LabOpsError } from "./errors.js";
import { requireNonEmptyString, snapshot } from "./internal.js";
export const LAB_FEATURES = ["tenancy", "rbac", "audit_export", "scheduled_execution", "fleet_operations"];
export class StaticEntitlementProvider {
    provider_id;
    flags;
    tenantFlags;
    constructor(options = {}) {
        if (typeof options !== "object" || options === null) {
            throw new LabOpsError("INVALID_INPUT", "Entitlement options must be an object");
        }
        this.provider_id = options.provider_id ?? "static";
        requireNonEmptyString(this.provider_id, "provider_id");
        this.flags = checkedFlags(options.flags ?? {}, "flags");
        const tenantFlags = {};
        for (const tenantId of Object.keys(options.tenant_flags ?? {}).sort()) {
            requireNonEmptyString(tenantId, "tenant_id");
            tenantFlags[tenantId] = checkedFlags(options.tenant_flags[tenantId], `tenant_flags.${tenantId}`);
        }
        this.tenantFlags = tenantFlags;
    }
    featureFlags(context = {}) {
        if (typeof context !== "object" || context === null) {
            throw new LabOpsError("INVALID_INPUT", "Entitlement context must be an object");
        }
        if (context.tenant_id !== undefined)
            requireNonEmptyString(context.tenant_id, "tenant_id");
        const overrides = context.tenant_id === undefined ? {} : this.tenantFlags[context.tenant_id] ?? {};
        const merged = { ...this.flags, ...overrides };
        const sorted = {};
        for (const feature of Object.keys(merged).sort())
            sorted[feature] = merged[feature];
        return snapshot(sorted);
    }
    isEnabled(feature, context = {}) {
        requireNonEmptyString(feature, "feature");
        return this.featureFlags(context)[feature] === true;
    }
    /** Fail closed for callers that need a feature rather than a boolean. */
    requireFeature(feature, context = {}) {
        if (!this.isEnabled(feature, context)) {
            throw new LabOpsError("ENTITLEMENT_DENIED", `Feature ${feature} is not enabled`, {
                feature,
                ...(context?.tenant_id === undefined ? {} : { tenant_id: context.tenant_id }),
            });
        }
    }
}
function checkedFlags(flags, field) {
    if (typeof flags !== "object" || flags === null || Array.isArray(flags)) {
        throw new LabOpsError("INVALID_INPUT", `${field} must be an object`, { field });
    }
    const result = {};
    for (const [feature, value] of Object.entries(flags)) {
        if (feature.trim().length === 0)
            throw new LabOpsError("INVALID_INPUT", `${field} keys must be non-empty`, { field });
        if (typeof value !== "boolean") {
            throw new LabOpsError("INVALID_INPUT", `${field}.${feature} must be a boolean`, { field: `${field}.${feature}` });
        }
        result[feature] = value;
    }
    return Object.freeze(result);
}
