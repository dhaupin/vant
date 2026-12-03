#!/usr/bin/env node
/**
 * Round 7 — the inventory that did not know its own module's knobs.
 *
 * `ENV_REGISTRY` powers `vant config list env` and the typo detector
 * (`unknownEnvVars`, surfaced by `vant health` and `vant config list`). It was a
 * hand-maintained list that had drifted from what the code actually reads:
 *
 * - 22 vars that `lib/config.js` ITSELF declares and reads were unregistered —
 *   the whole `recursion` family (made live in round 6), the escrow runaway
 *   caps, `escrow.persistBudgets`, `webhook.corsOrigins` (round 4b's CORS
 *   allowlist), the webhook replay ledger/TTL, `VANT_CONFIG`, `VANT_TEST`. So
 *   `vant config list env` omitted knobs an operator can set, and setting one
 *   correctly answered "unknown VANT_* var (typo)".
 * - 50 more are dialed directly by their owning domain module (lib/sudo.js,
 *   lib/storage/file.js, lib/secret.js, ...). Registering those would promise a
 *   `config set` write path they do not read, so they are declared as
 *   `PER_DOMAIN_ENV` instead — KNOWN, and still not "settable".
 *
 * The gate keeps both lists honest in both directions: every direct read is
 * registered or declared, and every declared entry is still read.
 *
 * Run: node tests/env-inventory-truth.test.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}

function inChild(env, script) {
    return execFileSync(process.execPath, ['-e', script], {
        cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000, stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
}

function walk(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p, out);
        else if (e.name.endsWith('.js')) out.push(p);
    }
    return out;
}

// Every VANT_* var read directly by lib/ or bin/.
function directReads() {
    const files = walk(path.join(ROOT, 'lib')).concat(walk(path.join(ROOT, 'bin')));
    const reads = new Map();
    for (const f of files) {
        const text = fs.readFileSync(f, 'utf8');
        for (const m of text.matchAll(/process\.env\.(VANT_[A-Z0-9_]+)/g)) {
            if (!reads.has(m[1])) reads.set(m[1], new Set());
            reads.get(m[1]).add(path.relative(ROOT, f));
        }
    }
    return reads;
}

console.log('\n🧾  ENV INVENTORY TRUTH\n');

const config = require('../lib/config');

test('every VANT_* var the code reads is registered or declared per-domain', () => {
    const registered = new Set(config.envRegistry().map((r) => r.env));
    const perDomain = config.perDomainEnv();
    const missing = [...directReads().keys()].filter((k) => !registered.has(k) && !perDomain[k]);
    return missing.length === 0
        ? { success: true }
        : { success: false, error: 'read but unknown to the inventory: ' + missing.join(', ') };
});

test('every per-domain entry is still read somewhere (no stale allowlist)', () => {
    const reads = directReads();
    const stale = Object.keys(config.perDomainEnv()).filter((k) => !reads.has(k));
    return stale.length === 0 ? { success: true } : { success: false, error: 'declared but never read: ' + stale.join(', ') };
});

test('the recursion family is in the registry (round 6 made it live)', () => {
    const keys = new Set(config.envRegistry().map((r) => r.key));
    const want = ['recursion.maxDepth', 'recursion.emit', 'recursion.publish', 'recursion.delegate', 'recursion.search',
        'recursion.sync', 'recursion.island', 'recursion.compute', 'recursion.brain', 'recursion.mcp'];
    const missing = want.filter((k) => !keys.has(k));
    return missing.length === 0 ? { success: true } : { success: false, error: 'missing keys: ' + missing.join(', ') };
});

test('a documented knob is not reported as a typo', () => {
    // The harness itself exports vars (VANT_SWEEP=1 under the sweep), so judge
    // only the three this pin sets - never "the list is empty".
    const out = inChild({ VANT_RECURSION_MAX_DEPTH: '2', VANT_WEBHOOK_CORS_ORIGINS: 'https://a.example', VANT_SUDO_RATE_MAX: '5' },
        "process.stdout.write(JSON.stringify(require('./lib/config').unknownEnvVars().map(u=>u.env)))");
    const flagged = JSON.parse(out);
    const falsePositives = flagged.filter((e) => /^VANT_(RECURSION_MAX_DEPTH|WEBHOOK_CORS_ORIGINS|SUDO_RATE_MAX)$/.test(e));
    return falsePositives.length === 0 ? { success: true } : { success: false, error: 'false-positive typos: ' + falsePositives.join(', ') };
});

test('a genuine typo is still reported', () => {
    const out = inChild({ VANT_RECURSION_MAX_DEPTHH: '2' },
        "process.stdout.write(JSON.stringify(require('./lib/config').unknownEnvVars().map(u=>u.env)))");
    return JSON.parse(out).includes('VANT_RECURSION_MAX_DEPTHH') ? { success: true } : { success: false, error: 'the typo detector went blind: ' + out };
});

test('`vant config list env` shows the knobs config.js reads', () => {
    const listed = new Set(config.listEnvConfig().map((r) => r.key));
    const want = ['webhook.corsOrigins', 'webhook.replayTtlMs', 'escrow.persistBudgets', 'test.mode', 'config.path'];
    const missing = want.filter((k) => !listed.has(k));
    return missing.length === 0 ? { success: true } : { success: false, error: 'not listed: ' + missing.join(', ') };
});

test('a registered number knob is parsed, not passed through as a string', () => {
    const out = inChild({ VANT_RECURSION_MAX_DEPTH: '3' },
        "const r=require('./lib/config').listEnvConfig().find(x=>x.key==='recursion.maxDepth');process.stdout.write(String(r.value)+'/'+typeof r.value)");
    return out === '3/number' ? { success: true } : { success: false, error: 'listEnvConfig answered ' + out };
});

console.log('\n--- RESULTS ---');
console.log(`  Passed:  ${results.passed}`);
console.log(`  Failed:  ${results.failed}`);
console.log(`  Total:   ${results.passed + results.failed}\n`);
process.exit(results.failed > 0 ? 1 : 0);
