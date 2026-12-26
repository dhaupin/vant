'use strict';

/**
 * A minimal store-only ZIP (method 0) writer and reader.
 *
 * Why hand-rolled: the pod has no zip dependency, and an evidence bundle must
 * be openable by a standard tool (an auditor unzips it). Storing without
 * compression keeps the codec small and the format fully specified by
 * PKWARE's APPNOTE; compression would buy nothing on a few KiB of JSON.
 *
 * What it guarantees:
 *   - every entry's CRC-32 and byte length are checked on read, so a flipped
 *     byte refuses (`E_ZIP_CRC`) instead of handing back different bytes;
 *   - a name may not be absolute, may not contain `..`, and may not repeat;
 *   - the central directory is the index: a stray local header nobody listed
 *     is never read as a file.
 *
 * What it does not do: compression, encryption, ZIP64, directories, or
 * timestamps finer than two seconds (DOS time). A bundle is data, not a tarball.
 */

const errors = require('./error');

const MAX_ENTRIES = 4096;
const MAX_BYTES = 64 * 1024 * 1024;

const CODES = {
    SHAPE: 'E_ZIP_SHAPE',
    NAME: 'E_ZIP_NAME',
    DUPLICATE: 'E_ZIP_DUPLICATE',
    FORMAT: 'E_ZIP_FORMAT',
    CRC: 'E_ZIP_CRC',
    ENTRY: 'E_ZIP_ENTRY'
};

function coded(code, message) {
    return new errors.VantError(message, { code, retryable: false });
}

// Standard reflected CRC-32 (polynomial 0xEDB88320), the value ZIP stores.
const TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function _dosStamp(when) {
    const d = when instanceof Date ? when : new Date(when === undefined ? Date.now() : when);
    if (Number.isNaN(d.getTime())) throw coded(CODES.SHAPE, 'zip: the timestamp is not a date');
    const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | (Math.floor(d.getSeconds() / 2) & 0x1f);
    const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
    return { time, date };
}

function _name(name) {
    if (typeof name !== 'string' || !name || name.length > 512) {
        throw coded(CODES.NAME, 'zip: an entry name must be a non-empty string');
    }
    if (name.startsWith('/') || name.includes('\\') || name.includes('\u0000')) {
        throw coded(CODES.NAME, 'zip: refusing entry name ' + JSON.stringify(name));
    }
    if (name.split('/').some((part) => part === '..' || part === '.' || part === '')) {
        throw coded(CODES.NAME, 'zip: refusing entry name ' + JSON.stringify(name));
    }
    return name;
}

/**
 * Write a store-only ZIP.
 * @param {Array<{name: string, data: Buffer|string}>} files
 * @param {{when?: Date|number}} [options] fixed timestamp for a reproducible archive
 * @returns {Buffer}
 */
function write(files, options = {}) {
    if (!Array.isArray(files) || !files.length) throw coded(CODES.SHAPE, 'zip: at least one file is required');
    if (files.length > MAX_ENTRIES) throw coded(CODES.SHAPE, 'zip: too many entries (' + files.length + ')');
    const { time, date } = _dosStamp(options.when);
    const seen = new Set();
    const locals = [];
    const central = [];
    let offset = 0;
    let total = 0;

    for (const file of files) {
        const name = _name(file && file.name);
        if (seen.has(name)) throw coded(CODES.DUPLICATE, 'zip: duplicate entry ' + JSON.stringify(name));
        seen.add(name);
        const data = Buffer.isBuffer(file.data)
            ? file.data
            : Buffer.from(String(file.data === undefined ? '' : file.data), 'utf8');
        total += data.length;
        if (total > MAX_BYTES) throw coded(CODES.SHAPE, 'zip: more than ' + MAX_BYTES + ' bytes');
        const nameBuf = Buffer.from(name, 'utf8');
        const crc = crc32(data);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);          // version needed
        local.writeUInt16LE(0x0800, 6);      // UTF-8 names
        local.writeUInt16LE(0, 8);           // method: store
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(date, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);

        const header = Buffer.alloc(46);
        header.writeUInt32LE(0x02014b50, 0);
        header.writeUInt16LE(20, 4);         // version made by
        header.writeUInt16LE(20, 6);         // version needed
        header.writeUInt16LE(0x0800, 8);
        header.writeUInt16LE(0, 10);
        header.writeUInt16LE(time, 12);
        header.writeUInt16LE(date, 14);
        header.writeUInt32LE(crc, 16);
        header.writeUInt32LE(data.length, 20);
        header.writeUInt32LE(data.length, 24);
        header.writeUInt16LE(nameBuf.length, 28);
        header.writeUInt16LE(0, 30);         // extra
        header.writeUInt16LE(0, 32);         // comment
        header.writeUInt16LE(0, 34);         // disk
        header.writeUInt16LE(0, 36);         // internal attrs
        header.writeUInt32LE(0, 38);         // external attrs
        header.writeUInt32LE(offset, 42);

        locals.push(local, nameBuf, data);
        central.push(header, nameBuf);
        offset += local.length + nameBuf.length + data.length;
    }

    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);

    return Buffer.concat(locals.concat([directory, end]));
}

