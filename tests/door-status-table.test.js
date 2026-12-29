#!/usr/bin/env node
/**
 * (round 109) NO TOOL ANSWERS A BARE `Internal error` FOR A CALLER'S MISTAKE.
 *
 * `httpStatusFor()` is the ONE status table every door asks. A thrown code the
 * table does not know falls through to 500, and a 500 body is generic BY
 * DESIGN (`doorErrorBody`: "Internal error", no code) so the caller loses the
 * reason too. Round 108 fixed two such refusals; this suite audits the rest of
 * the MCP door's throws.
 *
 * MEASURED ON THE PRE-FIX TREE (2026-12-15), from lib/mcp.js:
 *   - STORAGE_NOT_FOUND (7 sites: unknown traveler id, an address that does not
 *     re-verify, an absent packet) -> 500. Every one is a caller's mistake.
 *   - CONFIG_INVALID (4 sites: a secret key set through the door, the operator's
 *     config.json written/read through the storage door) -> 500.
 *   - the storage door's sudo refusal carried the literal
 *     'E_STORAGE_SUDO_REQUIRED', which is not in CODES at all -> 500.
 *   - the MCP recursion guard borrowed BRAIN_LOAD_FAIL -> 500 for a caller's
 *     runaway loop.
 *
 * PINS:
 *   S1  every code thrown in lib/mcp.js maps below 500, unless it is a reviewed
 *       FAULT code (the allowlist below, each with its reason). Fails pre-fix.
 *   S2  every `errors.CODES.X` referenced in lib/mcp.js exists (a typo would be
 *       `undefined` -> 500 with no warning). Holds both ways; the guard is for
 *       the next edit.
 *   S3  an unknown traveler id answers 404 + the catalogue sentence, not 500.
 *       Fails pre-fix.
 *   S4  setting a secret key through the config door answers 400, not 500.
 *       Fails pre-fix.
 *   S5  the status table itself: STORAGE_NOT_FOUND 404, CONFIG_INVALID 400,
 *       SUDO_DENIED 401, VAF_OBJECT_TOO_DEEP 400. Fails pre-fix on the first two.
 *   S6  CONTROL: a genuine fault (INTERNAL_ERROR) still answers 500 "Internal
 *       error" - the fix must not turn a server fault into a caller error.
 *
 * Not graded statically: a throw whose code is a VARIABLE (the traveler ledger's
 * `ledgerCode`, the install lock's reason codes). Those are named in the header
 * of the census output and are a storage fault / a 409 by construction.
 *
 * Run: node tests/door-status-table.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('r109-door-status');

process.env.VANT_GATE_QUIET = '1';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${(e && e.message) || e}`);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const errors = require(path.join(ROOT, 'lib', 'error'));
const mcp = require(path.join(ROOT, 'lib', 'mcp'));

/**
 * The reviewed FAULT codes: a 5xx is the honest answer for these, because the
 * caller did nothing wrong and the pod's own invariant or a deliberate test
 * knob is involved. Every entry states why.
 */
const FAULT_CODES = {
    INTERNAL_ERROR: 'the deliberate retry-demo failure (a simulated fault, not a refusal)',
    CHAIN_WITNESS_FAILED: 'a dispatch bypassed pipeline.run: an internal invariant broke, never a caller act'
};

const MCP_SRC = fs.readFileSync(path.join(ROOT, 'lib', 'mcp.js'), 'utf8');
const KNOWN = new Set(Object.keys(errors.CODES));

/** Every code a `throw new errors.VantError(...)` in lib/mcp.js carries. */
function thrownCodes() {
    const lines = MCP_SRC.split('\n');
    const out = [];
    lines.forEach((line, i) => {
        if (!/throw\s+new\s+(errors|error)\.VantError/.test(line)) return;
        const block = lines.slice(i, i + 9).join(' ');
        const m = block.match(/code:\s*((?:errors|error)\.CODES\.([A-Z0-9_]+)|'([A-Z0-9_]+)'|"([A-Z0-9_]+)")/);
        if (!m) return; // a dynamic code follows (variable) - named in S1's skip note
        out.push({ line: i + 1, name: m[2] || m[3] || m[4], viaCodes: !!m[2] });
    });
    return out;
}

