#!/usr/bin/env node
/**
 * The one size-cap policy: census + parity (vant#617).
 *
 * Two halves, because they catch different failures:
 *
 * PARITY - every cap in `lib/limits.js` must equal the number in the module
 * that owns it today (parsed out of that module, never copied). A door that
 * changes its cap without the policy is a split policy: this fails.
 *
 * CENSUS - every module that receives a wire payload or holds a stream is
 * DERIVED from the tree (the cap sources the policy names, plus any module
 * that opens a listener, reads a request body or reads stdin). Each one must
 * either enforce through `limits` or be listed with a reason. A module that
 * starts enforcing must be moved out of the list in the same commit, so the
 * list cannot rot into "we already did that".
 *
 * The census is deliberately honest about the state it grades, and the state
 * moved with #617's wiring pass: the REST and MCP body caps now READ the
 * policy (`policy` status), so a `pending` row carries the EXACT call still to
 * add (`wire`) only where a door keeps its own number. PENDING is pinned, and
 * each row's `marker` must still exist in its file - when the code moves, the
 * wiring text must be re-derived rather than trusted.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const limits = require('../lib/limits');

let passed = 0;
let failed = 0;

function pin(name, fn) {
    try {
        const r = fn();
        if (r === false) throw new Error('returned false');
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ' — ' + (e && e.message ? e.message : e));
    }
}

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/** Multiply-only arithmetic: the forms the tree actually uses ("32 * 1024 * 1024", "90000"). */
function arith(expr) {
    const clean = String(expr).replace(/\s+/g, '');
    if (!/^[\d*+]+$/.test(clean)) return NaN;
    const sum = clean.split('+').reduce((acc, part) => {
        const product = part.split('*').reduce((a, n) => a * Number(n), 1);
        return acc + product;
    }, 0);
    return Number.isFinite(sum) ? sum : NaN;
}

