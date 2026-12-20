/**
 * Role matrix for ELN/LIMS records: author, reviewer and approver.
 *
 * Unknown roles and unknown permissions always fail closed. Separation of
 * duties is enforced by the store and the snapshot verifier.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export declare const ELN_ROLES: readonly ["author", "reviewer", "approver"];
export type ElnRole = (typeof ELN_ROLES)[number];
export declare const ELN_PERMISSIONS: readonly ["create_record", "add_version", "sign_authorship", "sign_review", "approve_record", "reject_record", "manage_custody"];
export type ElnPermission = (typeof ELN_PERMISSIONS)[number];
export declare const ELN_SIGNATURE_MEANINGS: readonly ["authored", "reviewed", "approved", "rejected"];
export type ElnSignatureMeaning = (typeof ELN_SIGNATURE_MEANINGS)[number];
export declare const ELN_ROLE_PERMISSIONS: Readonly<Record<ElnRole, readonly ElnPermission[]>>;
export declare const ELN_MEANING_ROLE: Readonly<Record<ElnSignatureMeaning, ElnRole>>;
export declare const ELN_MEANING_PERMISSION: Readonly<Record<ElnSignatureMeaning, ElnPermission>>;
export interface ElnActor {
    readonly actor_id: string;
    readonly roles: readonly string[];
}
export declare function isElnRole(value: unknown): value is ElnRole;
export declare function isElnPermission(value: unknown): value is ElnPermission;
export declare function isElnSignatureMeaning(value: unknown): value is ElnSignatureMeaning;
/** True only when a known role explicitly carries a known permission. */
export declare function roleGrantsEln(role: string, permission: string): boolean;
/** Canonical unique role list; unknown roles poison the whole actor. */
export declare function normalizeElnRoles(roles: readonly string[]): ElnRole[] | null;
/** Permissions granted to a role list, in ELN_PERMISSIONS order. */
export declare function permissionsForEln(roles: readonly string[]): ElnPermission[];
export declare function actorHasPermission(actor: ElnActor, permission: ElnPermission): boolean;
/** True when a known role is permitted to sign the given meaning. */
export declare function roleCanSignMeaning(role: string, meaning: string): boolean;
