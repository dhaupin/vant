#!/usr/bin/env node
/**
 * Secure defaults census (vant#687, lane surface)
 *
 * THE GAP: security-relevant defaults were spread across a dozen modules, each
 * defensible on its own and never read together. A default is the decision most
 * installs live with, so an unexamined one is the cheapest way to undo a dozen
 * gates. `docs/security/defaults.md` is the one table; this suite is the check
 * that the table and the code agree.
 *
 * WHAT IS GRADED, and why in two directions:
 *   D1 the census: every documented row has a code source, and the table has
 *      exactly as many rows as this file grades (a row added to the page with
 *      no source here, or the reverse, is a failure)
 *   D2 every row's CODE pattern still matches the file it cites, and the cited
 *      VALUE still appears on that row of the page
 *   D3 a documented value that changed without the code fails (doc mutated)
 *   D4 a code value that changed without the page fails (source mutated)
 *   D5 the runtime agrees with the page for the values a caller can read:
 *      whole-number defaults that a probe returns exactly
 *
 * D3 and D4 are the acceptance's second item ("a changed default without a doc
 * update fails the test"). They are proved by running the SAME checker over a
 * mutated copy, so the pin grades the checker, not a second implementation.
 *
 * Run: node tests/security-defaults.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'security', 'defaults.md');

// One row per documented default. `value` must appear on the page's row for
// `id`; `code` names every source line that produces it.
const ROWS = [
    { id: 'sandbox.canRead', value: 'true', code: [{ file: 'lib/sandbox.js', re: /canRead: true,\s+\/\/ sandbox read files/ }] },
    { id: 'sandbox.canWrite', value: 'false', code: [{ file: 'lib/sandbox.js', re: /canWrite: false,\s+\/\/ write files - DENY by default/ }] },
    { id: 'sandbox.canNetwork', value: 'false', code: [{ file: 'lib/sandbox.js', re: /canNetwork: false,\s+\/\/ fetch\(\) to external APIs - DENY by default/ }] },
    { id: 'sandbox.canExec', value: 'false', code: [{ file: 'lib/sandbox.js', re: /canExec: false,\s+\/\/ shell exec - DENY by default/ }] },
    { id: 'sandbox.canSpawn', value: 'false', code: [{ file: 'lib/sandbox.js', re: /canSpawn: false,\s+\/\/ create sub-agents - DENY by default/ }] },
    { id: 'gate.unconfigured', value: 'allow with a one-time advisory', code: [{ file: 'lib/gate.js', re: /untouched default stub -> allow with ONE-TIME warning/ }] },
    { id: 'mcp.bind', value: '127.0.0.1', code: [{ file: 'lib/config.js', re: /function mcpBindAddress\(\) \{ return process\.env\.VANT_MCP_BIND \|\| '127\.0\.0\.1'; \}/ }] },
    { id: 'mcp.requireKey', value: 'false', code: [{ file: 'lib/config.js', re: /\{ env: 'VANT_MCP_REQUIRE_KEY', key: 'mcp\.requireKey', type: 'bool', fallback: false/ }] },
    { id: 'server.bind', value: '127.0.0.1', code: [{ file: 'lib/config.js', re: /function serverBind\(\) \{ return process\.env\.VANT_SERVER_BIND \|\| '127\.0\.0\.1'; \}/ }] },
    { id: 'server.authRequired', value: 'false', code: [{ file: 'lib/config.js', re: /\{ env: 'VANT_SERVER_AUTH_REQUIRED', key: 'server\.authRequired', type: 'bool', fallback: false/ }] },
    { id: 'server.plaintext', value: 'loopback only', code: [{ file: 'lib/server.js', re: /plaintext HTTP is only allowed on a loopback bind/ }] },
    { id: 'webhook.bind', value: '127.0.0.1', code: [{ file: 'lib/config.js', re: /function webhookBind\(\) \{ return process\.env\.VANT_WEBHOOK_BIND \|\| '127\.0\.0\.1'; \}/ }] },
    { id: 'health.bind', value: '127.0.0.1', code: [{ file: 'lib/health.js', re: /process\.env\.VANT_HEALTH_BIND \|\| '127\.0\.0\.1'/ }] },
    { id: 'sidecar.host', value: '127.0.0.1', code: [{ file: 'lib/sidecar.js', re: /process\.env\.VANT_SIDECAR_HOST \|\| '127\.0\.0\.1'/ }] },
    { id: 'guests.role', value: 'human', code: [{ file: 'lib/guests.js', re: /hasOwnProperty\.call\(ROLE_CAPS, opts\.role\) && Array\.isArray\(ROLE_CAPS\[opts\.role\]\) \? opts\.role : 'human'/ }] },
    { id: 'guests.trustLevel', value: 'medium', code: [{ file: 'lib/guests.js', re: /TRUST_LEVELS\.includes\(opts\.trustLevel\) \? opts\.trustLevel : 'medium'/ }] },
    { id: 'guests.writeBudget', value: '60 writes per 60 s', code: [{ file: 'lib/guests.js', re: /POLICY_DEFAULTS = \{ ratePerMin: 60, maxResponseBytes: 262144 \}/ }] },
    { id: 'guests.responseCap', value: '262144 bytes', code: [{ file: 'lib/guests.js', re: /POLICY_DEFAULTS = \{ ratePerMin: 60, maxResponseBytes: 262144 \}/ }] },
    { id: 'guests.readBudget', value: '120 reads per 60 s', code: [{ file: 'lib/guests.js', re: /const READ_BUDGET_DEFAULT = 120;/ }] },
    { id: 'escrow.approvalRequired', value: 'delete, admin, write:critical, traveler *', code: [{ file: 'lib/escrow.js', re: /approvalRequired: options\.approvalRequired \|\| \['delete', 'admin', 'write:critical', 'traveler \*'\]/ }] },
    { id: 'escrow.approvalTtl', value: '300000 ms', code: [{ file: 'lib/escrow.js', re: /approvalTtlMs: options\.approvalTtlMs !== undefined \? options\.approvalTtlMs : 300000/ }] },
    { id: 'network.allowlist', value: 'empty', code: [{ file: 'lib/network.js', re: /allowedDomains: config\.get\('network\.allowedDomains'\) \|\| \[\]/ }] },
    { id: 'network.blockExternal', value: 'false', code: [{ file: 'lib/network.js', re: /blockExternal: config\.get\('network\.blockExternal'\) === true/ }] },
    { id: 'vaf.maxStringLength', value: '100000', code: [{ file: 'lib/vaf.js', re: /MAX_STRING_LENGTH: _getConfig\(\) \? parseInt\(_getConfig\(\)\.get\('MAX_STRING_LENGTH'\) \|\| '100000'\) : 100000/ }] },
    { id: 'vaf.maxDepth', value: '5', code: [{ file: 'lib/vaf.js', re: /MAX_DEPTH: _getConfig\(\) \? parseInt\(_getConfig\(\)\.get\('MAX_DEPTH'\) \|\| '5'\) : 5/ }] },
    { id: 'vaf.pathTraversal', value: 'blocked', code: [{ file: 'lib/vaf.js', re: /BLOCK_PATH_TRAVERSAL: _getConfig\(\) \? _getConfig\(\)\.get\('BLOCK_PATH_TRAVERSAL'\) !== 'false' : true/ }] },
    { id: 'clock.skewBudget', value: '5000 ms', code: [{ file: 'lib/clock.js', re: /const SKEW_BUDGET_MS = 5000;/ }] },
    { id: 'brainLock.ttl', value: '3600000 ms', code: [{ file: 'lib/brain-lock.js', re: /const DEFAULT_TIMEOUT_MS = 3600000; \/\/ 1 hour/ }] },
    {
        id: 'lock.staleWindow', value: '5000 ms plus 2000 ms grace',
        code: [
            { file: 'lib/lock.js', re: /const DEFAULT_STALE_MS = 5000;/ },
            { file: 'lib/lock.js', re: /const DEFAULT_GRACE_MS = 2000;/ }
        ]
    },
    {
        id: 'installLock.window', value: '300000 ms stale, 30000 ms heartbeat',
        code: [
            { file: 'lib/install-lock.js', re: /const DEFAULT_STALE_MS = 5 \* 60 \* 1000;/ },
            { file: 'lib/install-lock.js', re: /const HEARTBEAT_MS = 30 \* 1000;/ }
        ]
    },
    { id: 'msg.encrypted', value: 'on', code: [{ file: 'lib/config.js', re: /encrypted: process\.env\.VANT_MSG_ENCRYPTED !== 'false', \/\/ Default: true/ }] },
    { id: 'agents.maxAgents', value: '10', code: [{ file: 'lib/config.js', re: /\{ env: 'VANT_AGENTS_MAX', key: 'agents\.maxAgents', type: 'number', fallback: 10/ }] },
    { id: 'audit.ledgerCap', value: '10000', code: [{ file: 'lib/audit.js', re: /const LEDGER_MAX_ENTRIES = 10000;/ }] },
    { id: 'audit.archiveFiles', value: '24', code: [{ file: 'lib/audit.js', re: /const ARCHIVE_MAX_FILES = 24;/ }] },
    { id: 'audit.archiveBytes', value: '67108864 bytes (64 MiB)', code: [{ file: 'lib/audit.js', re: /const ARCHIVE_MAX_BYTES = 64 \* 1024 \* 1024;/ }] }
];

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}
function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

/** The page's table rows, keyed by the backticked id in the first column. */
function docRows(text) {
    const rows = new Map();
    const order = [];
    for (const line of String(text).split('\n')) {
        const m = line.match(/^\|\s*`([A-Za-z0-9_.]+)`\s*\|/);
        if (!m) continue;
        rows.set(m[1], line);
        order.push(m[1]);
    }
    return { rows, order };
}

