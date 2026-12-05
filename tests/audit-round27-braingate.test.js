'use strict';

/**
 * Round 27 — brain.js asks ONE policy owner for every capability verdict.
 *
 * Before this round brain.js read `sandbox.can(cap)` itself for the read path,
 * and the three write doors that never enter pipeline.runChain — write() with
 * options.brain, writeTo(), append() — were not judged at all. So an explicit
 * `canWrite:false` refused brain.write(c,k,v) while the same content went in
 * through any of the other three, with no advisory and no receipt.
 *
 * Pins:
 *   R27-1  a STOCK install performs every door, with at most one advisory
 *   R27-2  an EXPLICIT deny refuses every write door, typed, with no file
 *   R27-3  a DENIED read refuses typed (gate, not the old static read)
 *   R27-4  CONTROL: permitted capabilities still round-trip
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { scratchBrain, reapScratchBrain } = require('./scratch-brain');

const STAMP = Date.now().toString(36);
const _NAME = scratchBrain('r27gate-' + STAMP);
const OTHER = 'r27other-' + STAMP;

function _mint(name) {
    const dir = path.join(ROOT, 'models', 'private', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.vant-scratch'), 'round-27 pin\n');
    process.once('exit', () => { reapScratchBrain(name); });
}
_mint(OTHER);

// Count the gate's advisories from the moment we load anything.
let advisories = 0;
const realWarn = console.warn;
console.warn = (...args) => {
    if (String(args[0] || '').includes('allowing by default')) advisories++;
    return realWarn.apply(console, args);
};

const brain = require('../lib/brain');
const sandbox = require('../lib/sandbox');

const sb = sandbox.defaultSandbox;
const USER = { userId: 'r27-pin' };
const MARKS = {
    normal: 'r27-marker-normal',
    other: 'r27-marker-other',
    writeto: 'r27-marker-writeto',
    append: 'r27-marker-append'
};

function _allFiles(dir, out = []) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
    for (const ent of entries) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) _allFiles(p, out);
        else out.push(p);
    }
    return out;
}

function _markerOnDisk(marker) {
    for (const side of ['private', 'public']) {
        for (const file of _allFiles(path.join(ROOT, 'models', side))) {
            let body = '';
            try { body = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
            if (body.includes(marker)) return file;
        }
    }
    return null;
}

function _codeOf(fn) {
    try {
        const value = fn();
        if (value && typeof value.catch === 'function') {
            return value.then(() => ({ ok: true }), (e) => ({ ok: false, e }));
        }
        return { ok: true, value };
    } catch (e) {
        return { ok: false, e };
    }
}

async function _codeOfAsync(fn) {
    try {
        await fn();
        return { ok: true };
    } catch (e) {
        return { ok: false, e };
    }
}

// Every door, in one place so both arms exercise exactly the same set.
const DOORS = [
    { name: 'write', mark: MARKS.normal, run: () => brain.write('notes', 'r27-normal', MARKS.normal) },
    { name: 'write{other brain}', mark: MARKS.other, run: () => brain.write('notes', 'r27-other', MARKS.other, { brain: OTHER, type: 'private' }) },
    { name: 'writeTo', mark: MARKS.writeto, run: () => brain.writeTo({ name: OTHER, type: 'private' }, 'r27-writeto', MARKS.writeto) },
    { name: 'append', mark: MARKS.append, run: () => brain.append('r27-append-cat', 'r27-append-key', MARKS.append) }
];

async function main() {
    const results = [];

    // ---- R27-1: stock install — every door works -------------------------
    assert.strictEqual(sb._explicitlyConfigured, false,
        'R27-1 setup: the default sandbox must be untouched for the stock arm');
    for (const door of DOORS) {
        const r = await _codeOfAsync(door.run);
        assert.strictEqual(r.ok, true, `R27-1: stock install refused ${door.name}: ${r.e && r.e.message}`);
        assert.ok(_markerOnDisk(door.mark), `R27-1: stock ${door.name} wrote nothing`);
    }
    const stockRead = await _codeOfAsync(async () => brain.get('notes', 'r27-normal', { userCtx: USER }));
    assert.strictEqual(stockRead.ok, true, `R27-1: stock read refused: ${stockRead.e && stockRead.e.message}`);
    assert.ok(advisories <= 1, `R27-1: stock install printed ${advisories} advisories, expected at most 1`);
    results.push(`R27-1 ok (stock doors allowed, ${advisories} advisor${advisories === 1 ? 'y' : 'ies'})`);

    // ---- R27-2: explicit deny — every write door is closed ----------------
    sb.setCapabilities({ canWrite: false });
    for (const door of DOORS) {
        const before = _markerOnDisk(door.mark);
        const r = await _codeOfAsync(door.run);
        assert.strictEqual(r.ok, false, `R27-2: explicit canWrite:false still allowed ${door.name}`);
        assert.strictEqual(r.e && r.e.code, 'CAPABILITY_NOT_ALLOWED',
            `R27-2: ${door.name} refused with ${r.e && r.e.code}, expected CAPABILITY_NOT_ALLOWED`);
        const after = _markerOnDisk(door.mark);
        assert.strictEqual(after, before,
            `R27-2: ${door.name} refused but wrote anyway (${after})`);
    }
    results.push('R27-2 ok (write, write{other brain}, writeTo, append all refuse typed, no side effect)');

    // ---- R27-3: a denied read is a typed refusal --------------------------
    sb.setCapabilities({ canRead: false });
    const deniedRead = await _codeOfAsync(async () => brain.get('notes', 'r27-normal', { userCtx: USER }));
    assert.strictEqual(deniedRead.ok, false, 'R27-3: explicit canRead:false allowed brain.get');
    assert.strictEqual(deniedRead.e && deniedRead.e.code, 'CAPABILITY_NOT_ALLOWED',
        `R27-3: read refused with ${deniedRead.e && deniedRead.e.code}`);
    results.push('R27-3 ok (denied read is CAPABILITY_NOT_ALLOWED)');

    // ---- R27-4: CONTROL — a permitted sandbox is unchanged ----------------
    sb.setCapabilities({ canRead: true, canWrite: true });
    const MARK = 'r27-control-body ' + STAMP;
    await brain.write('notes', 'r27-control', MARK);
    const back = await brain.get('notes', 'r27-control', { userCtx: USER });
    const text = JSON.stringify(back);
    assert.ok(text.includes(MARK), 'R27-4: permitted round-trip lost the body: ' + text.slice(0, 200));
    results.push('R27-4 ok (permitted round-trip unchanged)');

    console.warn = realWarn;
    for (const line of results) console.log(line);
    console.log(`\n${results.length}/4 round-27 brain-gate pins passed`);
}

main().catch((e) => {
    console.warn = realWarn;
    console.error('R27 FAIL:', e && e.message);
    process.exitCode = 1;
});