/** The door body a thrown error would put on the wire. */
function door(err) {
    return errors.doorErrorBody(err, { requestId: 'pin' });
}

async function caught(fn) {
    try {
        const r = await fn();
        return { threw: false, result: r };
    } catch (e) {
        return { threw: true, error: e };
    }
}

async function main() {
    console.log('\n🚪 DOOR STATUS TABLE: A CALLER MISTAKE IS NEVER A 500 (round 109)\n');

    await test('S1: every thrown code in lib/mcp.js maps below 500 (or is a stated fault)', () => {
        const bad = [];
        for (const { line, name } of thrownCodes()) {
            const code = errors.CODES[name] !== undefined ? errors.CODES[name] : name;
            const status = errors.httpStatusFor(new errors.VantError('x', { code }));
            if (status < 500) continue;
            if (Object.prototype.hasOwnProperty.call(FAULT_CODES, name)) continue;
            bad.push(`line ${line}: ${name} -> ${status}`);
        }
        assert(bad.length === 0, 'thrown refusals that answer 500: ' + bad.join('; '));
    });

    await test('S2: every errors.CODES.X referenced in lib/mcp.js exists', () => {
        const missing = [];
        for (const m of MCP_SRC.matchAll(/(?:errors|error)\.CODES\.([A-Z0-9_]+)/g)) {
            if (!KNOWN.has(m[1])) missing.push(m[1]);
        }
        assert(missing.length === 0, 'undefined code names (would answer 500): ' + [...new Set(missing)].join(', '));
    });

    await test('S3: an unknown traveler id answers 404, not 500', async () => {
        const r = await caught(() => mcp.execute('traveler_status', { id: 'a'.repeat(64) }));
        assert(r.threw, 'the door answered a value for an unknown traveler: ' + String(JSON.stringify(r.result)).slice(0, 160));
        const d = door(r.error);
        assert(d.status === 404, 'status ' + d.status + ' for an unknown traveler (code ' + (r.error && r.error.code) + ')');
        assert(d.body.message !== 'Internal error', 'the caller still gets the generic fault body');
        assert(d.body.message === 'The requested record was not found. Check the name and try again.', 'body: ' + d.body.message);
    });

    await test('S4: a secret key set through the config door answers 400, not 500', async () => {
        const r = await caught(() => mcp.execute('vant_config_set', { key: 'mcp.apiKey', value: 'pin-value' }));
        assert(r.threw, 'the config door accepted a secret key: ' + String(JSON.stringify(r.result)).slice(0, 160));
        const d = door(r.error);
        assert(d.status === 400, 'status ' + d.status + ' for an immutable secret key (code ' + (r.error && r.error.code) + ')');
        assert(d.body.message !== 'Internal error', 'the caller still gets the generic fault body');
    });

    await test('S5: the table maps the codes this door throws', () => {
        const rows = [
            ['STORAGE_NOT_FOUND', 404],
            ['CONFIG_INVALID', 400],
            ['SUDO_DENIED', 401],
            ['VAF_OBJECT_TOO_DEEP', 400]
        ];
        const bad = [];
        for (const [name, want] of rows) {
            const code = errors.CODES[name];
            assert(code !== undefined, name + ' is not a registered code');
            const got = errors.httpStatusFor(new errors.VantError('x', { code }));
            if (got !== want) bad.push(`${name} -> ${got} (want ${want})`);
        }
        assert(bad.length === 0, bad.join('; '));
    });

    await test('S6 CONTROL: a genuine fault still answers 500 Internal error', () => {
        const d = door(new errors.VantError('boom', { code: errors.CODES.INTERNAL_ERROR }));
        assert(d.status === 500, 'a fault mapped to ' + d.status);
        assert(d.body.message === 'Internal error', 'fault body: ' + d.body.message);
        assert(d.body.code === undefined, 'a 5xx body must not carry a code');
    });

    console.log(`\n=== Door status table: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error('Test harness error:', e);
    process.exit(1);
});
