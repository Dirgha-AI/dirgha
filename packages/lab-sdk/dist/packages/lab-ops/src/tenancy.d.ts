/** Tenant and site records plus an in-memory, fail-closed tenant registry. */
export interface TenantRecord {
    readonly tenant_id: string;
    readonly name: string;
    readonly created_at?: string;
}
export interface SiteRecord {
    readonly site_id: string;
    readonly tenant_id: string;
    readonly name: string;
}
export interface InstrumentAssignment {
    readonly instrument_id: string;
    readonly site_id: string;
}
export declare function validateTenantRecord(record: unknown): string[];
export declare function validateSiteRecord(record: unknown): string[];
/**
 * Tenants, their sites, and the single site each instrument belongs to.
 *
 * IDs are globally unique. Site reads are tenant-scoped: a caller that asks
 * for a site under the wrong tenant is denied rather than shown the record.
 */
export declare class TenantRegistry {
    private readonly tenants;
    private readonly sites;
    private readonly instrumentSites;
    addTenant(input: TenantRecord): TenantRecord;
    getTenant(tenant_id: string): TenantRecord | undefined;
    listTenants(): TenantRecord[];
    addSite(input: SiteRecord): SiteRecord;
    /** Sites for exactly one tenant; an unknown tenant is refused, not empty. */
    listSites(tenant_id: string): SiteRecord[];
    /** Read one site, but only under the tenant that owns it. */
    getSite(site_id: string, tenant_id: string): SiteRecord;
    /**
     * Place an instrument at a site. An instrument belongs to exactly one site:
     * repeating the same assignment is idempotent, moving it is refused.
     */
    assignInstrument(instrument_id: string, site_id: string): InstrumentAssignment;
    instrumentSite(instrument_id: string): string | undefined;
    private requireTenant;
}