/**
 * The whole check, as a function so a mutated copy can be graded.
 * @returns {string[]} problems, empty when the page and the code agree
 */
function checkRows(rows, docText, readSrc) {
    const problems = [];
    const doc = docRows(docText);
    for (const row of rows) {
        const line = doc.rows.get(row.id);
        if (!line) {
            problems.push(row.id + ': documented row missing');
            continue;
        }
        if (!line.includes(row.value)) {
            problems.push(row.id + ': page does not state the value "' + row.value + '"');
        }
        for (const src of row.code) {
            let text = '';
            try {
                text = readSrc(src.file);
            } catch (e) {
                problems.push(row.id + ': source unreadable: ' + src.file + ' (' + e.message + ')');
                continue;
            }
            if (!src.re.test(text)) {
                problems.push(row.id + ': ' + src.file + ' no longer matches ' + src.re);
            }
        }
    }
    for (const id of doc.order) {
        if (!rows.some((r) => r.id === id)) {
            problems.push(id + ': page row has no code source in this suite');
        }
    }
    if (doc.order.length !== rows.length) {
        problems.push('census: page has ' + doc.order.length + ' rows, the suite grades ' + rows.length);
    }
    const seen = new Set();
    for (const row of rows) {
        if (seen.has(row.id)) problems.push(row.id + ': graded twice');
        seen.add(row.id);
    }
    return problems;
}

