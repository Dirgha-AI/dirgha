/**
 * Role matrix for ELN/LIMS records: author, reviewer and approver.
 *
 * Unknown roles and unknown permissions always fail closed. Separation of
 * duties is enforced by the store and the snapshot verifier.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export const ELN_ROLES = ["author", "reviewer", "approver"];
export const ELN_PERMISSIONS = [
    "create_record",
    "add_version",
    "sign_authorship",
    "sign_review",
    "approve_record",
    "reject_record",
    "manage_custody",
];
export const ELN_SIGNATURE_MEANINGS = ["authored", "reviewed", "approved", "rejected"];
export const ELN_ROLE_PERMISSIONS = Object.freeze({
    author: Object.freeze(["create_record", "add_version", "sign_authorship", "manage_custody"]),
    reviewer: Object.freeze(["sign_review"]),
    approver: Object.freeze(["approve_record", "reject_record", "manage_custody"]),
});
export const ELN_MEANING_ROLE = Object.freeze({
    authored: "author",
    reviewed: "reviewer",
    approved: "approver",
    rejected: "approver",
});
export const ELN_MEANING_PERMISSION = Object.freeze({
    authored: "sign_authorship",
    reviewed: "sign_review",
    approved: "approve_record",
    rejected: "reject_record",
});
export function isElnRole(value) {
    return typeof value === "string" && ELN_ROLES.includes(value);
}
export function isElnPermission(value) {
    return typeof value === "string" && ELN_PERMISSIONS.includes(value);
}
export function isElnSignatureMeaning(value) {
    return typeof value === "string" && ELN_SIGNATURE_MEANINGS.includes(value);
}
/** True only when a known role explicitly carries a known permission. */
export function roleGrantsEln(role, permission) {
    if (!isElnRole(role) || !isElnPermission(permission))
        return false;
    return ELN_ROLE_PERMISSIONS[role].includes(permission);
}
/** Canonical unique role list; unknown roles poison the whole actor. */
export function normalizeElnRoles(roles) {
    if (!Array.isArray(roles) || roles.length === 0)
        return null;
    if (!roles.every((role) => isElnRole(role)))
        return null;
    return ELN_ROLES.filter((role) => roles.includes(role));
}
/** Permissions granted to a role list, in ELN_PERMISSIONS order. */
export function permissionsForEln(roles) {
    const normalized = normalizeElnRoles(roles);
    if (normalized === null)
        return [];
    const granted = new Set();
    for (const role of normalized) {
        for (const permission of ELN_ROLE_PERMISSIONS[role])
            granted.add(permission);
    }
    return ELN_PERMISSIONS.filter((permission) => granted.has(permission));
}
export function actorHasPermission(actor, permission) {
    const normalized = normalizeElnRoles(actor.roles);
    if (normalized === null)
        return false;
    return normalized.some((role) => roleGrantsEln(role, permission));
}
/** True when a known role is permitted to sign the given meaning. */
export function roleCanSignMeaning(role, meaning) {
    if (!isElnRole(role) || !isElnSignatureMeaning(meaning))
        return false;
    return ELN_MEANING_ROLE[meaning] === role && roleGrantsEln(role, ELN_MEANING_PERMISSION[meaning]);
}
