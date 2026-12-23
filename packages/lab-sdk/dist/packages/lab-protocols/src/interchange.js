/**
 * Optional protocol interchange adapters with clean-room minimal formats.
 *
 * These adapters map `dirgha.lab.protocol/1` documents to and from small,
 * self-contained fixture formats inspired by analytical-data and simple-model
 * interchange shapes. They are NOT implementations of any external standard,
 * vendor no external schema text, and make no conformance claim. They exist so
 * integrations can swap adapters behind one interface.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { LAB_PROTOCOL_SCHEMA, validateProtocol } from "../../lab-contracts/src/index.js";
import { canonicalJson } from "../../lab-evidence/src/index.js";
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function importFailure(errors) {
    return { ok: false, protocol: null, errors: [...errors] };
}
function exportFailure(errors) {
    return { ok: false, data: null, errors: [...errors] };
}
function validateForExport(protocol) {
    try {
        return validateProtocol(protocol).map((error) => `INVALID_PROTOCOL: ${error}`);
    }
    catch (error) {
        return [`INVALID_PROTOCOL: ${error instanceof Error ? error.message : String(error)}`];
    }
}
// ---------------------------------------------------------------------------
// Minimal XML adapter (clean-room fixture shape, not an external standard)
// ---------------------------------------------------------------------------
function escapeXmlText(value) {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeXmlAttribute(value) {
    return escapeXmlText(value).replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function unescapeXml(value) {
    return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, entity) => {
        if (entity === "amp")
            return "&";
        if (entity === "lt")
            return "<";
        if (entity === "gt")
            return ">";
        if (entity === "quot")
            return "\"";
        if (entity === "apos")
            return "'";
        if (entity.startsWith("#x")) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        if (entity.startsWith("#")) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        return match;
    });
}
function parseXml(input) {
    const errors = [];
    if (typeof input !== "string")
        return { element: null, errors: ["MALFORMED_XML: input must be a string"] };
    let index = input.charCodeAt(0) === 0xfeff ? 1 : 0;
    const stack = [];
    let root = null;
    const appendChild = (node) => {
        const parent = stack.at(-1);
        if (parent === undefined) {
            if (typeof node === "string") {
                if (node.trim().length > 0)
                    errors.push("MALFORMED_XML: unexpected text outside the root element");
            }
            else if (root !== null) {
                errors.push("MALFORMED_XML: multiple root elements");
            }
            else {
                root = node;
            }
            return;
        }
        parent.children.push(node);
    };
    while (index < input.length) {
        const next = input.indexOf("<", index);
        if (next === -1) {
            const text = input.slice(index);
            if (text.trim().length > 0)
                appendChild(unescapeXml(text));
            index = input.length;
            break;
        }
        if (next > index) {
            const text = input.slice(index, next);
            if (text.trim().length > 0)
                appendChild(unescapeXml(text));
        }
        index = next;
        if (input.startsWith("<?", index)) {
            const end = input.indexOf("?>", index + 2);
            if (end === -1)
                return { element: null, errors: ["MALFORMED_XML: unterminated processing instruction"] };
            index = end + 2;
            continue;
        }
        if (input.startsWith("<!--", index)) {
            const end = input.indexOf("-->", index + 4);
            if (end === -1)
                return { element: null, errors: ["MALFORMED_XML: unterminated comment"] };
            index = end + 3;
            continue;
        }
        if (input.startsWith("</", index)) {
            const end = input.indexOf(">", index + 2);
            if (end === -1)
                return { element: null, errors: ["MALFORMED_XML: unterminated end tag"] };
            const name = input.slice(index + 2, end).trim();
            const current = stack.pop();
            if (current === undefined) {
                return { element: null, errors: [`MALFORMED_XML: unexpected end tag </${name}>`] };
            }
            if (current.name !== name) {
                return { element: null, errors: [`MALFORMED_XML: end tag </${name}> does not match <${current.name}>`] };
            }
            appendChild({ name: current.name, attributes: current.attributes, children: current.children });
            index = end + 1;
            continue;
        }
        // Start tag: find '>' outside attribute quotes.
        let cursor = index + 1;
        let quote = null;
        while (cursor < input.length) {
            const char = input[cursor] ?? "";
            if (quote !== null) {
                if (char === quote)
                    quote = null;
            }
            else if (char === "\"" || char === "'") {
                quote = char;
            }
            else if (char === ">") {
                break;
            }
            cursor += 1;
        }
        if (cursor >= input.length)
            return { element: null, errors: ["MALFORMED_XML: unterminated start tag"] };
        let tagBody = input.slice(index + 1, cursor).trim();
        index = cursor + 1;
        let selfClosing = false;
        if (tagBody.endsWith("/")) {
            selfClosing = true;
            tagBody = tagBody.slice(0, -1).trim();
        }
        const nameMatch = /^[A-Za-z_][A-Za-z0-9_.:-]*/.exec(tagBody);
        if (nameMatch === null)
            return { element: null, errors: ["MALFORMED_XML: invalid element name"] };
        const name = nameMatch[0];
        let attributeCursor = name.length;
        const attributes = {};
        while (attributeCursor < tagBody.length) {
            while (attributeCursor < tagBody.length && /\s/.test(tagBody[attributeCursor] ?? ""))
                attributeCursor += 1;
            if (attributeCursor >= tagBody.length)
                break;
            const attrMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/.exec(tagBody.slice(attributeCursor));
            if (attrMatch === null)
                return { element: null, errors: [`MALFORMED_XML: invalid attribute in <${name}>`] };
            const attrName = attrMatch[1];
            if (Object.prototype.hasOwnProperty.call(attributes, attrName)) {
                return { element: null, errors: [`MALFORMED_XML: duplicate attribute "${attrName}" in <${name}>`] };
            }
            attributes[attrName] = unescapeXml(attrMatch[3] ?? attrMatch[4] ?? "");
            attributeCursor += attrMatch[0].length;
        }
        if (selfClosing) {
            appendChild({ name, attributes, children: [] });
        }
        else {
            stack.push({ name, attributes, children: [] });
        }
    }
    if (stack.length > 0) {
        return { element: null, errors: [`MALFORMED_XML: unclosed element <${stack.at(-1)?.name ?? "?"}>`] };
    }
    if (errors.length > 0)
        return { element: null, errors };
    if (root === null)
        return { element: null, errors: ["MALFORMED_XML: missing root element"] };
    return { element: root, errors: [] };
}
function elementChildren(element, name, path, errors) {
    const result = [];
    for (const child of element.children) {
        if (typeof child === "string") {
            if (child.trim().length > 0)
                errors.push(`INVALID_STRUCTURE: unexpected text in ${path}`);
            continue;
        }
        if (child.name === name)
            result.push(child);
    }
    return result;
}
function singleChild(element, name, path, errors, required) {
    const matches = elementChildren(element, name, path, errors);
    if (matches.length === 0) {
        if (required)
            errors.push(`INVALID_STRUCTURE: ${path} is missing <${name}>`);
        return null;
    }
    if (matches.length > 1) {
        errors.push(`INVALID_STRUCTURE: ${path} has multiple <${name}> elements`);
        return null;
    }
    return matches[0] ?? null;
}
function childText(element, name, path, errors, required) {
    const child = singleChild(element, name, path, errors, required);
    if (child === null)
        return null;
    let text = "";
    for (const node of child.children) {
        if (typeof node === "string")
            text += node;
        else
            errors.push(`INVALID_STRUCTURE: <${name}> in ${path} must contain text only`);
    }
    return text;
}
function jsonChild(element, name, path, errors, required) {
    const text = childText(element, name, path, errors, required);
    if (text === null)
        return undefined;
    try {
        return JSON.parse(text);
    }
    catch (error) {
        errors.push(`MALFORMED_JSON: ${path}.${name} (${error instanceof Error ? error.message : String(error)})`);
        return undefined;
    }
}
function stringListChild(element, container, item, path, errors, required) {
    const child = singleChild(element, container, path, errors, required);
    if (child === null)
        return undefined;
    const items = elementChildren(child, item, `${path}.${container}`, errors);
    const values = [];
    for (const entry of items) {
        let text = "";
        for (const node of entry.children) {
            if (typeof node === "string")
                text += node;
            else
                errors.push(`INVALID_STRUCTURE: <${item}> must contain text only`);
        }
        values.push(text);
    }
    for (const node of child.children) {
        if (typeof node === "string" && node.trim().length > 0)
            errors.push(`INVALID_STRUCTURE: unexpected text in <${container}>`);
        else if (typeof node !== "string" && node.name !== item)
            errors.push(`INVALID_STRUCTURE: unexpected <${node.name}> in <${container}>`);
    }
    return values;
}
export function exportAnimlMinimal(protocol) {
    const errors = validateForExport(protocol);
    if (errors.length > 0)
        return exportFailure(errors);
    try {
        const lines = [];
        lines.push('<?xml version="1.0" encoding="UTF-8"?>');
        lines.push('<animl-minimal version="1">');
        lines.push(`  <protocol id="${escapeXmlAttribute(protocol.protocol_id)}" version="${escapeXmlAttribute(protocol.version)}">`);
        lines.push(`    <name>${escapeXmlText(protocol.name)}</name>`);
        lines.push(`    <parameters>${escapeXmlText(canonicalJson(protocol.parameters))}</parameters>`);
        lines.push("    <hazards>");
        for (const hazard of protocol.hazards)
            lines.push(`      <hazard>${escapeXmlText(hazard)}</hazard>`);
        lines.push("    </hazards>");
        lines.push("    <stop-conditions>");
        for (const condition of protocol.stop_conditions)
            lines.push(`      <condition>${escapeXmlText(condition)}</condition>`);
        lines.push("    </stop-conditions>");
        lines.push("    <steps>");
        for (const step of protocol.steps) {
            const attributes = [
                `id="${escapeXmlAttribute(step.id)}"`,
                `action="${escapeXmlAttribute(step.action)}"`,
                ...(step.instrument === undefined ? [] : [`instrument="${escapeXmlAttribute(step.instrument)}"`]),
                ...(step.max_duration_s === undefined ? [] : [`max-duration-s="${step.max_duration_s}"`]),
                ...(step.hazard === undefined ? [] : [`hazard="${escapeXmlAttribute(step.hazard)}"`]),
            ];
            lines.push(`      <step ${attributes.join(" ")}>`);
            lines.push(`        <parameters>${escapeXmlText(canonicalJson(step.parameters))}</parameters>`);
            if (step.preconditions !== undefined) {
                lines.push("        <preconditions>");
                for (const precondition of step.preconditions)
                    lines.push(`          <precondition>${escapeXmlText(precondition)}</precondition>`);
                lines.push("        </preconditions>");
            }
            if (step.postconditions !== undefined) {
                lines.push("        <postconditions>");
                for (const postcondition of step.postconditions)
                    lines.push(`          <postcondition>${escapeXmlText(postcondition)}</postcondition>`);
                lines.push("        </postconditions>");
            }
            lines.push("      </step>");
        }
        lines.push("    </steps>");
        if (protocol.metadata !== undefined) {
            lines.push(`    <metadata>${escapeXmlText(canonicalJson(protocol.metadata))}</metadata>`);
        }
        lines.push("  </protocol>");
        lines.push("</animl-minimal>");
        return { ok: true, data: `${lines.join("\n")}\n`, errors: [] };
    }
    catch (error) {
        return exportFailure([`EXPORT_FAILED: ${error instanceof Error ? error.message : String(error)}`]);
    }
}
export function importAnimlMinimal(input) {
    const parsed = parseXml(input);
    if (parsed.element === null)
        return importFailure(parsed.errors);
    const root = parsed.element;
    const errors = [];
    if (root.name !== "animl-minimal")
        return importFailure([`INVALID_STRUCTURE: root element must be <animl-minimal>, got <${root.name}>`]);
    if (root.attributes.version !== "1") {
        return importFailure([`UNSUPPORTED_FORMAT_VERSION: animl-minimal version must be "1"`]);
    }
    for (const node of root.children) {
        if (typeof node === "string" && node.trim().length > 0)
            errors.push("INVALID_STRUCTURE: unexpected text in root");
        else if (typeof node !== "string" && node.name !== "protocol")
            errors.push(`INVALID_STRUCTURE: unexpected <${node.name}> in root`);
    }
    const protocolElement = singleChild(root, "protocol", "root", errors, true);
    if (protocolElement === null)
        return importFailure(errors);
    const id = protocolElement.attributes.id;
    const version = protocolElement.attributes.version;
    if (id === undefined || id.trim() === "")
        errors.push("INVALID_STRUCTURE: <protocol> is missing id");
    if (version === undefined || version.trim() === "")
        errors.push("INVALID_STRUCTURE: <protocol> is missing version");
    const allowedProtocolAttributes = new Set(["id", "version"]);
    for (const name of Object.keys(protocolElement.attributes)) {
        if (!allowedProtocolAttributes.has(name))
            errors.push(`INVALID_STRUCTURE: unexpected <protocol> attribute "${name}"`);
    }
    const name = childText(protocolElement, "name", "protocol", errors, true);
    const parameters = jsonChild(protocolElement, "parameters", "protocol", errors, true);
    const hazardsElement = singleChild(protocolElement, "hazards", "protocol", errors, true);
    const hazards = [];
    if (hazardsElement !== null) {
        for (const node of hazardsElement.children) {
            if (typeof node === "string") {
                if (node.trim().length > 0)
                    errors.push("INVALID_STRUCTURE: unexpected text in <hazards>");
            }
            else if (node.name === "hazard") {
                let text = "";
                for (const child of node.children) {
                    if (typeof child === "string")
                        text += child;
                    else
                        errors.push("INVALID_STRUCTURE: <hazard> must contain text only");
                }
                hazards.push(text);
            }
            else {
                errors.push(`INVALID_STRUCTURE: unexpected <${node.name}> in <hazards>`);
            }
        }
    }
    const stopConditions = stringListChild(protocolElement, "stop-conditions", "condition", "protocol", errors, true) ?? [];
    const stepsElement = singleChild(protocolElement, "steps", "protocol", errors, true);
    const steps = [];
    if (stepsElement !== null) {
        for (const node of stepsElement.children) {
            if (typeof node === "string") {
                if (node.trim().length > 0)
                    errors.push("INVALID_STRUCTURE: unexpected text in <steps>");
                continue;
            }
            if (node.name !== "step") {
                errors.push(`INVALID_STRUCTURE: unexpected <${node.name}> in <steps>`);
                continue;
            }
            const allowedStepAttributes = new Set(["id", "action", "instrument", "max-duration-s", "hazard"]);
            for (const attribute of Object.keys(node.attributes)) {
                if (!allowedStepAttributes.has(attribute))
                    errors.push(`INVALID_STRUCTURE: unexpected <step> attribute "${attribute}"`);
            }
            const stepId = node.attributes.id;
            const action = node.attributes.action;
            if (stepId === undefined || stepId.trim() === "")
                errors.push("INVALID_STRUCTURE: <step> is missing id");
            if (action === undefined || action.trim() === "")
                errors.push("INVALID_STRUCTURE: <step> is missing action");
            const stepParameters = jsonChild(node, "parameters", `step ${stepId ?? "?"}`, errors, true);
            const preconditions = stringListChild(node, "preconditions", "precondition", `step ${stepId ?? "?"}`, errors, false);
            const postconditions = stringListChild(node, "postconditions", "postcondition", `step ${stepId ?? "?"}`, errors, false);
            for (const child of node.children) {
                if (typeof child === "string") {
                    if (child.trim().length > 0)
                        errors.push("INVALID_STRUCTURE: unexpected text in <step>");
                }
                else if (!["parameters", "preconditions", "postconditions"].includes(child.name)) {
                    errors.push(`INVALID_STRUCTURE: unexpected <${child.name}> in <step>`);
                }
            }
            let maxDuration;
            if (node.attributes["max-duration-s"] !== undefined) {
                if (!/^[1-9][0-9]*$/.test(node.attributes["max-duration-s"])) {
                    errors.push("INVALID_STRUCTURE: <step> max-duration-s must be a positive integer");
                }
                else {
                    maxDuration = Number(node.attributes["max-duration-s"]);
                }
            }
            steps.push({
                id: stepId ?? "",
                action: action ?? "",
                ...(node.attributes.instrument === undefined ? {} : { instrument: node.attributes.instrument }),
                parameters: (isRecord(stepParameters) ? stepParameters : {}),
                ...(preconditions === undefined ? {} : { preconditions }),
                ...(postconditions === undefined ? {} : { postconditions }),
                ...(maxDuration === undefined ? {} : { max_duration_s: maxDuration }),
                ...(node.attributes.hazard === undefined ? {} : { hazard: node.attributes.hazard }),
            });
        }
    }
    const metadata = jsonChild(protocolElement, "metadata", "protocol", errors, false);
    if (protocolElement.children.length > 0) {
        for (const child of protocolElement.children) {
            if (typeof child === "string") {
                if (child.trim().length > 0)
                    errors.push("INVALID_STRUCTURE: unexpected text in <protocol>");
            }
            else if (!["name", "parameters", "hazards", "stop-conditions", "steps", "metadata"].includes(child.name)) {
                errors.push(`INVALID_STRUCTURE: unexpected <${child.name}> in <protocol>`);
            }
        }
    }
    if (errors.length > 0)
        return importFailure(errors);
    const protocol = {
        schema: LAB_PROTOCOL_SCHEMA,
        protocol_id: id,
        version: version,
        name: name,
        steps,
        parameters: parameters,
        hazards,
        stop_conditions: stopConditions,
        ...(metadata === undefined ? {} : { metadata: metadata }),
    };
    const protocolErrors = validateProtocol(protocol);
    if (protocolErrors.length > 0)
        return importFailure(protocolErrors.map((error) => `INVALID_PROTOCOL: ${error}`));
    return { ok: true, protocol, errors: [] };
}
// ---------------------------------------------------------------------------
// Minimal simple-model JSON adapter (clean-room fixture shape)
// ---------------------------------------------------------------------------
function strictKeys(record, allowed, path, errors) {
    const permitted = new Set(allowed);
    for (const key of Object.keys(record).sort()) {
        if (!permitted.has(key))
            errors.push(`INVALID_STRUCTURE: ${path}.${key} is not allowed`);
    }
}
export function exportAsmMinimal(protocol) {
    const errors = validateForExport(protocol);
    if (errors.length > 0)
        return exportFailure(errors);
    try {
        const document = {
            asm_minimal: "1",
            protocol: {
                id: protocol.protocol_id,
                version: protocol.version,
                name: protocol.name,
                parameters: protocol.parameters,
                hazards: protocol.hazards,
                stop_conditions: protocol.stop_conditions,
                ...(protocol.metadata === undefined ? {} : { metadata: protocol.metadata }),
                steps: protocol.steps.map((step) => ({
                    id: step.id,
                    action: step.action,
                    ...(step.instrument === undefined ? {} : { instrument: step.instrument }),
                    parameters: step.parameters,
                    ...(step.preconditions === undefined ? {} : { preconditions: step.preconditions }),
                    ...(step.postconditions === undefined ? {} : { postconditions: step.postconditions }),
                    ...(step.max_duration_s === undefined ? {} : { max_duration_s: step.max_duration_s }),
                    ...(step.hazard === undefined ? {} : { hazard: step.hazard }),
                })),
            },
        };
        return { ok: true, data: `${canonicalJson(document)}\n`, errors: [] };
    }
    catch (error) {
        return exportFailure([`EXPORT_FAILED: ${error instanceof Error ? error.message : String(error)}`]);
    }
}
export function importAsmMinimal(input) {
    let raw;
    try {
        raw = JSON.parse(input);
    }
    catch (error) {
        return importFailure([`MALFORMED_JSON: ${error instanceof Error ? error.message : String(error)}`]);
    }
    if (!isRecord(raw))
        return importFailure(["INVALID_STRUCTURE: asm-minimal document must be an object"]);
    const errors = [];
    strictKeys(raw, ["asm_minimal", "protocol"], "asm_minimal", errors);
    if (raw.asm_minimal !== "1")
        return importFailure([`UNSUPPORTED_FORMAT_VERSION: asm_minimal must be "1"`]);
    if (!isRecord(raw.protocol))
        return importFailure(["INVALID_STRUCTURE: protocol must be an object"]);
    const p = raw.protocol;
    strictKeys(p, ["id", "version", "name", "parameters", "hazards", "stop_conditions", "metadata", "steps"], "protocol", errors);
    if (!Array.isArray(p.steps)) {
        errors.push("INVALID_STRUCTURE: protocol.steps must be an array");
    }
    const steps = [];
    if (Array.isArray(p.steps)) {
        p.steps.forEach((step, index) => {
            const path = `protocol.steps[${index}]`;
            if (!isRecord(step)) {
                errors.push(`INVALID_STRUCTURE: ${path} must be an object`);
                return;
            }
            strictKeys(step, ["id", "action", "instrument", "parameters", "preconditions", "postconditions", "max_duration_s", "hazard"], path, errors);
            if (typeof step.id !== "string")
                errors.push(`INVALID_STRUCTURE: ${path}.id must be a string`);
            if (typeof step.action !== "string")
                errors.push(`INVALID_STRUCTURE: ${path}.action must be a string`);
            if (!isRecord(step.parameters))
                errors.push(`INVALID_STRUCTURE: ${path}.parameters must be an object`);
            if (step.preconditions !== undefined && !Array.isArray(step.preconditions))
                errors.push(`INVALID_STRUCTURE: ${path}.preconditions must be an array`);
            if (step.postconditions !== undefined && !Array.isArray(step.postconditions))
                errors.push(`INVALID_STRUCTURE: ${path}.postconditions must be an array`);
            if (step.max_duration_s !== undefined && typeof step.max_duration_s !== "number")
                errors.push(`INVALID_STRUCTURE: ${path}.max_duration_s must be a number`);
            steps.push({
                id: typeof step.id === "string" ? step.id : "",
                action: typeof step.action === "string" ? step.action : "",
                ...(typeof step.instrument === "string" ? { instrument: step.instrument } : {}),
                parameters: isRecord(step.parameters) ? step.parameters : {},
                ...(Array.isArray(step.preconditions) ? { preconditions: step.preconditions } : {}),
                ...(Array.isArray(step.postconditions) ? { postconditions: step.postconditions } : {}),
                ...(typeof step.max_duration_s === "number" ? { max_duration_s: step.max_duration_s } : {}),
                ...(typeof step.hazard === "string" ? { hazard: step.hazard } : {}),
            });
        });
    }
    if (errors.length > 0)
        return importFailure(errors);
    const protocol = {
        schema: LAB_PROTOCOL_SCHEMA,
        protocol_id: p.id,
        version: p.version,
        name: p.name,
        steps,
        parameters: p.parameters,
        hazards: p.hazards,
        stop_conditions: p.stop_conditions,
        ...(p.metadata === undefined ? {} : { metadata: p.metadata }),
    };
    const protocolErrors = validateProtocol(protocol);
    if (protocolErrors.length > 0)
        return importFailure(protocolErrors.map((error) => `INVALID_PROTOCOL: ${error}`));
    return { ok: true, protocol, errors: [] };
}
export const ANIML_MINIMAL_ADAPTER = {
    id: "animl-minimal-xml",
    format: "animl-minimal-xml",
    format_version: "1",
    importProtocol: importAnimlMinimal,
    exportProtocol: exportAnimlMinimal,
};
export const ASM_MINIMAL_ADAPTER = {
    id: "asm-minimal-json",
    format: "asm-minimal-json",
    format_version: "1",
    importProtocol: importAsmMinimal,
    exportProtocol: exportAsmMinimal,
};
