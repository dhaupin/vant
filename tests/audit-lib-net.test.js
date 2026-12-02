#!/usr/bin/env node
/**
 * Audit (lib network/security surface) — verified correctness pins.
 *
 * Every pin here FAILS against the pre-fix code and PASSES after the fix.
 * Each block names the lib file and the defect it pins.
 *
 * Run: node tests/audit-lib-net.test.js
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const results = { passed: 0, failed: 0 };
const _asyncTests = [];

function _verdict(r) {
    if (r === true || (r && r.success)) return { ok: true };
    return { ok: false, why: (r && r.error) || (r && r.why) || 'assertion failed' };
}
function asyncTest(name, fn) { _asyncTests.push({ name, fn }); }
async function _runAsync() {
    for (const { name, fn } of _asyncTests) {
        let v;
        try { v = _verdict(await fn()); } catch (e) { v = { ok: false, why: e.message }; }
        if (v.ok) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${v.why}`); }
    }
}

console.log('\n🔒 AUDIT: LIB NETWORK / SECURITY SURFACE\n');

// ==== lib/server.js =====================================================

asyncTest('server: Server.Static constructs and contains paths (was ReferenceError: path is not defined)', async () => {
    const fs = require('fs');
    const os = require('os');
    const { Server } = require(path.join(ROOT, 'lib', 'server'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-static-'));
    try {
        fs.writeFileSync(path.join(root, 'index.html'), '<p>hi</p>');
        const st = new Server.Static({ root });
        const hit = await st.serve({}, 'index.html');
        const escape = await st.serve({}, '../../etc/passwd');
        if (!hit || String(hit.body) !== '<p>hi</p>' || hit.type !== 'text/html') return { error: 'in-root file not served: ' + JSON.stringify(hit) };
        return { success: escape === null, error: 'traversal escaped the root' };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

// ==== main ==============================================================

(async () => {
    await _runAsync();
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exit(results.failed ? 1 : 0);
})();
