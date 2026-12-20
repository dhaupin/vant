// ============================================================================
// VENDORED FILE - do not edit by hand. See VENDOR.json and README.md here.
//
// Source: dhaupin/mycelium @ 2584986
//   integrations/vant/lib/mycelium-snapshot.js
//   shared/codec-core.js                          (-> ./codec-core.js)
//
// Local patches, both marked `[vant-vendor]` below:
//   1. the codec-core require is local (`./codec-core`) instead of the
//      monorepo-relative `../../../shared/codec-core`;
//   2. a zero-byte `<file>.delta` sidecar reads as "no records" instead of
//      throwing `not a mycelium delta journal` (mycelium#50).
//
// Re-vendor from the recorded commit when the MYCS3/MYCD3 format changes.
// ============================================================================

/**
 * Portable Mycelium snapshot reader for Node.
 *
 * Reads `MYCS1`/`MYCS2`/`MYCS3`/`MYCS4` snapshots and writes checksummed
 * `MYCS3` snapshots. Node decodes the packed D4/E8 codecs, searches,
 * appends vectors, and saves without a Python process or a sidecar.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// [vant-vendor] patch 1: local copy of mycelium's shared/codec-core.js.
const codecCore = require('./codec-core');

const MAGIC = Buffer.from('MYCS3\n');
const MAGIC_V2 = Buffer.from('MYCS2\n');
const MAGIC_V1 = Buffer.from('MYCS1\n');
const MAGIC4 = Buffer.from('MYCS4\n');
const DELTA_MAGIC = Buffer.from('MYCD3\n');
const DELTA_MAGIC_V2 = Buffer.from('MYCD2\n');
const DELTA_MAGIC_V1 = Buffer.from('MYCD1\n');

const MAX_MANIFEST_BYTES = 256 * 1024 * 1024;
const MAX_DELTA_KEY_BYTES = 0xffff;
const LANE_VISIBILITIES = new Set(['public', 'private']);
const CODEC_ALIASES = new Map([['e8_residual', 'packed-residual-e8']]);
const CODEC_IDS = new Set([
    'packed-residual-e8',
    'packed-e8',
    'packed-d4',
    'scalar-int8'
]);

function normalizeLaneVisibility(value) {
    if (value === undefined || value === null) return 'public';
    const scope = String(value).trim().toLowerCase();
    if (!LANE_VISIBILITIES.has(scope)) {
        throw new Error(
            `lane visibility must be one of ['private', 'public'], not ${JSON.stringify(value)}`
        );
    }
    return scope;
}

function readUInt32(buffer, offset) {
    if (offset + 4 > buffer.length) {
        throw new Error('truncated mycelium portable snapshot');
    }
    return buffer.readUInt32LE(offset);
}

const MYCS4_HEADER_SIZE = 64;
const MYCS4_ENTRY_SIZE = 32;
const MYCS4_REQUIRED = [1, 2, 3, 4, 5];

function readUInt64(buffer, offset) {
    if (offset + 8 > buffer.length) {
        throw new Error('truncated mycelium portable snapshot');
    }
    const value = buffer.readBigUInt64LE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('mycelium portable snapshot offset is too large');
    }
    return Number(value);
}

function canonicalNumber(value) {
    if (value === 0) return '0';
    if (!Number.isFinite(value)) {
        throw new Error('canonical JSON cannot hold a non-finite number');
    }
    const [mantissa, exponent] = Number(value).toExponential(17).split('e');
    const trimmed = mantissa.replace(/0+$/, '').replace(/\.$/, '');
    const power = Number(exponent);
    return `${trimmed}e${power >= 0 ? '+' : ''}${power}`;
}

function canonicalJson(value) {
    if (value === null) return 'null';
    if (value === true) return 'true';
    if (value === false) return 'false';
    if (typeof value === 'number') return canonicalNumber(value);
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (typeof value === 'object') {
        return `{${Object.keys(value)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
            .join(',')}}`;
    }
    throw new Error(`unsupported canonical JSON value: ${typeof value}`);
}

function mycs4ContentHash(manifest) {
    const body = {};
    for (const [key, value] of Object.entries(manifest)) {
        if (key !== 'content_hash' && key !== 'created' && key !== 'updated') {
            body[key] = value;
        }
    }
    return crypto.createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function decodeUtf8(bytes, label = 'snapshot text') {
    try {
        return UTF8_DECODER.decode(bytes);
    } catch (error) {
        throw new Error(`${label} is not valid UTF-8`);
    }
}

function validatePayload(payload, path = 'payload') {
    const seen = new Set();
    const check = (value, where) => {
        if (value === null) return;
        const kind = typeof value;
        if (kind === 'string' || kind === 'boolean') return;
        if (kind === 'number') {
            if (!Number.isFinite(value)) {
                throw new Error(`${where} is not a finite JSON number`);
            }
            return;
        }
        if (kind !== 'object') {
            throw new Error(`${where} has unsupported type ${kind}`);
        }
        if (seen.has(value)) {
            throw new Error(`${where} is circular`);
        }
        seen.add(value);
        try {
            if (Array.isArray(value)) {
                value.forEach((item, index) => check(item, `${where}[${index}]`));
                return;
            }
            const proto = Object.getPrototypeOf(value);
            if (proto !== Object.prototype && proto !== null) {
                const name = value && value.constructor && value.constructor.name
                    ? value.constructor.name
                    : 'object';
                throw new Error(`${where} has unsupported type ${name}`);
            }
            for (const [key, item] of Object.entries(value)) {
                check(item, `${where}.${key}`);
            }
        } finally {
            seen.delete(value);
        }
    };
    check(payload, path);
    return payload;
}

function compareKeys(left, right) {
    const a = String(left);
    const b = String(right);
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
        const x = a.codePointAt(i);
        const y = b.codePointAt(j);
        if (x !== y) return x < y ? -1 : 1;
        i += x > 0xffff ? 2 : 1;
        j += y > 0xffff ? 2 : 1;
    }
    if (i < a.length) return 1;
    if (j < b.length) return -1;
    return 0;
}

function validateManifest(manifest, codesLength = null) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('mycelium portable manifest must be an object');
    }
    const { dim, count } = manifest;
    if (!Number.isInteger(dim) || dim <= 0) {
        throw new Error('mycelium portable manifest dim must be a positive integer');
    }
    if (!Number.isInteger(count) || count < 0) {
        throw new Error('mycelium portable manifest count must be a non-negative integer');
    }
    if (!Array.isArray(manifest.keys) || manifest.keys.length !== count) {
        throw new Error('mycelium portable manifest keys do not match count');
    }
    if (manifest.keys.some((key) => typeof key !== 'string')) {
        throw new Error('mycelium portable manifest keys must be strings');
    }
    if (new Set(manifest.keys).size !== manifest.keys.length) {
        throw new Error('mycelium portable manifest keys must be unique');
    }
    if (manifest.payloads !== undefined) {
        if (!Array.isArray(manifest.payloads)) {
            throw new Error('mycelium portable manifest payloads must be an array');
        }
        if (manifest.payloads.length !== 0 && manifest.payloads.length !== count) {
            throw new Error('mycelium portable manifest payloads do not match count');
        }
    }
    if (manifest.code_nbytes !== undefined) {
        if (!Number.isInteger(manifest.code_nbytes) || manifest.code_nbytes <= 0) {
            throw new Error(
                'mycelium portable manifest code_nbytes must be a positive integer'
            );
        }
        if (
            codesLength !== null &&
            codesLength !== count * manifest.code_nbytes
        ) {
            throw new Error('mycelium portable manifest codes length does not match count');
        }
    }
    return manifest;
}

function normalizeCodecId(value) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error('mycelium codec id must be a non-empty string');
    }
    const id = CODEC_ALIASES.get(value) || value;
    if (!CODEC_IDS.has(id)) {
        throw new Error(`unknown mycelium codec: ${value}`);
    }
    return id;
}

function validateCodecDescriptor(manifest) {
    const descriptor = manifest.codec_descriptor;
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
        throw new Error('codec descriptor must be an object');
    }
    for (const key of ['id', 'version', 'params', 'digest']) {
        if (!(key in descriptor)) {
            throw new Error(`codec descriptor is missing ${key}`);
        }
    }
    const id = normalizeCodecId(descriptor.id);
    if (descriptor.version !== 1) {
        throw new Error(`unsupported codec descriptor version: ${descriptor.version}`);
    }
    const params = descriptor.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error('codec descriptor params must be an object');
    }
    if (
        typeof descriptor.digest !== 'string' ||
        !/^[0-9a-f]{64}$/.test(descriptor.digest)
    ) {
        throw new Error(
            'codec descriptor digest must be 64 lowercase hex characters'
        );
    }
    const actual = crypto
        .createHash('sha256')
        .update(canonicalJson(params), 'utf8')
        .digest('hex');
    if (actual !== descriptor.digest) {
        throw new Error('codec descriptor digest mismatch');
    }
    if (manifest.codec !== undefined && manifest.codec !== null) {
        if (normalizeCodecId(manifest.codec) !== id) {
            throw new Error('codec descriptor id disagrees with manifest codec');
        }
    }
    for (const field of [
        'dim',
        'code_nbytes',
        'n_blocks',
        'bits',
        'base_bits',
        'residual_bits'
    ]) {
        if (
            params[field] !== undefined &&
            params[field] !== null &&
            manifest[field] !== undefined &&
            manifest[field] !== null &&
            Number(params[field]) !== Number(manifest[field])
        ) {
            throw new Error(`codec descriptor ${field} disagrees with manifest`);
        }
    }
    return descriptor;
}

function parseMycs4(raw) {
    if (raw.length < MYCS4_HEADER_SIZE) {
        throw new Error('truncated MYCS4 snapshot header');
    }
    if (!raw.subarray(0, MAGIC4.length).equals(MAGIC4)) {
        throw new Error('not a MYCS4 snapshot');
    }
    const version = raw.readUInt16LE(6);
    const flags = raw.readUInt16LE(8);
    const headerSize = raw.readUInt16LE(10);
    if (version !== 1) throw new Error(`unsupported MYCS4 header version: ${version}`);
    if (flags !== 0) throw new Error(`unsupported MYCS4 flags: ${flags}`);
    if (headerSize !== MYCS4_HEADER_SIZE) {
        throw new Error(`unsupported MYCS4 header size: ${headerSize}`);
    }
    const sectionCount = raw.readUInt32LE(12);
    const fileLength = readUInt64(raw, 16);
    const directoryOffset = readUInt64(raw, 24);
    const directoryLength = raw.readUInt32LE(32);
    const headerCrc = raw.readUInt32LE(36);
    if (crc32(raw.subarray(0, 36)) !== headerCrc) {
        throw new Error('MYCS4 header checksum mismatch');
    }
    for (let index = 40; index < MYCS4_HEADER_SIZE; index += 1) {
        if (raw[index] !== 0) {
            throw new Error('MYCS4 header reserved bytes are not zero');
        }
    }
    if (fileLength !== raw.length) {
        throw new Error('MYCS4 file length does not match the file');
    }
    if (directoryOffset !== MYCS4_HEADER_SIZE) {
        throw new Error('MYCS4 directory must follow the header');
    }
    if (directoryLength !== sectionCount * MYCS4_ENTRY_SIZE) {
        throw new Error('MYCS4 directory length does not match section count');
    }
    const sections = new Map();
    let previousId = -1;
    let previousEnd = MYCS4_HEADER_SIZE + directoryLength;
    for (let index = 0; index < sectionCount; index += 1) {
        const base = directoryOffset + index * MYCS4_ENTRY_SIZE;
        const sectionId = raw.readUInt32LE(base);
        const sectionFlags = raw.readUInt32LE(base + 4);
        const offset = readUInt64(raw, base + 8);
        const length = readUInt64(raw, base + 16);
        const sectionCrc = raw.readUInt32LE(base + 24);
        const reserved = raw.readUInt32LE(base + 28);
        if (sectionId <= previousId) {
            throw new Error('MYCS4 sections are not sorted by id');
        }
        previousId = sectionId;
        if (sectionFlags !== 0 || reserved !== 0) {
            throw new Error('MYCS4 section flags or reserved bytes are not zero');
        }
        if (offset < previousEnd || offset % 8 !== 0) {
            throw new Error('MYCS4 section offset is invalid');
        }
        if (offset + length > fileLength) {
            throw new Error('MYCS4 section runs past the end of the file');
        }
        sections.set(sectionId, { offset, length, crc: sectionCrc });
        previousEnd = offset + length;
    }
    for (const sectionId of MYCS4_REQUIRED) {
        if (!sections.has(sectionId)) {
            throw new Error(`MYCS4 snapshot is missing required section ${sectionId}`);
        }
    }
    const section = (sectionId) => {
        const entry = sections.get(sectionId);
        const bytes = raw.subarray(entry.offset, entry.offset + entry.length);
        if (crc32(bytes) !== entry.crc) {
            throw new Error(`MYCS4 section ${sectionId} checksum mismatch`);
        }
        return bytes;
    };
    const manifest = JSON.parse(decodeUtf8(section(1), 'MYCS4 manifest'));
    if (manifest.version !== 4) throw new Error('MYCS4 manifest version is not 4');
    if (manifest.content_hash !== mycs4ContentHash(manifest)) {
        throw new Error('MYCS4 manifest content hash mismatch');
    }
    if (manifest.codec !== undefined && manifest.codec !== null) {
        normalizeCodecId(manifest.codec);
    }
    if (manifest.codec_descriptor !== undefined) {
        validateCodecDescriptor(manifest);
    }
    for (const field of ['dim', 'count', 'code_nbytes']) {
        const value = manifest[field];
        const invalid =
            !Number.isInteger(value) ||
            (field === 'count' ? value < 0 : value <= 0);
        if (invalid) {
            throw new Error(`MYCS4 manifest ${field} is out of range`);
        }
    }
    const count = Number(manifest.count);
    const indexBytes = section(2);
    if (indexBytes.length !== (count + 1) * 16) {
        throw new Error('MYCS4 record index has the wrong length');
    }
    const keyBlob = section(3);
    const payloadBlob = section(4);
    if (readUInt64(indexBytes, 0) !== 0 || readUInt64(indexBytes, 8) !== 0) {
        throw new Error('MYCS4 record index must start at zero');
    }
    if (
        readUInt64(indexBytes, count * 16) !== keyBlob.length ||
        readUInt64(indexBytes, count * 16 + 8) !== payloadBlob.length
    ) {
        throw new Error('MYCS4 record index does not cover the blobs');
    }
    const keys = [];
    const payloads = [];
    for (let item = 0; item < count; item += 1) {
        const keyStart = readUInt64(indexBytes, item * 16);
        const payloadStart = readUInt64(indexBytes, item * 16 + 8);
        const keyEnd = readUInt64(indexBytes, (item + 1) * 16);
        const payloadEnd = readUInt64(indexBytes, (item + 1) * 16 + 8);
        if (keyStart > keyEnd || keyEnd > keyBlob.length) {
            throw new Error('MYCS4 key offsets are invalid');
        }
        if (payloadStart > payloadEnd || payloadEnd > payloadBlob.length) {
            throw new Error('MYCS4 payload offsets are invalid');
        }
        keys.push(decodeUtf8(keyBlob.subarray(keyStart, keyEnd), 'MYCS4 key'));
        const payloadBytes = payloadBlob.subarray(payloadStart, payloadEnd);
        payloads.push(
            payloadBytes.length
                ? JSON.parse(decodeUtf8(payloadBytes, 'MYCS4 payload'))
                : null
        );
    }
    const codes = section(5);
    const codeNbytes = Number(manifest.code_nbytes);
    if (codes.length !== count * codeNbytes) {
        throw new Error('MYCS4 codes length does not match the manifest');
    }
    manifest.keys = keys;
    manifest.payloads = payloads;
    validateManifest(manifest, codes.length);
    const payloadIndex = sections.has(256) ? section(256) : null;
    return { manifest, codes, sections, payloadIndex };
}

function readMycs4Record(raw, index) {
    const { manifest, sections } = parseMycs4(raw);
    const count = Number(manifest.count);
    if (!Number.isInteger(index)) {
        throw new Error('record index must be an integer');
    }
    if (index < 0 || index >= count) {
        throw new Error(`record index ${index} is outside 0..${count - 1}`);
    }
    const indexEntry = sections.get(2);
    const keyStart = readUInt64(raw, indexEntry.offset + index * 16);
    const payloadStart = readUInt64(raw, indexEntry.offset + index * 16 + 8);
    const keyEnd = readUInt64(raw, indexEntry.offset + (index + 1) * 16);
    const payloadEnd = readUInt64(raw, indexEntry.offset + (index + 1) * 16 + 8);
    const keyEntry = sections.get(3);
    const payloadEntry = sections.get(4);
    const codeEntry = sections.get(5);
    const key = decodeUtf8(
        raw.subarray(keyEntry.offset + keyStart, keyEntry.offset + keyEnd),
        'MYCS4 key'
    );
    const payloadBytes = raw.subarray(
        payloadEntry.offset + payloadStart,
        payloadEntry.offset + payloadEnd
    );
    const codeNbytes = Number(manifest.code_nbytes);
    const code = raw.subarray(
        codeEntry.offset + index * codeNbytes,
        codeEntry.offset + (index + 1) * codeNbytes
    );
    return {
        key,
        payload: payloadBytes.length
            ? JSON.parse(decodeUtf8(payloadBytes, 'MYCS4 payload'))
            : null,
        code
    };
}

function writeDurable(file, contents, durable) {
    const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
    try {
        if (durable) {
            const descriptor = fs.openSync(temporary, 'w');
            try {
                let written = 0;
                while (written < contents.length) {
                    const chunk = fs.writeSync(
                        descriptor,
                        contents,
                        written,
                        contents.length - written
                    );
                    if (chunk <= 0) throw new Error('snapshot write made no progress');
                    written += chunk;
                }
                fs.fsyncSync(descriptor);
            } finally {
                fs.closeSync(descriptor);
            }
        } else {
            fs.writeFileSync(temporary, contents);
        }
        fs.renameSync(temporary, file);
    } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    if (durable) {
        try {
            const descriptor = fs.openSync(path.dirname(file), 'r');
            try {
                fs.fsyncSync(descriptor);
            } finally {
                fs.closeSync(descriptor);
            }
        } catch (error) {
            if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM', 'EBADF'].includes(error.code)) throw error;
        }
    }
}

function fsyncDirectory(file) {
    try {
        const descriptor = fs.openSync(path.dirname(file), 'r');
        try {
            fs.fsyncSync(descriptor);
        } finally {
            fs.closeSync(descriptor);
        }
    } catch (error) {
        if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM', 'EBADF'].includes(error.code)) throw error;
    }
}

function writeAll(descriptor, buffer) {
    let written = 0;
    while (written < buffer.length) {
        const chunk = fs.writeSync(descriptor, buffer, written, buffer.length - written);
        if (chunk <= 0) throw new Error('journal write made no progress');
        written += chunk;
    }
}

function validateDeltaKey(value, label = 'snapshot delta id') {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`${label} must be a non-empty string`);
    }
    const key = Buffer.from(value, 'utf8');
    if (key.length > MAX_DELTA_KEY_BYTES) {
        throw new Error('delta key is too long');
    }
    return key;
}

function appendDelta(file, items, durable) {
    if (!Array.isArray(items)) {
        throw new Error('appendDelta needs an array of records');
    }
    const encoded = items.map((item, index) => {
        const op = item && item.op !== undefined ? item.op : 1;
        if (op !== 1 && op !== 2) {
            throw new Error(`unknown delta operation: ${op}`);
        }
        const key = validateDeltaKey(item.id, `delta record ${index + 1} id`);
        let payload = Buffer.alloc(0);
        let values = new Float32Array(0);
        if (op === 1) {
            const value = item.payload === undefined || item.payload === null
                ? {}
                : item.payload;
            validatePayload(value, `delta payload for ${item.id}`);
            const serialized = JSON.stringify(value);
            if (serialized === undefined) {
                throw new Error(`delta payload for ${item.id} is not JSON`);
            }
            payload = Buffer.from(serialized, 'utf8');
            values = item.vector instanceof Float32Array
                ? item.vector
                : Float32Array.from(item.vector || []);
            for (let position = 0; position < values.length; position += 1) {
                if (!Number.isFinite(values[position])) {
                    throw new Error(`delta vector contains a non-finite value at ${position}`);
                }
            }
        }
        const header = Buffer.alloc(11);
        header.writeUInt8(op, 0);
        header.writeUInt16LE(key.length, 1);
        header.writeUInt32LE(payload.length, 3);
        header.writeUInt32LE(values.length, 7);
        const body = Buffer.alloc(values.length * 4);
        for (let index = 0; index < values.length; index += 1) {
            body.writeFloatLE(values[index], index * 4);
        }
        const record = Buffer.concat([header, key, payload, body]);
        const checksum = Buffer.alloc(4);
        checksum.writeUInt32LE(crc32(record), 0);
        return Buffer.concat([record, checksum]);
    });
    const created = !fs.existsSync(file);
    const size = created ? 0 : fs.statSync(file).size;
    if (size > 0) {
        const header = Buffer.alloc(6);
        const headerFd = fs.openSync(file, 'r');
        try {
            fs.readSync(headerFd, header, 0, 6, 0);
        } finally {
            fs.closeSync(headerFd);
        }
        if (header.equals(DELTA_MAGIC_V1) || header.equals(DELTA_MAGIC_V2)) {
            throw new Error('legacy delta journal: run save() to compact before appending');
        }
        if (!header.equals(DELTA_MAGIC)) {
            throw new Error('not a mycelium delta journal');
        }
    }
    const descriptor = fs.openSync(file, 'a');
    try {
        if (size === 0) {
            writeAll(descriptor, DELTA_MAGIC);
        }
        for (const record of encoded) {
            writeAll(descriptor, record);
        }
        if (durable) fs.fsyncSync(descriptor);
    } finally {
        fs.closeSync(descriptor);
    }
    if (durable && created) fsyncDirectory(file);
}

function readDelta(file) {
    const raw = fs.readFileSync(file);
    if (raw.length === 0) {
        const empty = [];
        empty.version = 3;
        empty.bytes = 0;
        empty.deletes = 0;
        empty.duplicates = 0;
        empty.duplicate_records = 0;
        return empty;
    }
    let version;
    if (raw.length >= DELTA_MAGIC.length && raw.subarray(0, DELTA_MAGIC.length).equals(DELTA_MAGIC)) {
        version = 3;
    } else if (raw.length >= DELTA_MAGIC_V2.length && raw.subarray(0, DELTA_MAGIC_V2.length).equals(DELTA_MAGIC_V2)) {
        version = 2;
    } else if (raw.length >= DELTA_MAGIC_V1.length && raw.subarray(0, DELTA_MAGIC_V1.length).equals(DELTA_MAGIC_V1)) {
        version = 1;
    } else {
        throw new Error('not a mycelium delta journal');
    }
    const records = [];
    const counts = new Map();
    let deletes = 0;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let offset = 6;
    while (offset < raw.length) {
        const recordStart = offset;
        let op = 1;
        let headerLength = 10;
        let keyLength;
        let payloadLength;
        let dim;
        if (version === 3) {
            if (offset + 11 > raw.length) {
                throw new Error('truncated mycelium delta journal');
            }
            op = raw.readUInt8(offset);
            if (op !== 1 && op !== 2) {
                throw new Error(`unknown delta operation: ${op}`);
            }
            keyLength = raw.readUInt16LE(offset + 1);
            payloadLength = raw.readUInt32LE(offset + 3);
            dim = raw.readUInt32LE(offset + 7);
            headerLength = 11;
        } else {
            if (offset + 10 > raw.length) {
                throw new Error('truncated mycelium delta journal');
            }
            keyLength = raw.readUInt16LE(offset);
            payloadLength = raw.readUInt32LE(offset + 2);
            dim = raw.readUInt32LE(offset + 6);
        }
        const recordEnd = offset + headerLength + keyLength + payloadLength + dim * 4;
        if (recordEnd > raw.length) {
            throw new Error('truncated mycelium delta journal');
        }
        if (version >= 2) {
            if (recordEnd + 4 > raw.length) {
                throw new Error('truncated mycelium delta journal');
            }
            const expected = raw.readUInt32LE(recordEnd);
            const actual = crc32(raw.subarray(recordStart, recordEnd));
            if (expected !== actual) {
                throw new Error('mycelium delta checksum mismatch');
            }
        }
        offset += headerLength;
        const id = decodeUtf8(
            raw.subarray(offset, offset + keyLength),
            'delta key'
        );
        if (!id) {
            throw new Error('delta record has an empty key');
        }
        offset += keyLength;
        const payload = payloadLength
            ? JSON.parse(
                decodeUtf8(
                    raw.subarray(offset, offset + payloadLength),
                    'delta payload'
                )
            )
            : null;
        offset += payloadLength;
        let vector = null;
        if (dim > 0) {
            vector = new Float32Array(dim);
            for (let index = 0; index < dim; index += 1) {
                const value = view.getFloat32(offset + index * 4, true);
                if (!Number.isFinite(value)) {
                    throw new Error(`delta vector contains a non-finite value at ${index}`);
                }
                vector[index] = value;
            }
        }
        offset = recordEnd + (version >= 2 ? 4 : 0);
        records.push({ op, id, vector, payload });
        counts.set(id, (counts.get(id) || 0) + 1);
        if (op === 2) deletes += 1;
    }
    records.version = version;
    records.bytes = raw.length;
    records.deletes = deletes;
    let duplicates = 0;
    let duplicateRecords = 0;
    for (const count of counts.values()) {
        if (count > 1) {
            duplicates += 1;
            duplicateRecords += count - 1;
        }
    }
    records.duplicates = duplicates;
    records.duplicate_records = duplicateRecords;
    return records;
}

const {
    CRC_TABLE,
    crc32,
    roundEven,
    nearestE8,
    readBits,
    writeBits,
    encodeE8,
    d4CodecFromManifest,
    e8BaseCodecFromManifest,
    e8CodecFromManifest
} = codecCore;

function validateVector(vector, dim) {
    if (!vector || vector.length !== dim) {
        throw new Error(`vector must be ${dim}D, got ${vector ? vector.length : 0}D`);
    }
    for (let index = 0; index < dim; index += 1) {
        if (!Number.isFinite(vector[index])) {
            throw new Error(`vector contains a non-finite value at ${index}`);
        }
    }
}

function encodeVector(vector, manifest) {
    validateVector(vector, manifest.dim);
    return Buffer.from(encodeE8(e8CodecFromManifest(manifest), vector));
}

function encodeE8BaseVector(vector, manifest) {
    validateVector(vector, manifest.dim);
    return Buffer.from(codecCore.encodeE8Base(e8BaseCodecFromManifest(manifest), vector));
}

function resolveDecoder(manifest) {
    if (manifest.codec === 'packed-d4') {
        return {
            kind: 'packed-d4',
            codec: d4CodecFromManifest(manifest),
            decode: codecCore.decodeD4Into
        };
    }
    if (manifest.codec === 'packed-e8') {
        return {
            kind: 'packed-e8',
            codec: e8BaseCodecFromManifest(manifest),
            decode: codecCore.decodeE8BaseInto
        };
    }
    if (manifest.codec && manifest.codec !== 'packed-residual-e8') {
        throw new Error(`unsupported mycelium codec: ${manifest.codec}`);
    }
    return {
        kind: 'packed-residual-e8',
        codec: e8CodecFromManifest(manifest),
        decode: codecCore.decodeE8Into
    };
}

function resolveEncoder(manifest) {
    if (manifest.codec === 'packed-e8') {
        return {
            kind: 'packed-e8',
            codec: e8BaseCodecFromManifest(manifest),
            encode: codecCore.encodeE8Base
        };
    }
    return {
        kind: 'packed-residual-e8',
        codec: e8CodecFromManifest(manifest),
        encode: codecCore.encodeE8
    };
}

const WRITABLE_CODECS = new Set(['packed-residual-e8', 'packed-e8']);

function writableCodec(codec) {
    return WRITABLE_CODECS.has(codec || 'packed-residual-e8');
}

function requireWritableCodec(codec) {
    if (!writableCodec(codec)) {
        throw new Error(
            `Node writes only packed-residual-e8 or packed-e8, not ${codec || 'unknown'}`
        );
    }
}

function encodeForManifest(vector, manifest) {
    if (manifest.codec === 'packed-e8') return encodeE8BaseVector(vector, manifest);
    return encodeVector(vector, manifest);
}

function decodeD4Into(code, out, offset, manifest) {
    return codecCore.decodeD4Into(d4CodecFromManifest(manifest), code, out, offset);
}

function decodeE8Into(code, out, offset, manifest) {
    return codecCore.decodeE8Into(e8CodecFromManifest(manifest), code, out, offset);
}

function decodeE8BaseInto(code, out, offset, manifest) {
    return codecCore.decodeE8BaseInto(e8BaseCodecFromManifest(manifest), code, out, offset);
}

function decodeInto(code, out, offset, manifest) {
    if (manifest.codec === 'packed-d4') {
        return decodeD4Into(code, out, offset, manifest);
    }
    if (manifest.codec === 'packed-e8') {
        return decodeE8BaseInto(code, out, offset, manifest);
    }
    if (manifest.codec && manifest.codec !== 'packed-residual-e8') {
        throw new Error(`unsupported mycelium codec: ${manifest.codec}`);
    }
    return decodeE8Into(code, out, offset, manifest);
}

class MyceliumSnapshot {
    constructor(buffer, manifest, codes, compressed = false, payloadIndex = null) {
        validateManifest(manifest, codes.length);
        this.manifest = manifest;
        this.compressed = compressed;
        this.payload_index_bytes = payloadIndex;
        this.keys = [...manifest.keys];
        this.payloads = [...(manifest.payloads || [])];
        if (this.payloads.length !== manifest.count) {
            this.payloads = new Array(manifest.count).fill(null);
        }
        this.dim = manifest.dim;
        this.lane_visibility = normalizeLaneVisibility(manifest.lane_visibility);
        manifest.lane_visibility = this.lane_visibility;
        this.codec = manifest.codec || 'packed-residual-e8';
        this.delta_compact_records = 256;
        this.delta_compact_bytes = 1000000;
        this.delta_deletes = 0;
        this.delta_duplicates = 0;
        this.delta_duplicate_records = 0;
        this.delta_version = null;
        this.count = manifest.count;
        this.codeNbytes = manifest.code_nbytes;
        const expected = this.count * this.codeNbytes;
        if (codes.length !== expected) {
            throw new Error(
                `codes length ${codes.length} does not match ${this.count} x ${this.codeNbytes}`
            );
        }
        this.codes = Buffer.from(codes);
        this.manifest.keys = this.keys;
        this.manifest.payloads = this.payloads;
        this._decoderCache = null;
        this._encoderCache = null;
        this._delta_counts = null;
        this._delta_duplicates = 0;
        this._delta_duplicate_records = 0;
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this.matrix = new Float32Array(this.count * this.dim);
        if (this.count > 0) {
            const decoder = this._decoder();
            const stride = this.codeNbytes;
            const dim = this.dim;
            for (let index = 0; index < this.count; index += 1) {
                decoder.decode(
                    decoder.codec,
                    codes.subarray(index * stride, (index + 1) * stride),
                    this.matrix,
                    index * dim
                );
            }
        }
        this.norms = new Float32Array(this.count);
        for (let index = 0; index < this.count; index += 1) {
            let norm = 0;
            const base = index * this.dim;
            for (let coord = 0; coord < this.dim; coord += 1) {
                const value = this.matrix[base + coord];
                norm += value * value;
            }
            this.norms[index] = Math.sqrt(norm);
        }
        this.records = this.keys.map((id, index) => {
            const payload = this.payloads[index] || {};
            return {
                id,
                text: payload.text || '',
                metadata: payload.metadata || {}
            };
        });
        this.load_ms = Number(
            ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - start).toFixed(1)
        );
    }

    _decoder() {
        if (this._decoderCache === null) {
            this._decoderCache = resolveDecoder(this.manifest);
        }
        return this._decoderCache;
    }

    _encoder() {
        if (this._encoderCache === null) {
            this._encoderCache = resolveEncoder(this.manifest);
        }
        return this._encoderCache;
    }

    static create(dim, records = []) {
        if (!Number.isInteger(dim) || dim < 8 || dim % 8 !== 0) {
            throw new Error(`dim must be a positive multiple of 8, got ${dim}`);
        }
        if (!Array.isArray(records)) throw new Error('records must be an array');
        const blocks = dim / 8;
        const baseBits = 6;
        const residualBits = 5;
        const baseNbytes = Math.ceil((dim * baseBits + blocks) / 8);
        const residualNbytes = Math.ceil((dim * residualBits) / 8);
        const codeNbytes = baseNbytes + residualNbytes + 4;
        const center = new Float64Array(dim);
        const scale = new Float64Array(blocks).fill(1);
        if (records.length > 0) {
            for (const record of records) {
                if (!record || !record.vector || record.vector.length !== dim) {
                    throw new Error(`every record needs a ${dim}D vector`);
                }
                if (typeof record.key !== 'string' || record.key.length === 0) {
                    throw new Error('every record needs a non-empty string key');
                }
                validatePayload(
                    record.payload === undefined ? {} : record.payload,
                    `payload for ${record.key}`
                );
                for (let index = 0; index < dim; index += 1) {
                    if (!Number.isFinite(record.vector[index])) {
                        throw new Error(`vector contains a non-finite value at ${index}`);
                    }
                    center[index] += record.vector[index];
                }
            }
            if (new Set(records.map((record) => record.key)).size !== records.length) {
                throw new Error('every record needs a unique key');
            }
            for (let index = 0; index < dim; index += 1) center[index] /= records.length;
            const maxAbs = new Float64Array(blocks);
            for (const record of records) {
                for (let index = 0; index < dim; index += 1) {
                    maxAbs[Math.floor(index / 8)] = Math.max(
                        maxAbs[Math.floor(index / 8)],
                        Math.abs(record.vector[index] - center[index])
                    );
                }
            }
            for (let block = 0; block < blocks; block += 1) {
                scale[block] =
                    maxAbs[block] > 0
                        ? maxAbs[block] / ((1 << (baseBits - 1)) - 1)
                        : 1;
            }
        }
        const manifest = {
            format: 'mycelium-snapshot',
            version: 2,
            created: new Date().toISOString(),
            dim,
            count: records.length,
            metric: 'l2',
            codec: 'packed-residual-e8',
            lane_visibility: 'public',
            keys: records.map((record) => record.key),
            payloads: records.map((record) => record.payload === undefined ? {} : record.payload),
            base_bits: baseBits,
            residual_bits: residualBits,
            base_nbytes: baseNbytes,
            residual_nbytes: residualNbytes,
            code_nbytes: codeNbytes,
            base_offset: 1 << (baseBits - 1),
            residual_offset: 1 << (residualBits - 1),
            base_mask: (1 << baseBits) - 1,
            residual_mask: (1 << residualBits) - 1,
            base_center: Array.from(center),
            base_scale: Array.from(scale)
        };
        const codes = Buffer.allocUnsafe(records.length * codeNbytes);
        if (records.length > 0) {
            const codec = e8CodecFromManifest(manifest);
            for (let index = 0; index < records.length; index += 1) {
                const encoded = codecCore.encodeE8(codec, records[index].vector);
                codes.set(encoded, index * codeNbytes);
            }
        }
        return new MyceliumSnapshot(Buffer.alloc(0), manifest, codes);
    }

    static async load(file) {
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const raw = fs.readFileSync(file);
        return MyceliumSnapshot._fromRaw(raw, file, start);
    }

    static _fromRaw(raw, file, start) {
        if (start === undefined) {
            start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        }
        if (raw.length >= MAGIC4.length && raw.subarray(0, MAGIC4.length).equals(MAGIC4)) {
            const parsed = parseMycs4(raw);
            const snapshot = new MyceliumSnapshot(
                raw,
                parsed.manifest,
                parsed.codes,
                false,
                parsed.payloadIndex
            );
            snapshot.format = 'MYCS4';
            snapshot.checksum = 'crc32+sha256';
            return MyceliumSnapshot._finishLoad(snapshot, file, start);
        }
        let magic;
        let compressed = false;
        let checksum = false;
        if (raw.subarray(0, MAGIC.length).equals(MAGIC)) {
            magic = MAGIC;
            compressed = true;
            checksum = true;
        } else if (raw.subarray(0, MAGIC_V2.length).equals(MAGIC_V2)) {
            magic = MAGIC_V2;
            compressed = true;
        } else if (raw.subarray(0, MAGIC_V1.length).equals(MAGIC_V1)) {
            magic = MAGIC_V1;
        } else {
            throw new Error('not a mycelium portable snapshot');
        }
        let offset = magic.length;
        const manifestLength = readUInt32(raw, offset);
        offset += 4;
        if (offset + manifestLength > raw.length) {
            throw new Error('truncated mycelium portable snapshot');
        }
        const manifestBytes = raw.subarray(offset, offset + manifestLength);
        offset += manifestLength;
        let manifestText;
        if (compressed) {
            let inflated;
            try {
                inflated = zlib.inflateSync(manifestBytes, {
                    maxOutputLength: MAX_MANIFEST_BYTES
                });
            } catch (error) {
                throw new Error('mycelium portable manifest is not valid zlib or too large');
            }
            manifestText = decodeUtf8(inflated, 'mycelium portable manifest');
        } else {
            manifestText = decodeUtf8(manifestBytes, 'mycelium portable manifest');
        }
        const manifest = JSON.parse(manifestText);
        const codesLength = readUInt32(raw, offset);
        offset += 4;
        const codesEnd = offset + codesLength;
        if (codesEnd > raw.length) {
            throw new Error('truncated mycelium portable snapshot');
        }
        if (checksum) {
            if (codesEnd + 32 > raw.length) {
                throw new Error('truncated mycelium portable snapshot');
            }
            if (raw.length !== codesEnd + 32) {
                throw new Error('trailing bytes in mycelium portable snapshot');
            }
            const actual = raw.subarray(codesEnd, codesEnd + 32);
            const expected = crypto
                .createHash('sha256')
                .update(raw.subarray(magic.length, codesEnd))
                .digest();
            if (!crypto.timingSafeEqual(actual, expected)) {
                throw new Error('mycelium portable snapshot checksum mismatch');
            }
        } else if (raw.length !== codesEnd) {
            throw new Error('trailing bytes in mycelium portable snapshot');
        }
        const codes = raw.subarray(offset, codesEnd);
        const snapshot = new MyceliumSnapshot(raw, manifest, codes, compressed);
        snapshot.format = 'MYCS3';
        snapshot.checksum = checksum ? 'sha256' : null;
        return MyceliumSnapshot._finishLoad(snapshot, file, start);
    }

    static _finishLoad(snapshot, file, start) {
        snapshot.delta_path = `${file}.delta`;
        snapshot.delta_records = 0;
        snapshot.delta_deletes = 0;
        snapshot.delta_duplicates = 0;
        snapshot.delta_duplicate_records = 0;
        snapshot.delta_version = null;
        snapshot._delta_counts = null;
        snapshot._delta_duplicates = 0;
        snapshot._delta_duplicate_records = 0;
        // [vant-vendor] patch 2 (mycelium#50): a zero-byte sidecar is a
        // placeholder a git checkout or `touch` can leave behind. It holds no
        // records, so it must read as "no delta", not as a damaged journal.
        if (fs.existsSync(snapshot.delta_path) && fs.statSync(snapshot.delta_path).size > 0) {
            snapshot._captureBase();
            const records = readDelta(snapshot.delta_path);
            const counts = new Map();
            for (const record of records) {
                counts.set(record.id, (counts.get(record.id) || 0) + 1);
            }
            snapshot._delta_counts = counts;
            snapshot._delta_duplicates = records.duplicates;
            snapshot._delta_duplicate_records = records.duplicate_records;
            snapshot._applyDelta(records);
            snapshot.delta_records = records.length;
            snapshot.delta_deletes = records.deletes;
            snapshot.delta_duplicates = records.duplicates;
            snapshot.delta_duplicate_records = records.duplicate_records;
            snapshot.delta_version = records.version;
            snapshot.payload_index_bytes = null;
        }
        snapshot.load_ms = Number(
            ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - start).toFixed(1)
        );
        return snapshot;
    }

    _captureBase() {
        this._baseKeys = this.keys.slice();
        this._baseCodes = Buffer.from(this.codes);
        this._baseMatrix = new Float32Array(this.matrix);
        this._baseNorms = new Float32Array(this.norms);
        this._basePayloads = this.payloads.slice();
    }

    _installState(state, order) {
        this.payload_index_bytes = null;
        const nextCount = order.length;
        const nextCodes = Buffer.allocUnsafe(nextCount * this.codeNbytes);
        const nextMatrix = new Float32Array(nextCount * this.dim);
        const nextNorms = new Float32Array(nextCount);
        const nextPayloads = [];
        for (let index = 0; index < nextCount; index += 1) {
            const entry = state.get(order[index]);
            entry.code.copy(nextCodes, index * this.codeNbytes);
            nextMatrix.set(entry.vector, index * this.dim);
            nextNorms[index] = entry.norm;
            nextPayloads.push(entry.payload);
        }

        this.codes = nextCodes;
        this.matrix = nextMatrix;
        this.norms = nextNorms;
        this.keys = order;
        this.payloads = nextPayloads;
        this.count = nextCount;
        this.manifest.count = nextCount;
        this.manifest.keys = order;
        this.manifest.payloads = nextPayloads;
        this.records = order.map((id, index) => {
            const payload = nextPayloads[index] || {};
            return {
                id,
                text: payload.text || '',
                metadata: payload.metadata || {}
            };
        });
    }

    _replay(state, order, records) {
        for (const record of records) {
            if (record.op === 2) {
                if (state.has(record.id)) {
                    state.delete(record.id);
                    const at = order.indexOf(record.id);
                    if (at >= 0) order.splice(at, 1);
                }
                continue;
            }
            const code = encodeForManifest(record.vector, this.manifest);
            const vector = new Float32Array(this.dim);
            decodeInto(code, vector, 0, this.manifest);
            let norm = 0;
            for (let coord = 0; coord < this.dim; coord += 1) {
                norm += vector[coord] * vector[coord];
            }
            if (!state.has(record.id)) order.push(record.id);
            state.set(record.id, {
                code,
                vector,
                norm: Math.sqrt(norm),
                payload: record.payload || {}
            });
        }
    }

    _applyDelta(records) {
        requireWritableCodec(this.codec);
        const baseKeys = this._baseKeys || this.keys;
        const baseCodes = this._baseCodes || this.codes;
        const baseMatrix = this._baseMatrix || this.matrix;
        const baseNorms = this._baseNorms || this.norms;
        const basePayloads = this._basePayloads || this.payloads;
        const state = new Map();
        const order = [];
        for (let index = 0; index < baseKeys.length; index += 1) {
            const codeStart = index * this.codeNbytes;
            const vectorStart = index * this.dim;
            state.set(baseKeys[index], {
                code: baseCodes.subarray(codeStart, codeStart + this.codeNbytes),
                vector: baseMatrix.subarray(vectorStart, vectorStart + this.dim),
                norm: baseNorms[index],
                payload: basePayloads[index] || {}
            });
            order.push(baseKeys[index]);
        }
        this._replay(state, order, records);
        this._installState(state, order);
        this.dirty = false;
    }

    _applyPuts(records) {
        requireWritableCodec(this.codec);
        const encoder = this._encoder();
        const decoder = this._decoder();
        const dim = this.dim;
        const codeNbytes = this.codeNbytes;
        const existing = new Map();
        for (let index = 0; index < this.count; index += 1) {
            existing.set(this.keys[index], index);
        }
        let extra = 0;
        const targets = new Array(records.length);
        for (let index = 0; index < records.length; index += 1) {
            const id = records[index].id;
            let target = existing.get(id);
            if (target === undefined) {
                target = this.count + extra;
                existing.set(id, target);
                extra += 1;
            }
            targets[index] = target;
        }
        const nextCount = this.count + extra;
        let nextCodes = this.codes;
        let nextMatrix = this.matrix;
        let nextNorms = this.norms;
        if (extra > 0) {
            nextCodes = Buffer.allocUnsafe(nextCount * codeNbytes);
            this.codes.copy(nextCodes);
            nextMatrix = new Float32Array(nextCount * dim);
            nextMatrix.set(this.matrix);
            nextNorms = new Float32Array(nextCount);
            nextNorms.set(this.norms);
        }
        for (let index = 0; index < records.length; index += 1) {
            const record = records[index];
            const target = targets[index];
            const code = encoder.encode(encoder.codec, record.vector);
            nextCodes.set(code, target * codeNbytes);
            decoder.decode(decoder.codec, code, nextMatrix, target * dim);
            let norm = 0;
            const base = target * dim;
            for (let coord = 0; coord < dim; coord += 1) {
                const value = nextMatrix[base + coord];
                norm += value * value;
            }
            nextNorms[target] = Math.sqrt(norm);
            const payload = record.payload;
            if (target >= this.keys.length) {
                this.keys.push(record.id);
                this.payloads.push(payload);
                this.records.push({
                    id: record.id,
                    text: payload.text || '',
                    metadata: payload.metadata || {}
                });
            } else {
                this.payloads[target] = payload;
                this.records[target] = {
                    id: record.id,
                    text: payload.text || '',
                    metadata: payload.metadata || {}
                };
            }
        }
        this.codes = nextCodes;
        this.matrix = nextMatrix;
        this.norms = nextNorms;
        this.count = nextCount;
        this.manifest.count = nextCount;
        this.manifest.keys = this.keys;
        this.manifest.payloads = this.payloads;
        this.dirty = true;
    }

    _applyDeletes(ids) {
        const wanted = new Set(ids);
        const keep = [];
        const removed = [];
        for (let index = 0; index < this.count; index += 1) {
            if (wanted.has(this.keys[index])) {
                removed.push({ id: this.keys[index], index });
            } else {
                keep.push(index);
            }
        }
        if (removed.length === 0) return removed;
        const nextCount = keep.length;
        const nextCodes = Buffer.allocUnsafe(nextCount * this.codeNbytes);
        const nextMatrix = new Float32Array(nextCount * this.dim);
        const nextNorms = new Float32Array(nextCount);
        const nextKeys = [];
        const nextPayloads = [];
        const nextRecords = [];
        for (let nextIndex = 0; nextIndex < nextCount; nextIndex += 1) {
            const oldIndex = keep[nextIndex];
            const codeStart = oldIndex * this.codeNbytes;
            this.codes.copy(
                nextCodes,
                nextIndex * this.codeNbytes,
                codeStart,
                codeStart + this.codeNbytes
            );
            nextMatrix.set(
                this.matrix.subarray(oldIndex * this.dim, (oldIndex + 1) * this.dim),
                nextIndex * this.dim
            );
            nextNorms[nextIndex] = this.norms[oldIndex];
            nextKeys.push(this.keys[oldIndex]);
            nextPayloads.push(this.payloads[oldIndex]);
            nextRecords.push(this.records[oldIndex]);
        }
        this.codes = nextCodes;
        this.matrix = nextMatrix;
        this.norms = nextNorms;
        this.keys = nextKeys;
        this.payloads = nextPayloads;
        this.records = nextRecords;
        this.count = nextCount;
        this.manifest.count = nextCount;
        this.manifest.keys = this.keys;
        this.manifest.payloads = this.payloads;
        this.dirty = true;
        return removed;
    }

    _recordDelta(records, deletes) {
        let counts = this._delta_counts;
        if (counts === null) counts = this._delta_counts = new Map();
        let duplicates = this._delta_duplicates || 0;
        let duplicateRecords = this._delta_duplicate_records || 0;
        for (const record of records) {
            const previous = counts.get(record.id) || 0;
            if (previous === 1) duplicates += 1;
            if (previous >= 1) duplicateRecords += 1;
            counts.set(record.id, previous + 1);
        }
        this._delta_duplicates = duplicates;
        this._delta_duplicate_records = duplicateRecords;
        this.delta_records = (this.delta_records || 0) + records.length;
        this.delta_deletes = (this.delta_deletes || 0) + deletes;
        this.delta_duplicates = duplicates;
        this.delta_duplicate_records = duplicateRecords;
    }

    payloadAt(index) {
        const payload = this.payloads[index];
        if (payload) return payload;
        const record = this.records[index] || {};
        return { text: record.text || '', metadata: record.metadata || {} };
    }

    record(index) {
        return this.records[index] || null;
    }

    add(vector, record = {}) {
        return this.addMany([{ ...record, vector }])[0];
    }

    addMany(items) {
        if (!Array.isArray(items)) {
            throw new Error('snapshot.addMany needs an array');
        }
        requireWritableCodec(this.codec);
        if (items.length === 0) return [];
        const encoder = this._encoder();
        const decoder = this._decoder();
        const dim = this.dim;
        const codeNbytes = this.codeNbytes;
        const prepared = items.map((item) => {
            const id = item.id;
            if (typeof id !== 'string' || !id) {
                throw new Error('snapshot.addMany needs a string id for every item');
            }
            const values = item.vector instanceof Float32Array
                ? item.vector
                : Float32Array.from(item.vector);
            validateVector(values, dim);
            const payload = item.payload || {
                text: item.text || '',
                metadata: item.metadata || {}
            };
            validatePayload(payload, `payload for ${id}`);
            return {
                id,
                code: encoder.encode(encoder.codec, values),
                payload
            };
        });

        const startIndex = this.count;
        const count = prepared.length;
        const nextCodes = Buffer.allocUnsafe(this.codes.length + count * codeNbytes);
        this.codes.copy(nextCodes);
        const nextMatrix = new Float32Array((this.count + count) * dim);
        nextMatrix.set(this.matrix);
        const nextNorms = new Float32Array(this.count + count);
        nextNorms.set(this.norms);

        for (let offset = 0; offset < count; offset += 1) {
            const index = startIndex + offset;
            const { id, code, payload } = prepared[offset];
            nextCodes.set(code, this.codes.length + offset * codeNbytes);
            decoder.decode(decoder.codec, code, nextMatrix, index * dim);
            let norm = 0;
            const base = index * dim;
            for (let coord = 0; coord < dim; coord += 1) {
                const value = nextMatrix[base + coord];
                norm += value * value;
            }
            nextNorms[index] = Math.sqrt(norm);
            this.keys.push(id);
            this.payloads.push(payload);
            this.records.push({
                id,
                text: payload.text || '',
                metadata: payload.metadata || {}
            });
        }

        this.codes = nextCodes;
        this.matrix = nextMatrix;
        this.norms = nextNorms;
        this.count += count;
        this.manifest.count = this.count;
        this.manifest.keys = this.keys;
        this.manifest.payloads = this.payloads;
        this.dirty = true;
        return prepared.map((item, offset) => ({
            id: item.id,
            index: startIndex + offset,
            code_nbytes: codeNbytes
        }));
    }

    setPayloadAt(index, payload) {
        if (!Number.isInteger(index) || index < 0 || index >= this.count) {
            throw new Error(`payload index out of range: ${index}`);
        }
        validatePayload(payload, `payload for ${this.keys[index]}`);
        this.payloads[index] = payload;
        const value = payload || {};
        this.records[index] = {
            id: this.keys[index],
            text: value.text || '',
            metadata: value.metadata || {}
        };
        this.manifest.payloads = this.payloads;
        this.dirty = true;
    }

    delete(id) {
        return this.deleteMany([id])[0] || null;
    }

    deleteMany(ids) {
        if (!Array.isArray(ids)) {
            throw new Error('snapshot.deleteMany needs an array');
        }
        const wanted = new Set(ids);
        const keep = [];
        const removed = [];
        for (let index = 0; index < this.count; index += 1) {
            if (wanted.has(this.keys[index])) {
                removed.push({ id: this.keys[index], index });
            } else {
                keep.push(index);
            }
        }
        if (removed.length === 0) return [];

        const nextCount = keep.length;
        const nextCodes = Buffer.allocUnsafe(nextCount * this.codeNbytes);
        const nextMatrix = new Float32Array(nextCount * this.dim);
        const nextNorms = new Float32Array(nextCount);
        const nextKeys = [];
        const nextPayloads = [];
        const nextRecords = [];
        for (let nextIndex = 0; nextIndex < nextCount; nextIndex += 1) {
            const oldIndex = keep[nextIndex];
            const codeStart = oldIndex * this.codeNbytes;
            this.codes.copy(
                nextCodes,
                nextIndex * this.codeNbytes,
                codeStart,
                codeStart + this.codeNbytes
            );
            nextMatrix.set(
                this.matrix.subarray(oldIndex * this.dim, (oldIndex + 1) * this.dim),
                nextIndex * this.dim
            );
            nextNorms[nextIndex] = this.norms[oldIndex];
            nextKeys.push(this.keys[oldIndex]);
            nextPayloads.push(this.payloads[oldIndex]);
            nextRecords.push(this.records[oldIndex]);
        }

        this.codes = nextCodes;
        this.matrix = nextMatrix;
        this.norms = nextNorms;
        this.keys = nextKeys;
        this.payloads = nextPayloads;
        this.records = nextRecords;
        this.count = nextCount;
        this.manifest.count = this.count;
        this.manifest.keys = this.keys;
        this.manifest.payloads = this.payloads;
        this.dirty = true;
        return removed;
    }

    append(file, items, options = {}) {
        if (!Array.isArray(items)) {
            throw new Error('snapshot.append needs an array');
        }
        if (items.length === 0) return { count: this.count, appended: 0 };
        if (!fs.existsSync(file)) {
            throw new Error('snapshot.append needs an existing base snapshot');
        }
        requireWritableCodec(this.codec);
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const normalized = items.map((item) => {
            if (typeof item.id !== 'string' || !item.id) {
                throw new Error('snapshot.append needs a string id for every item');
            }
            const vector = item.vector instanceof Float32Array
                ? item.vector
                : Float32Array.from(item.vector || []);
            if (vector.length !== this.dim) {
                throw new Error(
                    `snapshot.append needs a ${this.dim}D vector, got ${vector.length}D`
                );
            }
            for (let index = 0; index < vector.length; index += 1) {
                if (!Number.isFinite(vector[index])) {
                    throw new Error(
                        `snapshot.append vector contains a non-finite value at ${index}`
                    );
                }
            }
            const payload = item.payload || {
                text: item.text || '',
                metadata: item.metadata || {}
            };
            validatePayload(payload, `payload for ${item.id}`);
            validateDeltaKey(item.id, 'snapshot.append id');
            return {
                op: 1,
                id: item.id,
                vector,
                payload
            };
        });
        const deltaPath = `${file}.delta`;
        appendDelta(deltaPath, normalized, options.fsync !== false);
        this._applyPuts(normalized);
        const deltaBytes = fs.statSync(deltaPath).size;
        this.delta_path = deltaPath;
        this._recordDelta(normalized, 0);
        this.delta_version = 3;
        const result = {
            path: file,
            delta_path: deltaPath,
            mode: 'delta',
            appended: normalized.length,
            delta_records: this.delta_records,
            delta_deletes: this.delta_deletes,
            delta_duplicates: this.delta_duplicates,
            delta_duplicate_records: this.delta_duplicate_records,
            delta_version: this.delta_version,
            delta_mb: Number((deltaBytes / 1e6).toFixed(3)),
            count: this.count,
            append_ms: Number(
                ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - start).toFixed(1)
            )
        };
        return this._compactIfNeeded(file, options, result, deltaBytes);
    }

    deleteBulk(file, ids, options = {}) {
        if (!Array.isArray(ids)) {
            throw new Error('snapshot.deleteBulk needs an array of ids');
        }
        if (ids.length === 0) return { count: this.count, tombstoned: 0 };
        if (!fs.existsSync(file)) {
            throw new Error('snapshot.deleteBulk needs an existing base snapshot');
        }
        requireWritableCodec(this.codec);
        const normalized = ids.map((id) => {
            if (typeof id !== 'string' || !id) {
                throw new Error('snapshot.deleteBulk needs a string id for every item');
            }
            validateDeltaKey(id, 'snapshot.deleteBulk id');
            return { op: 2, id };
        });
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const beforeCount = this.count;
        const deltaPath = `${file}.delta`;
        appendDelta(deltaPath, normalized, options.fsync !== false);
        this._applyDeletes(ids);
        const deltaBytes = fs.statSync(deltaPath).size;
        this.delta_path = deltaPath;
        this._recordDelta(normalized, normalized.length);
        this.delta_version = 3;
        const result = {
            path: file,
            delta_path: deltaPath,
            mode: 'delta',
            tombstoned: normalized.length,
            removed: beforeCount - this.count,
            delta_records: this.delta_records,
            delta_deletes: this.delta_deletes,
            delta_duplicates: this.delta_duplicates,
            delta_duplicate_records: this.delta_duplicate_records,
            delta_version: this.delta_version,
            delta_mb: Number((deltaBytes / 1e6).toFixed(3)),
            count: this.count,
            delete_ms: Number(
                ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - start).toFixed(1)
            )
        };
        return this._compactIfNeeded(file, options, result, deltaBytes);
    }

    _compactIfNeeded(file, options, result, deltaBytes) {
        const compactRecords = options.compact_records ?? this.delta_compact_records;
        const compactBytes = options.compact_bytes ?? this.delta_compact_bytes;
        if (
            options.auto_compact !== false &&
            ((compactRecords > 0 && this.delta_records >= compactRecords) ||
                (compactBytes > 0 && deltaBytes >= compactBytes))
        ) {
            const recordsBefore = this.delta_records;
            const full = this.save(file);
            return {
                ...result,
                mode: 'compacted',
                compacted: true,
                delta_records_before: recordsBefore,
                delta_removed: full.delta_removed,
                save_ms: full.save_ms,
                file_mb: full.file_mb
            };
        }
        return result;
    }

    save(file, options = {}) {
        if (!file) throw new Error('snapshot.save needs a file path');
        requireWritableCodec(this.codec);
        if (this.keys.some((key) => typeof key !== 'string')) {
            throw new Error('snapshot.save needs string keys');
        }
        if (new Set(this.keys).size !== this.keys.length) {
            throw new Error('snapshot.save needs unique keys');
        }
        if (this.payloads.length !== this.count) {
            throw new Error('snapshot.save payloads do not match count');
        }
        this.payloads.forEach((payload, index) =>
            validatePayload(payload, `payload for ${this.keys[index]}`)
        );
        const durable = options.fsync !== false;
        const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const manifest = {
            ...this.manifest,
            count: this.count,
            keys: this.keys,
            payloads: this.payloads,
            updated: new Date().toISOString()
        };
        const raw = Buffer.from(JSON.stringify(manifest), 'utf8');
        const compressed = zlib.deflateSync(raw, { level: 9 });
        const header = Buffer.alloc(MAGIC.length + 4);
        MAGIC.copy(header);
        header.writeUInt32LE(compressed.length, MAGIC.length);
        const length = Buffer.alloc(4);
        length.writeUInt32LE(this.codes.length, 0);
        const digest = crypto
            .createHash('sha256')
            .update(header.subarray(MAGIC.length))
            .update(compressed)
            .update(length)
            .update(this.codes)
            .digest();
        const contents = Buffer.concat([header, compressed, length, this.codes, digest]);
        writeDurable(file, contents, durable);
        const deltaPath = `${file}.delta`;
        let deltaRemoved = false;
        if (fs.existsSync(deltaPath)) {
            fs.unlinkSync(deltaPath);
            deltaRemoved = true;
            if (durable) fsyncDirectory(file);
        }
        this.delta_path = deltaPath;
        this.delta_records = 0;
        this.delta_deletes = 0;
        this.delta_duplicates = 0;
        this.delta_duplicate_records = 0;
        this.delta_version = null;
        this._delta_counts = new Map();
        this._delta_duplicates = 0;
        this._delta_duplicate_records = 0;
        this.manifest = manifest;
        this._decoderCache = null;
        this._encoderCache = null;
        this.compressed = true;
        this.dirty = false;
        this._captureBase();
        return {
            path: file,
            format: 'MYCS3',
            checksum: 'sha256',
            durable,
            mode: 'full',
            delta_removed: deltaRemoved,
            count: this.count,
            dim: this.dim,
            file_mb: Number((contents.length / 1e6).toFixed(3)),
            manifest_mb: Number((compressed.length / 1e6).toFixed(3)),
            codes_mb: Number((this.codes.length / 1e6).toFixed(3)),
            save_ms: Number(
                ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - start).toFixed(1)
            )
        };
    }

    search(vector, topK = 5, indices = null) {
        const requested = topK === undefined || topK === null ? 5 : Number(topK);
        const fallback = Number.isFinite(requested) ? requested : 5;
        const limit = Math.max(0, Math.min(Math.floor(fallback), this.count));
        if (limit === 0) return [];
        const rows = indices === null ? null : Array.from(indices);
        if (rows !== null && rows.length === 0) return [];
        if (!vector || vector.length !== this.dim) {
            throw new Error(
                `query must be ${this.dim}D, got ${vector ? vector.length : 0}D`
            );
        }
        const query = vector instanceof Float32Array ? vector : Float32Array.from(vector);
        for (let coord = 0; coord < this.dim; coord += 1) {
            if (!Number.isFinite(query[coord])) {
                throw new Error('query components must be finite numbers');
            }
        }
        let queryNorm = 0;
        for (let coord = 0; coord < this.dim; coord += 1) {
            queryNorm += query[coord] * query[coord];
        }
        queryNorm = Math.sqrt(queryNorm);

        const best = [];
        const dim = this.dim;
        const matrix = this.matrix;
        const records = this.records;
        const norms = this.norms;
        const total = this.count;
        const rowCount = rows === null ? total : rows.length;
        for (let position = 0; position < rowCount; position += 1) {
            const index = rows === null ? position : rows[position];
            if (!Number.isInteger(index) || index < 0 || index >= total) {
                throw new Error(`search row is out of range: ${index}`);
            }
            const base = index * dim;
            let distance = 0;
            for (let coord = 0; coord < dim; coord += 1) {
                const diff = query[coord] - matrix[base + coord];
                distance += diff * diff;
            }
            if (best.length < limit || distance < best[best.length - 1].distance) {
                let at = best.length;
                while (at > 0 && best[at - 1].distance > distance) {
                    at -= 1;
                }
                best.splice(at, 0, { index, distance });
                if (best.length > limit) best.pop();
            }
        }

        return best.map(({ index, distance }) => {
            const base = index * dim;
            let dot = 0;
            for (let coord = 0; coord < dim; coord += 1) {
                dot += query[coord] * matrix[base + coord];
            }
            const denominator = queryNorm * norms[index];
            const record = records[index];
            return {
                id: record.id,
                text: record.text,
                metadata: record.metadata,
                score: denominator ? Number((dot / denominator).toFixed(6)) : 0,
                distance: Number(distance.toFixed(6)),
                index
            };
        });
    }
}

module.exports = {
    MAGIC,
    MAGIC_V2,
    MAGIC_V1,
    MAGIC4,
    canonicalJson,
    canonicalNumber,
    mycs4ContentHash,
    normalizeCodecId,
    validateCodecDescriptor,
    parseMycs4,
    readMycs4Record,
    MyceliumSnapshot,
    CRC_TABLE,
    DELTA_MAGIC,
    DELTA_MAGIC_V1,
    DELTA_MAGIC_V2,
    appendDelta,
    crc32,
    decodeD4Into,
    decodeE8BaseInto,
    decodeE8Into,
    decodeInto,
    encodeVector,
    encodeE8BaseVector,
    LANE_VISIBILITIES,
    normalizeLaneVisibility,
    readDelta,
    decodeUtf8,
    validatePayload,
    validateManifest,
    compareKeys,
    resolveDecoder,
    nearestE8,
    roundEven,
    readBits,
    writeBits,
    writableCodec
};
