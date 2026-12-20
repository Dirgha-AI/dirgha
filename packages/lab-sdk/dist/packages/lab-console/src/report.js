/**
 * Read-only artifact adapter for the console report viewer.
 *
 * Turns scanned Lab artifacts into view models the single-page UI can render
 * without trusting artifact contents: campaign evidence bundles become a
 * verification badge, receipt summary and event timeline; protocols become an
 * ordered step viewer; everything else becomes a labelled JSON preview.
 *
 * The badge rule is fail-closed: only a verified signature with an intact
 * hash chain is green. Unsigned, failed, tampered and unavailable bundles are
 * never green.
 *
 * Licensed under the Apache License, Version 2.0.
 */
const SIGNED_SCHEMES = new Set(["hmac-sha256-dev", "ed25519-v1"]);
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function asString(value) {
    return typeof value === "string" && value.length > 0 ? value : null;
}
function asNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function stringList(value) {
    if (!Array.isArray(value))
        return [];
    return value.filter((entry) => typeof entry === "string");
}
function safeRecord(value) {
    return isRecord(value) ? { ...value } : {};
}
function compactValue(value) {
    if (typeof value === "string")
        return value;
    if (typeof value === "number" || typeof value === "boolean")
        return String(value);
    if (value === null)
        return "null";
    try {
        return JSON.stringify(value);
    }
    catch {
        return "[unserializable]";
    }
}
function summarizePayload(payload) {
    const keys = Object.keys(payload).sort();
    if (keys.length === 0)
        return "no payload fields";
    const parts = [];
    for (const key of keys) {
        const raw = compactValue(payload[key]);
        const value = raw.length > 48 ? `${raw.slice(0, 45)}...` : raw;
        parts.push(`${key}=${value}`);
        if (parts.length === 4)
            break;
    }
    const summary = parts.join(", ");
    return summary.length > 160 ? `${summary.slice(0, 157)}...` : summary;
}
/**
 * Decide how an evidence verification result is presented.
 *
 * Green (`good`) requires an explicit verified decision, a signed scheme and
 * no errors. Unsigned chains are shown as a warning and are never green;
 * tampered, malformed, or unavailable results are shown as failed.
 */