function readSrc(file) {
    return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

console.log('\n🔒 SECURE DEFAULTS CENSUS (#687)\n');

const docText = fs.readFileSync(DOC, 'utf8');

test('D1 the census: every documented row has a code source, and the counts agree', () => {
    const problems = checkRows(ROWS, docText, readSrc);
    assert(problems.length === 0, problems.join('; '));
    assert(ROWS.length >= 30, 'the census must cover the real default surface, got ' + ROWS.length + ' rows');
});

test('D2 every row cites a source line that still produces its value', () => {
    // D1 already fails on any mismatch; this is the named half, so a source
    // that moved is reported as a source problem rather than a page problem.
    for (const row of ROWS) {
        for (const src of row.code) {
            assert(src.re.test(readSrc(src.file)), row.id + ': ' + src.file + ' does not match ' + src.re);
        }
    }
});

test('D3 a page value changed without the code fails the check', () => {
    const mutated = docText.replace('`60 writes per 60 s`', '`600 writes per 60 s`');
    assert(mutated !== docText, 'the mutation did not apply to the page');
    const problems = checkRows(ROWS, mutated, readSrc);
    assert(problems.some((p) => p.startsWith('guests.writeBudget: page does not state')),
        'a changed page value was accepted: ' + JSON.stringify(problems));
});

test('D4 a code value changed without the page fails the check', () => {
    const broken = (file) => (file === 'lib/sandbox.js'
        ? readSrc(file).split('canWrite: false,').join('canWrite: true,')
        : readSrc(file));
    assert(broken('lib/sandbox.js').includes('canWrite: true,'), 'the source mutation did not apply');
    const problems = checkRows(ROWS, docText, broken);
    assert(problems.some((p) => p.startsWith('sandbox.canWrite: lib/sandbox.js no longer matches')),
        'a changed code value was accepted: ' + JSON.stringify(problems));
});

test('D5 the runtime agrees with the page for the readable whole-number defaults', () => {
    const withCleanEnv = (vars, fn) => {
        const saved = {};
        for (const v of vars) { saved[v] = process.env[v]; delete process.env[v]; }
        try { return fn(); } finally {
            for (const v of vars) { if (saved[v] === undefined) delete process.env[v]; else process.env[v] = saved[v]; }
        }
    };
    const env = ['VANT_MCP_BIND', 'VANT_SERVER_BIND', 'VANT_WEBHOOK_BIND'];
    const bind = withCleanEnv(env, () => {
        const config = require('../lib/config');
        return [config.mcpBindAddress(), config.serverBind(), config.webhookBind()];
    });
    assert(bind.every((b) => b === '127.0.0.1'), 'a default bind is no longer loopback: ' + JSON.stringify(bind));

    const guest = withCleanEnv(['VANT_GUESTS_WRITE_BUDGET', 'VANT_GUESTS_MAX_RESPONSE_BYTES'], () => require('../lib/guests').policy({}));
    assert(guest.ratePerMin === 60, 'guest write budget is ' + guest.ratePerMin);
    assert(guest.maxResponseBytes === 262144, 'guest response cap is ' + guest.maxResponseBytes);

    assert(require('../lib/clock').SKEW_BUDGET_MS === 5000, 'clock skew budget moved');
    assert(require('../lib/brain-lock').DEFAULT_TIMEOUT_MS === 3600000, 'brain lock TTL moved');

    const lock = require('../lib/lock');
    assert(lock.DEFAULT_STALE_MS === 5000 && lock.DEFAULT_GRACE_MS === 2000,
        'lock window is ' + lock.DEFAULT_STALE_MS + '+' + lock.DEFAULT_GRACE_MS);
    const installLock = require('../lib/install-lock');
    assert(installLock.DEFAULT_STALE_MS === 300000 && installLock.HEARTBEAT_MS === 30000, 'install lock window moved');

    const audit = require('../lib/audit');
    assert(audit.LEDGER_MAX_ENTRIES === 10000, 'ledger cap is ' + audit.LEDGER_MAX_ENTRIES);
    assert(audit.ARCHIVE_MAX_FILES === 24 && audit.ARCHIVE_MAX_BYTES === 67108864, 'archive ceiling moved');

    const sandbox = require('../lib/sandbox');
    assert(sandbox.defaultSandbox.can('canWrite') === false && sandbox.defaultSandbox.can('canNetwork') === false,
        'the untouched sandbox allows a write or the network');
});

console.log(`\n=== secure defaults census: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
