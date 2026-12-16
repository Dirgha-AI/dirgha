/** Tenant and site records plus an in-memory, fail-closed tenant registry. */
import { LabOpsError } from "./errors.js";
import { compareStrings, requireNonEmptyString, snapshot } from "./internal.js";
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isTimestamp(value) {
    return typeof value === "string" && value.trim().length > 0 && !Number.isNaN(Date.parse(value));
}
export function validateTenantRecord(record) {
    if (!isRecord(record))
        return ["tenant record must be an object"];
    const errors = [];
    if (!isNonEmptyString(record.tenant_id))
        errors.push("tenant_id must be a non-empty string");
    if (!isNonEmptyString(record.name))
        errors.push("name must be a non-empty string");
    if (record.created_at !== undefined && !isTimestamp(record.created_at))
        errors.push("created_at must be a valid timestamp");
    return errors;
}
export function validateSiteRecord(record) {
    if (!isRecord(record))
        return ["site record must be an object"];
    const errors = [];
    if (!isNonEmptyString(record.site_id))
        errors.push("site_id must be a non-empty string");
    if (!isNonEmptyString(record.tenant_id))
        errors.push("tenant_id must be a non-empty string");
    if (!isNonEmptyString(record.name))
        errors.push("name must be a non-empty string");
    return errors;
}
/**
 * Tenants, their sites, and the single site each instrument belongs to.
 *
 * IDs are globally unique. Site reads are tenant-scoped: a caller that asks
 * for a site under the wrong tenant is denied rather than shown the record.
 */
export class TenantRegistry {
    tenants = new Map();
    sites = new Map();
    instrumentSites = new Map();
    addTenant(input) {
        const errors = validateTenantRecord(input);
        if (errors.length > 0)
            throw new LabOpsError("INVALID_INPUT", `Invalid tenant: ${errors.join("; ")}`, { errors });
        if (this.tenants.has(input.tenant_id)) {
            throw new LabOpsError("TENANT_ALREADY_EXISTS", `Tenant ${input.tenant_id} already exists`, { tenant_id: input.tenant_id });
        }
        const record = {
            tenant_id: input.tenant_id,
            name: input.name,
            ...(input.created_at === undefined ? {} : { created_at: input.created_at }),
        };
        this.tenants.set(record.tenant_id, record);
        return snapshot(record);
    }
    getTenant(tenant_id) {
        requireNonEmptyString(tenant_id, "tenant_id");
        const tenant = this.tenants.get(tenant_id);
        return tenant === undefined ? undefined : snapshot(tenant);
    }
    listTenants() {
        return [...this.tenants.values()]
            .sort((left, right) => compareStrings(left.tenant_id, right.tenant_id))
            .map((tenant) => snapshot(tenant));
    }
    addSite(input) {
        const errors = validateSiteRecord(input);
        if (errors.length > 0)
            throw new LabOpsError("INVALID_INPUT", `Invalid site: ${errors.join("; ")}`, { errors });
        this.requireTenant(input.tenant_id);
        if (this.sites.has(input.site_id)) {
            throw new LabOpsError("SITE_ALREADY_EXISTS", `Site ${input.site_id} already exists`, { site_id: input.site_id });
        }
        const record = { site_id: input.site_id, tenant_id: input.tenant_id, name: input.name };
        this.sites.set(record.site_id, record);
        return snapshot(record);
    }
    /** Sites for exactly one tenant; an unknown tenant is refused, not empty. */
    listSites(tenant_id) {
        this.requireTenant(tenant_id);
        return [...this.sites.values()]
            .filter((site) => site.tenant_id === tenant_id)
            .sort((left, right) => compareStrings(left.site_id, right.site_id))
            .map((site) => snapshot(site));
    }
    /** Read one site, but only under the tenant that owns it. */
    getSite(site_id, tenant_id) {
        requireNonEmptyString(site_id, "site_id");
        requireNonEmptyString(tenant_id, "tenant_id");
        const site = this.sites.get(site_id);
        if (site === undefined)
            throw new LabOpsError("SITE_NOT_FOUND", `Unknown site ${site_id}`, { site_id });
        if (site.tenant_id !== tenant_id) {
            throw new LabOpsError("TENANT_ACCESS_DENIED", `Site ${site_id} does not belong to tenant ${tenant_id}`, { site_id, tenant_id });
        }
        return snapshot(site);
    }
    /**
     * Place an instrument at a site. An instrument belongs to exactly one site:
     * repeating the same assignment is idempotent, moving it is refused.
     */
    assignInstrument(instrument_id, site_id) {
        requireNonEmptyString(instrument_id, "instrument_id");
        requireNonEmptyString(site_id, "site_id");
        if (!this.sites.has(site_id)) {
            throw new LabOpsError("SITE_NOT_FOUND", `Unknown site ${site_id}`, { site_id });
        }
        const current = this.instrumentSites.get(instrument_id);
        if (current !== undefined && current !== site_id) {
            throw new LabOpsError("INSTRUMENT_ALREADY_ASSIGNED", `Instrument ${instrument_id} is already assigned to site ${current}`, {
                instrument_id,
                site_id: current,
            });
        }
        this.instrumentSites.set(instrument_id, site_id);
        return snapshot({ instrument_id, site_id });
    }
    instrumentSite(instrument_id) {
        requireNonEmptyString(instrument_id, "instrument_id");
        return this.instrumentSites.get(instrument_id);
    }
    requireTenant(tenant_id) {
        requireNonEmptyString(tenant_id, "tenant_id");
        const tenant = this.tenants.get(tenant_id);
        if (tenant === undefined)
            throw new LabOpsError("TENANT_NOT_FOUND", `Unknown tenant ${tenant_id}`, { tenant_id });
        return tenant;
    }
}
