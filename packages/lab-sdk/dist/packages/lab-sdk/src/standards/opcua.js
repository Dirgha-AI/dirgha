/**
 * OPC UA-shaped fixture adapter.
 *
 * The input is a JSON sample shaped like an OPC UA information model export
 * (`endpoint`, `variables[]`, `methods[]`). It is parsed structurally only; no
 * binary protocol, session, security policy or address-space browse exists
 * here and no OPC UA conformance is claimed.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { failedImport, finishImport, isNonEmptyString, isRecord, slug, sourceFor, uniqueStepId, } from "./types.js";
const FORMAT = "opc-ua-shaped";
function scalar(value) {
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}
export function importOpcUaFixture(input) {
    const source = sourceFor(FORMAT, "1.04");
    if (!isRecord(input))
        return failedImport(FORMAT, source, ["OPC UA-shaped fixture must be an object"]);
    const variables = input.variables ?? [];
    const methods = input.methods ?? [];
    if (!Array.isArray(variables))
        return failedImport(FORMAT, source, ["variables must be an array"]);
    if (!Array.isArray(methods))
        return failedImport(FORMAT, source, ["methods must be an array"]);
    const instrument = isNonEmptyString(input.endpoint_name) ? input.endpoint_name : undefined;
    const steps = [];
    const used = new Set();
    const errors = [];
    const push = (step) => {
        steps.push(instrument === undefined ? step : { ...step, instrument });
    };
    for (const [index, variable] of variables.entries()) {
        if (!isRecord(variable)) {
            errors.push(`variables[${index}] must be an object`);
            continue;
        }
        if (!isNonEmptyString(variable.node_id)) {
            errors.push(`variables[${index}].node_id must be a non-empty string`);
            continue;
        }
        const browse = isNonEmptyString(variable.browse_name) ? variable.browse_name : variable.node_id;
        if (!scalar(variable.value)) {
            errors.push(`variables[${index}].value must be a string, number or boolean`);
            continue;
        }
        const parameters = { node_id: variable.node_id, value: variable.value };
        if (isNonEmptyString(variable.data_type))
            parameters.data_type = variable.data_type;
        if (isNonEmptyString(variable.engineering_unit))
            parameters.unit = variable.engineering_unit;
        if (isNonEmptyString(variable.status_code))
            parameters.status_code = variable.status_code;
        push({
            id: uniqueStepId(`read_${slug(browse)}`, used),
            action: `read_${slug(browse)}`,
            parameters,
        });
    }
    for (const [index, method] of methods.entries()) {
        if (!isRecord(method) || !isNonEmptyString(method.browse_name)) {
            errors.push(`methods[${index}].browse_name must be a non-empty string`);
            continue;
        }
        const parameters = {};
        if (isNonEmptyString(method.node_id))
            parameters.node_id = method.node_id;
        if (Array.isArray(method.input_arguments)) {
            for (const [argumentIndex, argument] of method.input_arguments.entries()) {
                if (!isRecord(argument) || !isNonEmptyString(argument.name)) {
                    errors.push(`methods[${index}].input_arguments[${argumentIndex}].name must be a non-empty string`);
                    continue;
                }
                parameters[argument.name] = argument.value ?? null;
            }
        }
        push({
            id: uniqueStepId(slug(method.browse_name), used),
            action: slug(method.browse_name),
            parameters,
        });
    }
    if (steps.length === 0)
        errors.push("fixture produced no steps");
    if (errors.length > 0)
        return failedImport(FORMAT, source, errors);
    return finishImport(FORMAT, source, {
        protocol_id: `opcua_import_${slug(instrument ?? "address_space")}`,
        name: `${instrument ?? "OPC UA address space"} (OPC UA-shaped fixture)`,
        steps,
    });
}