// ---- PARITY: policy number === the owning module's number ------------------
// Each row: the surface, the file, the regex that captures the LIVE number,
// and the unit that number is measured in.
const PARITY = [
    // (vant#617 wiring) These two doors read the number FROM the policy now, so
    // parity means "the door names the surface", not "two literals match".
    { surface: 'rest.body', file: 'lib/server.js', fromPolicy: true,
        re: /limits\.capOf\('rest\.body'\)/, unit: 'bytes' },
    { surface: 'mcp.body', file: 'lib/mcp.js', fromPolicy: true,
        re: /limits\.capOf\('mcp\.body'\)/, unit: 'bytes' },
    { surface: 'webhook.body', file: 'lib/webhooks.js',
        re: /const WEBHOOK_BODY_LIMIT = ([\d\s*+]+);/, unit: 'bytes' },
    { surface: 'traveler.slots', file: 'lib/traveler.js',
        re: /const TRAVEL_MAX_CTEXT = ([\d\s*+]+);/, unit: 'chars' },
    { surface: 'provider.response', file: 'lib/remote.js',
        // anchored INSIDE the maxBodyChars closure. A bare /return (\d+);/, and
        // even that closure's own `return raw` guard, matched an unrelated
        // timeout default earlier in the file (measured: it read 60000).
        re: /const maxBodyChars = \(\(\) => \{[\s\S]{0,400}?return ([\d\s*+]+);/, unit: 'chars' },
    { surface: 'network.response', file: 'lib/network.js',
        re: /MAX_BODY_CHARS:\s*([\d\s*+]+),/, unit: 'chars' },
    // (T1270-VANT-M4Q2Z) stream.js reads BOTH of its numbers from the policy now.
    { surface: 'stream.shard', file: 'lib/stream.js', fromPolicy: true,
        re: /limits\.capOf\('stream\.shard'\)/, unit: 'chars' },
];

// (T1270-VANT-M4Q2Z) The three surfaces that used to be uncapped now read their
// number from the policy, so parity for them means "the door names the surface"
// (the `fromPolicy` shape above), not "two literals match".
const POLICY_ONLY = [
    { surface: 'rest.headers', file: 'lib/server.js',
        re: /limits\.capOf\('rest\.headers'\)/, unit: 'bytes' },
    { surface: 'rest.response', file: 'lib/server.js',
        re: /limits\.enforce\('rest\.response'/, unit: 'chars' },
    { surface: 'stream.queue', file: 'lib/stream.js',
        re: /limits\.capOf\('stream\.queue'\)/, unit: 'items' },
];
PARITY.push(...POLICY_ONLY.map((row) => ({ ...row, fromPolicy: true })));

console.log('\n📐 SIZE CAP POLICY (vant#617)\n');

for (const row of PARITY) {
    pin(`parity: ${row.surface} matches ${row.file}`, () => {
        const src = read(row.file);
        const m = row.re.exec(src);
        if (!m) throw new Error('the cap reference is gone from ' + row.file + ' — re-derive the wiring');
        const policy = limits.capOf(row.surface);
        if (!policy) throw new Error(row.surface + ' is not in the policy');
        if (row.fromPolicy) {
            if (policy.unit !== row.unit) {
                throw new Error(`${row.surface} is measured in ${policy.unit}, but ${row.file} reads it as ${row.unit}`);
            }
            if (!String(policy.source).includes(row.file)) {
                throw new Error(row.surface + ' source does not name ' + row.file);
            }
            return true;
        }
        const live = arith(m[1]);
        if (!Number.isFinite(live)) throw new Error('could not parse "' + m[1] + '" in ' + row.file);
        if (policy.bytes !== live) {
            throw new Error(`${row.file} says ${live}, the policy says ${policy.bytes} — one cap, two numbers`);
        }
        if (policy.unit !== row.unit) {
            throw new Error(`${row.surface} is measured in ${policy.unit} here, ${row.unit} in ${row.file}`);
        }
        if (!String(policy.source).includes(row.file)) {
            throw new Error(row.surface + ' source does not name ' + row.file);
        }
    });
}

// ---- CENSUS: every payload door, derived ---------------------------------
const MARKER = /createServer\s*\(|\.listen\s*\(|req\.on\('data'|request\.on\('data'|process\.stdin/;

function allLibFiles(dir = path.join(ROOT, 'lib'), out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { allLibFiles(p, out); continue; }
        if (e.name.endsWith('.js')) out.push(path.relative(ROOT, p).split(path.sep).join('/'));
    }
    return out;
}

/** Doors by marker, plus the modules the policy names as cap sources. */
function deriveDoors() {
    const found = new Map(); // rel -> why it is a door
    for (const rel of allLibFiles()) {
        if (rel === 'lib/limits.js') continue;
        const src = read(rel);
        if (MARKER.test(src)) found.set(rel, 'opens a listener, reads a request body, or reads stdin');
    }
    for (const [surface, row] of Object.entries(limits.SURFACES)) {
        const file = String(row.source).split(' ')[0];
        if (!found.has(file)) found.set(file, 'owns a capped surface (' + surface + ')');
    }
    return found;
}

// Every door, classified. `pending` = it uses its own number today and must be
// wired through limits; `delegate`/`non-door` = it has no payload of its own.
const CLASSIFIED = {
    // (vant#617 wiring) The two body doors read the cap from the policy and
    // refuse a declared oversize Content-Length before buffering. `policy`
    // status means: the number comes from limits, proven by the marker.
    // (T1270-VANT-M4Q2Z) A door may now own MORE than one surface: the REST door
    // also reads its header-block and response-body caps from the policy, and
    // the stream module reads its shard size and queue depth there.
    'lib/server.js': { status: 'policy', surface: 'rest.body',
        marker: "limits.capOf('rest.body')",
        surfaces: [
            { surface: 'rest.headers', marker: "limits.capOf('rest.headers')" },
            { surface: 'rest.response', marker: "limits.enforce('rest.response'" }
        ],
        why: 'the door default IS the policy cap, an explicit requestLimit may only tighten it, a '
            + 'declared Content-Length over the cap answers 413 before the body is read, the request '
            + 'header block answers 431 over its cap, and an answer is serialized and capped before writeHead' },
    'lib/mcp.js': { status: 'policy', surface: 'mcp.body',
        marker: "limits.capOf('mcp.body')",
        why: 'the door reads its body cap from the policy and answers a declared oversize Content-Length '
            + 'with 413 before the body is read' },
    'lib/webhooks.js': { status: 'pending', surface: 'webhook.body',
        marker: 'bodySize > WEBHOOK_BODY_LIMIT',
        wire: "limits.enforce('webhook.body', bodySize, { delivery })" },
    'lib/traveler.js': { status: 'pending', surface: 'traveler.slots',
        marker: 'JSON.stringify(t.slots).length > TRAVEL_MAX_CTEXT',
        wire: "limits.enforce('traveler.slots', JSON.stringify(t.slots).length, { id: t.id })" },
    'lib/remote.js': { status: 'pending', surface: 'provider.response',
        marker: 'body.length > maxBodyChars',
        wire: "limits.enforce('provider.response', body.length, { url })" },
    'lib/network.js': { status: 'pending', surface: 'network.response',
        marker: 'data.length > maxBodyChars',
        wire: "limits.enforce('network.response', data.length, { url })" },
    'lib/stream.js': { status: 'policy', surface: 'stream.shard',
        marker: "limits.capOf('stream.shard')",
        surfaces: [
            { surface: 'stream.queue', marker: "limits.capOf('stream.queue')" },
            { surface: 'stream.queue', marker: "limits.enforce('stream.queue'" }
        ],
        why: 'both numbers come from the policy: a persisted queue is still split under the shard cap, '
            + 'and an enqueue past the depth cap returns a typed refusal and adds no row' },
    'lib/api.js': { status: 'delegate',
        why: 'delegates to lib/server.js: startMCP() constructs a Server and registers routes, '
            + 'so req.body arrives through the REST door and its cap; its own relay hop reads the door\'s '
            + 'answer under the same policy cap (rest.body) and refuses an oversize answer' },
    'lib/crew-bus.js': { status: 'delegate',
        why: 'delegates to lib/webhooks.js startServer() - crew envelopes arrive at the webhook door' },
    'lib/genesis.js': { status: 'delegate',
        why: 'calls crewBus.listen(), which starts the webhook door' },
    'lib/health.js': { status: 'non-door',
        why: 'a local GET-only server: it reads no request body' },
    'lib/node-registry.js': { status: 'non-door',
        why: 'names bus.listen() in a comment; it opens no listener and holds no payload' },
    'lib/secret.js': { status: 'non-door',
        why: 'spawns a child with process.stdin as INPUT; it receives no wire payload' },
    'lib/vant.js': { status: 'delegate',
        why: 'delegates to lib/api.js startMCP() -> lib/server.js' },
};

pin('census: the derived door set equals the classified set (no unknown door, no stale row)', () => {
    const doors = [...deriveDoors().keys()].sort();
    const known = Object.keys(CLASSIFIED).sort();
    const unknown = doors.filter((d) => !known.includes(d));
    if (unknown.length) throw new Error('door(s) with no class: ' + unknown.join(', '));
    const stale = known.filter((d) => !doors.includes(d));
    if (stale.length) throw new Error('classified row(s) that are no longer doors: ' + stale.join(', '));
});

for (const [rel, row] of Object.entries(CLASSIFIED)) {
    if (row.status === 'policy') {
        // (T1270-VANT-M4Q2Z) a door may own several surfaces: the primary
        // (`surface`/`marker`) plus any in `surfaces`, each proven by its marker.
        const owned = [{ surface: row.surface, marker: row.marker }, ...(row.surfaces || [])];
        for (const own of owned) {
            pin(`census: ${rel} reads its ${own.surface} cap from the policy`, () => {
                const src = read(rel);
                if (!src.includes(own.marker)) {
                    throw new Error(rel + ': marker "' + own.marker + '" is gone — re-derive the wiring');
                }
                if (!limits.capOf(own.surface)) throw new Error(rel + ' names an unknown surface ' + own.surface);
                if (!row.why || row.why.length < 20) throw new Error(rel + ': no reason recorded');
                return true;
            });
        }
        continue;
    }
    if (row.status !== 'pending') {
        pin(`census: ${rel} is ${row.status} with a stated reason`, () => {
            if (!row.why || row.why.length < 20) throw new Error('no reason recorded');
            const src = read(rel);
            if (/limits\.enforce\s*\(/.test(src)) {
                throw new Error(rel + ' enforces through limits now — move it out of the census list');
            }
            return true;
        });
        continue;
    }
    pin(`census: ${rel} still carries its own cap (wiring is the next commit)`, () => {
        const src = read(rel);
        if (/limits\.enforce\s*\(/.test(src) || /require\('\.\/limits'\)/.test(src)) {
            throw new Error(rel + ' is wired now — delete its pending row and pin the wiring');
        }
        if (!src.includes(row.marker)) {
            throw new Error(rel + ': marker "' + row.marker + '" is gone — re-derive the wiring');
        }
        if (!limits.capOf(row.surface)) throw new Error(rel + ' names an unknown surface ' + row.surface);
        if (!row.wire || !row.wire.startsWith('limits.enforce(')) {
            throw new Error(rel + ': no usable wiring call recorded');
        }
        return true;
    });
}

// ---- the refusal path ----------------------------------------------------
pin('enforce: a payload over its cap refuses typed, with the surface and the source', () => {
    const cap = limits.capOf('rest.body').bytes;
    let err = null;
    try { limits.enforce('rest.body', cap + 1, { requestId: 'r-1' }); } catch (e) { err = e; }
    if (!err) throw new Error('an oversize body was accepted');
    if (err.code !== limits.CODES.EXCEEDED) throw new Error('code is ' + err.code);
    if (err.details.surface !== 'rest.body' || err.details.cap !== cap) throw new Error('details are incomplete');
    if (!String(err.message).includes('lib/server.js')) throw new Error('the refusal does not name its source');
    if (err.details.requestId !== 'r-1') throw new Error('caller details were dropped');
    return true;
});

pin('enforce: a payload at the cap passes, and reports the remaining room', () => {
    const cap = limits.capOf('traveler.slots').bytes;
    const r = limits.enforce('traveler.slots', cap - 10);
    if (!r.ok || r.remaining !== 10) throw new Error('at-cap call answered ' + JSON.stringify(r));
});

pin('enforce: an unknown surface refuses (a typo is never "no limit")', () => {
    let err = null;
    try { limits.enforce('rest.bdy', 1); } catch (e) { err = e; }
    if (!err || err.code !== limits.CODES.UNKNOWN_SURFACE) throw new Error('typo answered ' + (err && err.code));
    return true;
});

pin('enforce: an UNCAPPED surface refuses and says why (no silent pass)', () => {
    for (const surface of Object.keys(limits.UNCAPPED)) {
        let err = null;
        try { limits.enforce(surface, 1); } catch (e) { err = e; }
        if (!err || err.code !== limits.CODES.UNCAPPED_SURFACE) {
            throw new Error(surface + ' answered ' + (err && err.code));
        }
        if (!String(err.message).includes('NO cap')) throw new Error(surface + ' refusal does not explain itself');
    }
    return true;
});

pin('enforce: a broken measurement refuses instead of passing', () => {
    for (const bad of [NaN, -1, '1024', null, undefined, Infinity]) {
        let err = null;
        try { limits.enforce('rest.body', bad); } catch (e) { err = e; }
        if (!err || err.code !== limits.CODES.MEASUREMENT_INVALID) {
            throw new Error(String(bad) + ' answered ' + (err && err.code));
        }
    }
    return true;
});

pin('policy: every surface has a named unit and a door, and every cap is a positive integer', () => {
    for (const [surface, row] of Object.entries(limits.SURFACES)) {
        // (T1270-VANT-M4Q2Z) `items` is the unit for a DEPTH cap (a queue row
        // count): a count is neither a byte length nor a string length.
        if (!['bytes', 'chars', 'items'].includes(row.unit)) throw new Error(surface + ' unit ' + row.unit);
        if (!Number.isInteger(row.bytes) || row.bytes <= 0) throw new Error(surface + ' cap ' + row.bytes);
        if (!row.door || row.door.length < 20) throw new Error(surface + ' has no door description');
    }
});

pin('policy: no surface is left uncapped (the three that were, are capped rows now)', () => {
    // (T1270-VANT-M4Q2Z) This pin used to freeze the three-surface UNCAPPED set.
    // The set is empty now, and the pin states the PROPERTY instead of a list:
    // every surface `vant doctor` used to report as uncapped must be a capped
    // row, and UNCAPPED must not quietly grow a replacement.
    const was = ['rest.headers', 'stream.queue', 'rest.response'];
    for (const surface of was) {
        if (!limits.capOf(surface)) throw new Error(surface + ' is still uncapped — the cap did not land');
        if (limits.uncappedReason(surface)) throw new Error(surface + ' is both capped and uncapped');
    }
    const have = Object.keys(limits.UNCAPPED).sort();
    if (have.length) {
        throw new Error('uncapped surface set is no longer empty: ' + have.join(', ')
            + ' — a new uncapped surface needs its own reason, and this pin updated with it');
    }
    return true;
});

pin('policy: the depth cap is a COUNT, and a count cannot be graded as a size', () => {
    const row = limits.capOf('stream.queue');
    if (!row) throw new Error('stream.queue is not capped');
    if (row.unit !== 'items') throw new Error('stream.queue unit is ' + row.unit + ', not items');
    const at = limits.enforce('stream.queue', row.bytes, { stream: 's' });
    if (!at.ok) throw new Error('a queue exactly at the cap refused');
    let err = null;
    try { limits.enforce('stream.queue', row.bytes + 1, { stream: 's' }); } catch (e) { err = e; }
    if (!err || err.code !== limits.CODES.EXCEEDED) throw new Error('one row over the cap answered ' + (err && err.code));
    if (err.details.unit !== 'items' || err.details.cap !== row.bytes) throw new Error('refusal details are incomplete');
    return true;
});

console.log(`\n=== limits census: ${passed} passed, ${failed} failed ===`);
if (failed) process.exit(1);
