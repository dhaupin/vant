#!/usr/bin/env node
/**
 * (vant#830) A PIN THAT CANNOT FAIL.
 *
 * The house pin-runner shape is
 *
 *     function pin(name, fn) { try { fn(); pass(); } catch (e) { fail(e); } }
 *
 * and it is correct for a synchronous body. Hand it an `async` body and `fn()`
 * returns a promise the try/catch never sees: the pin reports SUCCESS whatever
 * the assertions do, including when the awaited call REJECTS. Two suites in this
 * tree were carrying that shape over a dozen async pins, and one of them
 * (scenario-crew) hid five real failures behind it for months; another
 * (lib-status-table L14) hid a pin whose specimen had changed.
 *
 * This census grades the tree: a runner that calls `fn(` without awaiting,
 * deferring or promise-chaining it, at a call site that passes an `async` body,
 * is a verdict that cannot fail.
 *
 * The detector is SELF-TESTED (X1/X2) against a fixture of each shape, so a
 * regex that stops matching reports a red census instead of a silent green one.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TESTS = __dirname;

let passed = 0;
let failed = 0;
async function pin(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = String((e && e.message) || e);
        console.log('  \u2717 ' + name + ': ' + msg.split('\n')[0]);
        for (const line of msg.split('\n').slice(1)) if (line.trim()) console.log('      ' + line.trim());
    }
}

/** A body that cannot lose a rejection: awaited, chained, deferred, or inspected. */
const SAFE_BODY = /\bawait\b|\.then\s*\(|Promise\.(all|allSettled|race)|asyncTests|_queue\.push|constructor\.name\s*===\s*'AsyncFunction'|pending\.push/;

/** Every `function NAME(params) { ... }` / `const NAME = (...) => { ... }` in a source. */
function runners(src) {
    const out = [];
    const re = /(?:function\s+(\w+)\s*\(([^)]*)\)\s*\{|(?:const|let)\s+(\w+)\s*=\s*(?:async\s+)?\(([^)]*)\)\s*=>\s*\{)/g;
    let m;
    while ((m = re.exec(src))) {
        const name = m[1] || m[3];
        const params = m[2] || m[4] || '';
        const bodyStart = src.indexOf('{', m.index + m[0].length - 1);
        if (bodyStart < 0) continue;
        let depth = 0;
        let end = bodyStart;
        for (let i = bodyStart; i < src.length; i++) {
            if (src[i] === '{') depth++;
            else if (src[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
        }
        out.push({ name, params, body: src.slice(bodyStart, end) });
    }
    return out;
}

/** The offenders in one source text. */
function offenders(src) {
    const found = [];
    for (const r of runners(src)) {
        if (!/\bfn\s*\(/.test(r.body)) continue;           // not a pin runner
        if (SAFE_BODY.test(r.body)) continue;              // awaits / chains / defers
        const call = new RegExp('(?<![A-Za-z0-9_])' + r.name + "\\s*\\(\\s*(?:'[^']*'|\"[^\"]*\"|`[^`]*`)\\s*,\\s*async\\b", 'g');
        const hits = (src.match(call) || []).length;
        if (hits > 0) found.push({ runner: r.name, callSites: hits });
    }
    return found;
}

async function main() {
    // ---- X1/X2: the detector must be able to FAIL, and must not cry wolf
        await pin('X1 the detector finds a sync runner over an async body (fixture)', () => {
        const bad = [
            'function pin(name, fn) {',
            '    try { fn(); pass(); } catch (e) { fail(e); }',
            '}',
            "pin('a', async () => { await assertIt(); });"
        ].join('\n');
        const got = offenders(bad);
        assert.strictEqual(got.length, 1, 'the fixture offender was not detected: ' + JSON.stringify(got));
        assert.strictEqual(got[0].runner, 'pin');
    });

        await pin('X2 the detector accepts the three safe shapes (fixture)', () => {
        const good = [
            'async function pin(name, fn) { try { await fn(); pass(); } catch (e) { fail(e); } }',
            "pin('a', async () => { await assertIt(); });",
            'function test(name, fn) {',
            "    if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') { _queue.push([name, fn]); return; }",
            '    try { fn(); pass(); } catch (e) { fail(e); }',
            '}',
            "test('b', async () => { await assertIt(); });",
            'function ok(name, fn) { const r = fn(); if (r && typeof r.then === "function") { pending.push(r); return; } pass(); }',
            "ok('c', async () => { await assertIt(); });"
        ].join('\n');
        assert.deepStrictEqual(offenders(good), [], 'the detector flagged a safe runner');
    });

    // ---- X3: the tree
    const ALLOW = {
        // detects AsyncFunction at registration and drains it (the reference shape)
        'advertised-option-truth.test.js': 'detects AsyncFunction and drains _async before its summary',
        // this file carries the OFFENDER FIXTURE as a string, so a source scan
        // sees its own fixture as a real runner; its own pin() awaits (X1-X5)
        'async-pin-runner.test.js': 'carries the offender fixture as a string; its own pin() awaits'
    };

        await pin('X3 no suite in the tree hands an async body to a runner that cannot fail', () => {
        const bad = [];
        for (const f of fs.readdirSync(TESTS)) {
            if (!f.endsWith('.test.js')) continue;
            if (Object.prototype.hasOwnProperty.call(ALLOW, f)) continue;
            const src = fs.readFileSync(path.join(TESTS, f), 'utf8');
            for (const o of offenders(src)) bad.push(f + ' -> ' + o.runner + '() x' + o.callSites);
        }
        assert.deepStrictEqual(bad, [], 'a pin that cannot fail:\n    ' + bad.join('\n    '));
    });

        await pin('X4 every ALLOW entry still names a real suite (no stale exemption)', () => {
        for (const f of Object.keys(ALLOW)) {
            assert.ok(fs.existsSync(path.join(TESTS, f)), 'stale exemption: ' + f);
        }
    });

    await     await pin('X5 a THROWING async pin exits non-zero under the repaired runner shape', () => {
        const { execFileSync } = require('child_process');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asyncpin-'));
        const runner = [
            "let passed = 0, failed = 0;",
            "const _queue = [];",
            "async function _drain() {",
            "    for (const [name, fn] of _queue) {",
            "        try { await fn(); passed++; } catch (e) { failed++; }",
            "    }",
            "}",
            "function pin(name, fn) {",
            "    if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') { _queue.push([name, fn]); return; }",
            "    fn(); passed++;",
            "}",
            "    await pin('boom', async () => { throw new Error('poisoned'); });",
            "await _drain();",
            "process.exit(failed ? 1 : 0);"
        ].join('\n');
        fs.writeFileSync(path.join(dir, 'runner.mjs'), runner);
        const syncShape = runner
            .replace("if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') { _queue.push([name, fn]); return; }", '')
            .replace('    await pin(', 'pin(').replace('await _drain();', '');
        fs.writeFileSync(path.join(dir, 'sync.mjs'), syncShape);
        const run = (file) => {
            try { execFileSync(process.execPath, [file], { stdio: 'pipe', timeout: 60000 }); return 0; }
            catch (e) { return e.status === undefined ? 1 : e.status; }
        };
        assert.notStrictEqual(run(path.join(dir, 'runner.mjs')), 0, 'the repaired runner swallowed a rejected async pin');
        assert.strictEqual(run(path.join(dir, 'sync.mjs')), 0, 'the CONTROL (old sync runner) did not swallow it - the fixture proves nothing');
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* temp */ }
    });
}



main().then(() => {
    console.log('\n=== async pin runner census: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exit(failed ? 1 : 0);
}, (e) => { console.error('SUITE ERROR:', e && e.message); process.exit(1); });
