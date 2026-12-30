const _args = process.argv.slice(2);
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const _usage = 'Usage: vant build-test';
const _hint = 'Run `vant build-test --help` for usage.';
if (_args.includes('-h') || _args.includes('--help') || _args[0] === 'help') {
    console.log(`
Vant Build Test - build verification

Usage:
  vant build-test

Runs local build checks: template files, public model, and core lib modules.
Exits 0 when every check passes, 1 otherwise.

Options:
  -h, --help   Show this help
`);
    process.exit(0);
}
rejectUnknownFlags(_args, [], _usage, _hint);
if (_args.length > 0) refuseUsage('Unexpected argument: ' + _args[0], _usage, _hint);

const version = require('../lib/version');
/**
 * Vant Build Test
 * Validates all scripts can load without errors
 *
 * CWD-INDEPENDENT (pass 18 bin sweep): file checks resolve from this
 * script's location, not the caller's cwd, so `vant build-test` returns
 * the same verdict from any directory. Previously config.example.ini and
 * .env.example were checked cwd-relative and false-failed in fresh dirs.
 */

const { execSync } = require('child_process');
const fs = require('fs');

// Lazy-load sandbox
let _sandbox = null;
function _getSandbox() {
    // was './lib/sandbox' - broken relative require that silently never loaded
    if (!_sandbox) { try { _sandbox = require("../lib/sandbox"); } catch (e) {} }
    return _sandbox;
}
// A fresh sandbox is allow-with-warning and an explicitly locked-down one
// is enforced - the same policy lib/gate.js applies to every lib write. The
// old inline probe read the STATIC verdict (canWrite is false by default),
// so every write CLI crashed with an uncaught "Write required" on a default
// install (bin/succession.js and bin/snapshot.js already special-cased it).
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'build-test-cli' }); }
const path = require('path');

// Repo root = parent of bin/ (all template file checks anchor here)
const ROOT = path.resolve(__dirname, '..');

const TESTS = [];

function test(name, fn) {
    TESTS.push({ name, fn });
}

// Test: Config example exists
test('config.example.ini exists', () => {
    if (!fs.existsSync(path.join(ROOT, 'config.example.ini'))) {
        throw new Error('config.example.ini not found');
    }
});

// Test: Env example exists
test('.env.example exists', () => {
    if (!fs.existsSync(path.join(ROOT, '.env.example'))) {
        throw new Error('.env.example not found');
    }
});

// Test: Public model exists for fresh installs (template)
const config = require('../lib/config');
const publicDir = config.publicPath();
const identityMd = path.join(publicDir, 'identity.md');
const identityTxt = path.join(publicDir, 'identity.txt');
test('public model exists', () => {
    if (!fs.existsSync(identityMd) && !fs.existsSync(identityTxt)) {
        throw new Error('identity.md or identity.txt not found in public model');
    }
});

// Test: run.js can start
test('run.js starts without error', () => {
    // A LITERAL specifier, never a computed path (vant#814): the authority
    // scan reads `require('../run.js')` and can prove the target, while a
    // `require(runPath)` built at runtime is unreadable to any static check.
    // The existsSync guard keeps the public-release shape (run.js is absent).
    if (fs.existsSync(path.join(__dirname, '..', 'run.js'))) {
        require('../run.js');
    } else {
        // run.js not in public release - this is expected
    }
});

// Test: health.js runs
test('health.js runs', () => {
    // require('./health') runs the whole health CLI in THIS process: it prints
    // its report and sets process.exitCode on a failing check. The test only
    // caught a throw, so the summary below still read "0 failed" while the
    // process exited 1 - two verdicts that disagreed, with nothing naming the
    // failing check. The exit-code change is the failure.
    const before = process.exitCode || 0;
    require('./health');
    const after = process.exitCode || 0;
    if (after !== before && after !== 0) {
        throw new Error('health reported a failing check (exit ' + after + ') - see the report above');
    }
});

// Test: load.js runs
test('load.js runs', () => {
    require('./load');
});

// Test: qos.js works (consolidated rate-limit + circuit-breaker + bulkhead)
test('qos.js works', () => {
    const { QoS } = require('../lib/qos');
    const qos = new QoS();
    if (typeof qos.check !== 'function') {
        throw new Error('qos.js missing check()');
    }
    if (typeof qos.getLayerStatus !== 'function') {
        throw new Error('qos.js missing getLayerStatus()');
    }
    const key = 'test-key-' + Date.now();
    qos.reset(key);
    const allowed = qos.check(key, 'read');
    if (!allowed) {
        throw new Error('QoS check blocked first request');
    }
});

// Test: audit.js works (audit is Vant's logger)
test('audit.js works', () => {
    const logger = require('../lib/audit');
    logger.info('Test log', { test: true });
});

// Test: error.js works
test('error.js works', () => {
    const errors = require('../lib/error');
    if (typeof errors.VantError !== 'function') {
        throw new Error('error.js missing vantError()');
    }
});

// Test: stego.js works
test('stego.js works', () => {
    const stego = require('../lib/stego');
    if (typeof stego.encode !== 'function') {
        throw new Error('stego.js missing encode()');
    }
});

// Test: branch.js loads
test('branch.js loads', () => {
    const branch = require('../lib/branch');
});

// Test: brain-lock.js loads
test('brain-lock.js loads', () => {
    const lock = require('../lib/brain-lock');
});

// Test: resolution.js loads
test('resolution.js loads', () => {
    const res = require('../lib/resolution');
    if (typeof res.resolve !== 'function') {
        throw new Error('resolution.js missing resolve()');
    }
});

// Test: example configs exist
test('example configs exist', () => {
    const configs = ['config.example.ini', '.env.example'];
    configs.forEach(c => {
        if (!fs.existsSync(path.join(ROOT, c))) {
            throw new Error(`${c} not found`);
        }
    });
});

// Test: vaf.js loads and works
test('vaf.js works', () => {
    const vaf = require('../lib/vaf');
    // Check key functions exist
    if (typeof vaf.check !== 'function') {
        throw new Error('vaf.js missing check()');
    }
    if (typeof vaf.checkPathTraversal !== 'function') {
        throw new Error('vaf.js missing checkPathTraversal()');
    }
    // Test blocking
    const blocked = vaf.checkPathTraversal('../etc/passwd');
    if (!blocked.blocked) {
        throw new Error('Path traversal not blocked');
    }
});

// Run tests
let passed = 0;
let failed = 0;

_checkRead();
console.log('╔═══════════════════════════════════════╗');
console.log('║       Vant Build Test v' + version + '         ║');
console.log('╚═══════════════════════════════════════╝');

for (const t of TESTS) {
    try {
        t.fn();
        console.log(`✓ ${t.name}`);
        passed++;
    } catch (e) {
        console.log(`✗ ${t.name}: ${e.message}`);
        failed++;
    }
}

console.log('\n═══════════════════════════════════════');
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('═══════════════════════════════════════');

if (failed > 0) {
    process.exit(1);
}