function _findEnd(buf) {
    const floor = Math.max(0, buf.length - 22 - 0xffff);
    for (let i = buf.length - 22; i >= floor; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) return i;
    }
    return -1;
}

/**
 * Read a store-only ZIP written by `write` (or any tool using method 0).
 * @param {Buffer} buf
 * @returns {Array<{name: string, data: Buffer}>}
 */
function read(buf) {
    if (!Buffer.isBuffer(buf)) throw coded(CODES.SHAPE, 'zip: read needs a Buffer');
    if (buf.length < 22) throw coded(CODES.FORMAT, 'zip: too short to be an archive');
    const end = _findEnd(buf);
    if (end < 0) throw coded(CODES.FORMAT, 'zip: no end-of-central-directory record');
    const count = buf.readUInt16LE(end + 10);
    const dirSize = buf.readUInt32LE(end + 12);
    const dirOffset = buf.readUInt32LE(end + 16);
    if (count > MAX_ENTRIES) throw coded(CODES.FORMAT, 'zip: too many entries (' + count + ')');
    if (dirOffset + dirSize > end) throw coded(CODES.FORMAT, 'zip: the central directory runs past the archive end');

    const out = [];
    const seen = new Set();
    let at = dirOffset;
    for (let i = 0; i < count; i++) {
        if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) {
            throw coded(CODES.FORMAT, 'zip: bad central directory entry ' + i);
        }
        const method = buf.readUInt16LE(at + 10);
        const crc = buf.readUInt32LE(at + 16);
        const size = buf.readUInt32LE(at + 24);
        const nameLen = buf.readUInt16LE(at + 28);
        const extraLen = buf.readUInt16LE(at + 30);
        const commentLen = buf.readUInt16LE(at + 32);
        const localAt = buf.readUInt32LE(at + 42);
        if (at + 46 + nameLen + extraLen + commentLen > end) {
            throw coded(CODES.FORMAT, 'zip: central directory entry ' + i + ' runs past the directory end');
        }
        const name = buf.slice(at + 46, at + 46 + nameLen).toString('utf8');
        // Read enforces the same name law as write: absolute, traversal,
        // backslash, NUL, empty-segment and over-long names refuse here too.
        _name(name);
        if (method !== 0) throw coded(CODES.FORMAT, 'zip: entry ' + name + ' uses method ' + method + ' (only store is read)');
        if (seen.has(name)) throw coded(CODES.DUPLICATE, 'zip: duplicate entry ' + name);
        seen.add(name);
        if (localAt + 30 > buf.length || buf.readUInt32LE(localAt) !== 0x04034b50) {
            throw coded(CODES.FORMAT, 'zip: entry ' + name + ' has no local header');
        }
        const localNameLen = buf.readUInt16LE(localAt + 26);
        const localExtraLen = buf.readUInt16LE(localAt + 28);
        if (localAt + 30 + localNameLen + localExtraLen > buf.length) {
            throw coded(CODES.FORMAT, 'zip: entry ' + name + ' has a truncated local header');
        }
        const localName = buf.slice(localAt + 30, localAt + 30 + localNameLen).toString('utf8');
        if (localName !== name) throw coded(CODES.FORMAT, 'zip: entry ' + name + ' has a different local name ' + localName);
        const start = localAt + 30 + localNameLen + localExtraLen;
        if (start + size > buf.length) throw coded(CODES.ENTRY, 'zip: entry ' + name + ' runs past the archive end');
        const data = buf.slice(start, start + size);
        if (crc32(data) !== crc) throw coded(CODES.CRC, 'zip: entry ' + name + ' fails its CRC-32 (the bytes changed)');
        out.push({ name, data });
        at += 46 + nameLen + extraLen + commentLen;
    }
    return out;
}

/** @returns {Map<string, Buffer>} entries by name */
function readMap(buf) {
    const map = new Map();
    for (const entry of read(buf)) map.set(entry.name, entry.data);
    return map;
}

module.exports = { write, read, readMap, crc32, CODES, MAX_ENTRIES };
