/**
 * SiLA 2-shaped fixture adapter.
 *
 * The input is a JSON sample shaped like a SiLA 2 Feature description
 * (`feature.identifier`, `commands[].parameters[]`, `properties[]`). It is
 * parsed structurally only; no gRPC/HTTP2 transport, discovery or TLS exists
 * here and no SiLA conformance is claimed.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { failedImport, finishImport, isNonEmptyString, isRecord, slug, sourceFor, uniqueStepId, } from "./types.js";
const FORMAT = "sila2-shaped";
function parametersOf(value) {
    if (value === undefined)
        return {};
    if (!Array.isArray(value))
        return "parameters must be an array";
    const parameters = {};
    for (const [index, parameter] of value.entries()) {
        if (!isRecord(parameter))
            return `parameters[${index}] must be an object`;
        if (!isNonEmptyString(parameter.identifier))
            return `parameters[${index}].identifier must be a non-empty string`;
        const value = parameter.value;
        parameters[parameter.identifier] = isNonEmptyString(parameter.unit)
            ? { value, unit: parameter.unit }
            : value;
    }
    return parameters;
}
export function importSila2Fixture(input) {
    const source = sourceFor(FORMAT, "1.0");
    if (!isRecord(input))
        return failedImport(FORMAT, source, ["SiLA 2-shaped fixture must be an object"]);
    const feature = input.feature;
    if (!isRecord(feature))
        return failedImport(FORMAT, source, ["feature must be an object"]);
    if (!isNonEmptyString(feature.identifier))
        return failedImport(FORMAT, source, ["feature.identifier must be a non-empty string"]);
    const commands = feature.commands ?? [];
    if (!Array.isArray(commands))
        return failedImport(FORMAT, source, ["feature.commands must be an array"]);
    const steps = [];
    const used = new Set();
    const errors = [];
    for (const [index, command] of commands.entries()) {
        if (!isRecord(command) || !isNonEmptyString(command.identifier)) {
            errors.push(`commands[${index}] must have a non-empty identifier`);
            continue;
        }
        const parameters = parametersOf(command.parameters);
        if (typeof parameters === "string") {
            errors.push(`commands[${index}]: ${parameters}`);
            continue;
        }
        steps.push({
            id: uniqueStepId(slug(command.identifier), used),
            action: slug(command.identifier),
            instrument: feature.identifier,
            parameters,
        });
    }
    const properties = feature.properties ?? [];
    if (Array.isArray(properties)) {
        for (const [index, property] of properties.entries()) {
            if (!isRecord(property) || !isNonEmptyString(property.identifier)) {
                errors.push(`properties[${index}] must have a non-empty identifier`);
                continue;
            }
            steps.push({
                id: uniqueStepId(`read_${slug(property.identifier)}`, used),
                action: `read_${slug(property.identifier)}`,
                instrument: feature.identifier,
                parameters: { observable: property.observable === true },
            });
        }
    }
    else {
        errors.push("feature.properties must be an array");
    }
    if (steps.length === 0)
        errors.push("fixture produced no steps");
    if (errors.length > 0)
        return failedImport(FORMAT, source, errors);
    return finishImport(FORMAT, source, {
        protocol_id: `sila2_import_${slug(feature.identifier)}`,
        name: `${feature.identifier} (SiLA 2-shaped fixture)`,
        steps,
    });
}
