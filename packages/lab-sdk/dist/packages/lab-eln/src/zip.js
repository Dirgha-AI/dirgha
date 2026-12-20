/**
 * Minimal deterministic ZIP writer/reader for .eln archives (stored entries,
 * UTF-8 names, fixed DOS timestamp). Uses only node:zlib for reading deflated
 * entries. No external dependency and no clock or randomness in output.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { inflateRawSync } from "node:zlib";
import { ElnError } from "./errors.js";
const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = (1 << 5) | 1; // 1980-01-01
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
        let value = index;
        for (let bit = 0; bit < 8; bit += 1) {
            value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        }
        table[index] = value >>> 0;
    }
    return table;
})();
export function crc32(data) {
    let crc = 0xffffffff;
    for (let index = 0; index < data.length; index += 1) {
        crc = CRC_TABLE[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}
function validateEntryName(name) {
    if (typeof name !== "string" || name.length === 0)
        throw new ElnError("INVALID_EXPORT", "ZIP entry name must be a non-empty string");
    if (name.includes("\u0000") || name.includes("\\") || name.startsWith("/")) {
        throw new ElnError("INVALID_EXPORT", `Unsafe ZIP entry name: ${name}`);
    }
    const segments = name.split("/");
    if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
        throw new ElnError("INVALID_EXPORT", `Unsafe ZIP entry name: ${name}`);
    }
}
/** Build a deterministic stored-entry ZIP archive. */
export function createZip(entries) {
    if (!Array.isArray(entries))
        throw new ElnError("INVALID_EXPORT", "ZIP entries must be an array");
    if (entries.length > 0xffff)
        throw new ElnError("INVALID_EXPORT", "ZIP entry count exceeds format limit");
    const seen = new Set();
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const entry of entries) {
        if (typeof entry !== "object" || entry === null)
            throw new ElnError("INVALID_EXPORT", "ZIP entry must be an object");
        validateEntryName(entry.name);
        if (seen.has(entry.name))
            throw new ElnError("INVALID_EXPORT", `Duplicate ZIP entry name: ${entry.name}`);
        seen.add(entry.name);
        if (!(entry.data instanceof Uint8Array))
            throw new ElnError("INVALID_EXPORT", `ZIP entry ${entry.name} data must be bytes`);
        const nameBytes = Buffer.from(entry.name, "utf8");
        const data = Buffer.from(entry.data);
        const checksum = crc32(data);
        if (nameBytes.length > 0xffff)
            throw new ElnError("INVALID_EXPORT", `ZIP entry name is too long: ${entry.name}`);
        if (data.length > 0xffffffff || offset > 0xffffffff)
            throw new ElnError("INVALID_EXPORT", "ZIP archive exceeds format limit");
        const local = Buffer.alloc(30);
        local.writeUInt32LE(LOCAL_SIGNATURE, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(FLAG_UTF8, 6);
        local.writeUInt16LE(0, 8);
        local.writeUInt16LE(FIXED_DOS_TIME, 10);
        local.writeUInt16LE(FIXED_DOS_DATE, 12);
        local.writeUInt32LE(checksum, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        local.writeUInt16LE(0, 28);
        localParts.push(local, nameBytes, data);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(FLAG_UTF8, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(FIXED_DOS_TIME, 12);
        central.writeUInt16LE(FIXED_DOS_DATE, 14);
        central.writeUInt32LE(checksum, 16);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        centralParts.push(central, nameBytes);
        offset += local.length + nameBytes.length + data.length;
    }
    const centralDirectory = Buffer.concat(centralParts);
    if (offset + centralDirectory.length > 0xffffffff)
        throw new ElnError("INVALID_EXPORT", "ZIP archive exceeds format limit");
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDirectory.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return new Uint8Array(Buffer.concat([...localParts, centralDirectory, eocd]));
}
/** Read and structurally validate ZIP entries; returns errors instead of throwing. */
export function readZipEntries(input) {
    const errors = [];
    if (!(input instanceof Uint8Array))
        return { entries: [], errors: ["ZIP input must be bytes"] };
    const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    if (bytes.length < 22)
        return { entries: [], errors: ["ZIP archive is too short"] };
    let eocdOffset = -1;
    const minOffset = Math.max(0, bytes.length - 22 - 0xffff);
    for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
        if (bytes.readUInt32LE(offset) === EOCD_SIGNATURE && bytes.readUInt16LE(offset + 20) === bytes.length - offset - 22) {
            eocdOffset = offset;
            break;
        }
    }
    if (eocdOffset < 0)
        return { entries: [], errors: ["ZIP end-of-central-directory record not found"] };
    const disk = bytes.readUInt16LE(eocdOffset + 4);
    const centralDisk = bytes.readUInt16LE(eocdOffset + 6);
    const diskEntries = bytes.readUInt16LE(eocdOffset + 8);
    const totalEntries = bytes.readUInt16LE(eocdOffset + 10);
    const centralSize = bytes.readUInt32LE(eocdOffset + 12);
    const centralOffset = bytes.readUInt32LE(eocdOffset + 16);
    if (disk !== 0 || centralDisk !== 0)
        errors.push("multi-disk ZIP archives are not supported");
    if (diskEntries !== totalEntries)
        errors.push("ZIP entry counts do not match");
    if (centralOffset + centralSize > bytes.length || centralOffset > eocdOffset)
        errors.push("ZIP central directory bounds are invalid");
    if (errors.length > 0)
        return { entries: [], errors };
    const entries = [];
    const seen = new Set();
    let position = centralOffset;
    for (let index = 0; index < totalEntries; index += 1) {
        if (position + 46 > centralOffset + centralSize) {
            errors.push(`ZIP central directory entry ${index} is truncated`);
            break;
        }
        if (bytes.readUInt32LE(position) !== CENTRAL_SIGNATURE) {
            errors.push(`ZIP central directory entry ${index} has an invalid signature`);
            break;
        }
        const flags = bytes.readUInt16LE(position + 8);
        const method = bytes.readUInt16LE(position + 10);
        const checksum = bytes.readUInt32LE(position + 16);
        const compressedSize = bytes.readUInt32LE(position + 20);
        const uncompressedSize = bytes.readUInt32LE(position + 24);
        const nameLength = bytes.readUInt16LE(position + 28);
        const extraLength = bytes.readUInt16LE(position + 30);
        const commentLength = bytes.readUInt16LE(position + 32);
        const localOffset = bytes.readUInt32LE(position + 42);
        const nameStart = position + 46;
        const nextPosition = nameStart + nameLength + extraLength + commentLength;
        if (nextPosition > centralOffset + centralSize) {
            errors.push(`ZIP central directory entry ${index} name is truncated`);
            break;
        }
        const name = bytes.subarray(nameStart, nameStart + nameLength).toString("utf8");
        try {
            validateEntryName(name);
        }
        catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
        }
        if (seen.has(name))
            errors.push(`duplicate ZIP entry name: ${name}`);
        seen.add(name);
        if ((flags & 0x0001) !== 0)
            errors.push(`ZIP entry ${name} is encrypted`);
        if ((flags & 0x0008) !== 0)
            errors.push(`ZIP entry ${name} uses an unsupported data descriptor`);
        if (method !== 0 && method !== 8)
            errors.push(`ZIP entry ${name} uses unsupported compression method ${method}`);
        if (localOffset + 30 > centralOffset) {
            errors.push(`ZIP entry ${name} local header is out of bounds`);
            position = nextPosition;
            continue;
        }
        if (bytes.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
            errors.push(`ZIP entry ${name} local header signature is invalid`);
            position = nextPosition;
            continue;
        }
        const localNameLength = bytes.readUInt16LE(localOffset + 26);
        const localExtraLength = bytes.readUInt16LE(localOffset + 28);
        const localNameStart = localOffset + 30;
        const dataStart = localNameStart + localNameLength + localExtraLength;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > centralOffset) {
            errors.push(`ZIP entry ${name} data is out of bounds`);
            position = nextPosition;
            continue;
        }
        const localName = bytes.subarray(localNameStart, localNameStart + localNameLength).toString("utf8");
        if (localName !== name)
            errors.push(`ZIP entry ${name} local header name mismatch`);
        const localMethod = bytes.readUInt16LE(localOffset + 8);
        if (localMethod !== method)
            errors.push(`ZIP entry ${name} local header compression method mismatch`);
        const compressed = bytes.subarray(dataStart, dataEnd);
        let data = null;
        if (method === 0) {
            if (compressedSize !== uncompressedSize)
                errors.push(`ZIP entry ${name} stored sizes do not match`);
            data = Buffer.from(compressed);
        }
        else if (method === 8) {
            try {
                data = inflateRawSync(compressed);
            }
            catch {
                errors.push(`ZIP entry ${name} deflate stream is invalid`);
            }
        }
        if (data !== null) {
            if (data.length !== uncompressedSize)
                errors.push(`ZIP entry ${name} uncompressed size mismatch`);
            if (crc32(data) !== checksum)
                errors.push(`ZIP entry ${name} CRC-32 mismatch`);
            entries.push({
                name,
                data: new Uint8Array(data),
                method: method === 8 ? 8 : 0,
                crc32: checksum,
                compressedSize,
                uncompressedSize,
            });
        }
        position = nextPosition;
    }
    if (position !== centralOffset + centralSize)
        errors.push("ZIP central directory has trailing or missing bytes");
    return { entries, errors };
}