export function classifyEvidenceBadge(verification) {
    if (verification === null || verification === undefined) {
        return {
            status: "unavailable",
            tone: "bad",
            label: "unavailable",
            detail: "Verification result is missing.",
            errors: [],
        };
    }
    const errors = Array.isArray(verification.errors)
        ? verification.errors.filter((entry) => typeof entry === "string")
        : [];
    const verified = typeof verification.verified === "boolean" ? verification.verified : verification.ok === true;
    const trust = typeof verification.trust === "string" ? verification.trust : null;
    if (!verified || trust === null || errors.length > 0) {
        const detail = errors.length > 0 ? errors.join("; ") : "Verification did not pass.";
        return {
            status: "failed",
            tone: "bad",
            label: errors.length > 0 ? `failed (${errors.length} error${errors.length === 1 ? "" : "s"})` : "failed",
            detail,
            errors,
        };
    }
    if (SIGNED_SCHEMES.has(trust)) {
        return {
            status: "verified",
            tone: "good",
            label: `verified (${trust})`,
            detail: "Hash chain and signature verified.",
            errors: [],
        };
    }
    if (trust === "unsigned-dev") {
        return {
            status: "unsigned",
            tone: "warn",
            label: "unsigned (unsigned-dev)",
            detail: "Hash chain is intact but there is no signature.",
            errors: [],
        };
    }
    return {
        status: "failed",
        tone: "bad",
        label: "failed",
        detail: `Unsupported trust scheme: ${trust}`,
        errors: [],
    };
}
function adaptEvidence(artifact, value, verification) {
    const bundle = isRecord(value) ? value : {};
    const manifest = isRecord(bundle.manifest) ? bundle.manifest : {};
    const protocol = isRecord(manifest.protocol) ? manifest.protocol : null;
    const receipt = isRecord(bundle.receipt) ? bundle.receipt : null;
    const badge = classifyEvidenceBadge(verification);
    const errors = Array.isArray(verification?.errors)
        ? verification.errors.filter((entry) => typeof entry === "string")
        : [];
    const events = Array.isArray(bundle.events) ? bundle.events : [];
    const timeline = [];
    events.forEach((rawEvent, index) => {
        if (!isRecord(rawEvent))
            return;
        const payload = safeRecord(rawEvent.payload);
        timeline.push({
            seq: asNumber(rawEvent.seq) ?? index,
            ts: asString(rawEvent.ts) ?? "",
            type: asString(rawEvent.type) ?? "unknown",
            summary: summarizePayload(payload),
            payload,
            hash: asString(rawEvent.hash) ?? "",
            prevHash: asString(rawEvent.prev_hash) ?? "",
        });
    });
    const rawArtifacts = Array.isArray(bundle.artifacts) ? bundle.artifacts : [];
    const artifacts = rawArtifacts
        .filter(isRecord)
        .map((entry) => ({
        sha256: asString(entry.sha256) ?? "",
        uri: asString(entry.uri),
        mediaType: asString(entry.media_type),
    }));
    const scheme = receipt === null ? null : asString(receipt.scheme);
    const campaignId = asString(manifest.campaign_id);
    return {
        kind: "evidence",
        path: artifact.path,
        schema: artifact.schema,
        title: campaignId ?? artifact.path,
        campaignId,
        protocol: protocol === null
            ? null
            : {
                protocolId: asString(protocol.protocol_id),
                version: asString(protocol.version),
                sha256: asString(protocol.sha256),
            },
        workcellId: asString(manifest.workcell_id),
        agent: asString(manifest.agent),
        provenance: asString(manifest.provenance),
        createdAt: asString(manifest.created_at),
        receipt: receipt === null
            ? null
            : {
                scheme,
                signed: scheme !== null && SIGNED_SCHEMES.has(scheme),
                signature: asString(receipt.signature),
                issuedAt: asString(receipt.issued_at),
                headHash: asString(receipt.head_hash),
                manifestSha256: asString(receipt.manifest_sha256),
                lastSeq: asNumber(receipt.last_seq),
            },
        artifacts,
        timeline,
        badge,
        errors,
    };
}
function adaptProtocol(artifact, value) {
    const protocol = isRecord(value) ? value : {};
    const rawSteps = Array.isArray(protocol.steps) ? protocol.steps : [];
    const steps = [];
    rawSteps.forEach((rawStep, index) => {
        if (!isRecord(rawStep))
            return;
        steps.push({
            id: asString(rawStep.id) ?? `step-${index + 1}`,
            action: asString(rawStep.action) ?? "unknown",
            instrument: asString(rawStep.instrument),
            hazard: asString(rawStep.hazard),
            maxDurationS: asNumber(rawStep.max_duration_s),
            parameters: safeRecord(rawStep.parameters),
            preconditions: stringList(rawStep.preconditions),
            postconditions: stringList(rawStep.postconditions),
        });
    });
    return {
        kind: "protocol",
        path: artifact.path,
        schema: artifact.schema,
        protocolId: asString(protocol.protocol_id),
        version: asString(protocol.version),
        name: asString(protocol.name),
        hazards: stringList(protocol.hazards),
        stopConditions: stringList(protocol.stop_conditions),
        steps,
    };
}
/** Adapt one scanned artifact and its parsed JSON into a report view model. */
export function buildReportView(artifact, value, verification) {
    if (artifact.category === "campaign-bundle")
        return adaptEvidence(artifact, value, verification);
    if (artifact.category === "protocol")
        return adaptProtocol(artifact, value);
    return {
        kind: "artifact",
        path: artifact.path,
        schema: artifact.schema,
        category: artifact.category,
        summary: `${artifact.category} artifact (${artifact.schema})`,
        data: value,
    };
}
