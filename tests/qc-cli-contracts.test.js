#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-qc-cli-contracts');

/**
 * Rook QC issue family 168–171 — CLI contract pins (QC pass 206)
 *
 * Each pin drives the REAL CLI (fresh process, execFileSync — the same
 * interface an operator uses), asserting the exact drift each GitHub issue
 * reported is gone:  #168 sync --status, #169 config list, #170 msg verbs,
 * #171 encrypt verify.
 *
 * Run: node tests/qc-cli-contracts.test.js
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        fn();
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

function cli(bin, args, opts = {}) {
    // execFileSync THROWS on nonzero exit (that throwing IS the exit-status
    // assertion for pins that require failure).
    return execFileSync('node', [path.join(ROOT, 'bin', bin), ...args], {
        encoding: 'utf8', timeout: 60000, ...opts
    });
}

console.log('\n🧷 QC CLI CONTRACT PINS (issues 168–171)\n');

// ---- #171: encrypt verify ----------------------------------------------
test('#171 encrypt verify accepts a hash of the same data (was always Invalid)', () => {
    const h = cli('encrypt.js', ['hash', 'qc-171-data']).trim().split('\n').pop().split(' ')[0];
    if (!/^[0-9a-f]+:[0-9a-f]+/.test(h)) throw new Error('hash layout unexpected: ' + h.slice(0, 40));
    const out = cli('encrypt.js', ['verify', h, 'qc-171-data']);
    if (!out.includes('Valid')) throw new Error('verify rejected own hash: ' + out);
});

test('#171 encrypt verify rejects wrong data AND exits nonzero', () => {
    const h = cli('encrypt.js', ['hash', 'qc-171-data']).trim().split('\n').pop().split(' ')[0];
    try {
        const out = cli('encrypt.js', ['verify', h, 'imposter-data']);
        throw new Error('verify ACCEPTED wrong data (should exit 1): ' + out);
    } catch (e) {
        // execFileSync throws Error with status for the real failure...
        if (e.status === 1) return; // correct: refused + nonzero
        // ...and rethrows OUR synthetic error for the accept case
        if (/should exit 1/.test(e.message)) throw e;
        throw new Error('unexpected failure shape: ' + e.message);
    }
});

// ---- #169: config list --------------------------------------------------
test('#169 config list never prints [object Object]', () => {
    const out = cli('config.js', ['list']);
    if (out.includes('[object Object]')) throw new Error('list still prints [object Object]');
    if (!/\w+=[^=]/.test(out)) throw new Error('list lost key=value shape entirely');
});

test('#169 config list flattens nested keys one level (section.key=value)', () => {
    const out = cli('config.js', ['list']);
    if (!out.includes('github.repo=')) throw new Error('nested keys not flattened (github.repo missing)');
});

// (round-2 audit) config list/get used to echo secret values in cleartext
// while `config list env` masked the same values. A live token on screen is
// a disclosure (scrollback, shared terminal, CI log). Both now mask.
test('#169/round2 config list + get mask secret values (no cleartext token)', () => {
    const SECRET = 'qc-round2-secret-9f3a7c';
    const env = Object.assign({}, process.env, { VANT_MCP_API_KEY: SECRET });
    const list = cli('config.js', ['list'], { env });
    if (list.includes(SECRET)) throw new Error('config list printed the raw secret');
    if (!/mcp\.apiKey=\S*\*\*\*\*/.test(list)) throw new Error('secret key not masked in list: ' + list);
    const got = cli('config.js', ['get', 'mcp.apiKey'], { env });
    if (got.includes(SECRET)) throw new Error('config get printed the raw secret');
    if (!/\*\*\*\*/.test(got)) throw new Error('config get did not mask the secret: ' + got);
});

// ---- #170: msg verbs ----------------------------------------------------
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({ canRead: true, canWrite: true });

test('#170 msg send actually delivers (list shows the conversation)', () => {
    const dest = 'qc-17x-' + Date.now().toString(36);
    const out = cli('msg.js', ['send', dest, 'qc pin message']);
    if (!/Sent to/.test(out)) throw new Error('send did not confirm delivery: ' + out);
    const listing = cli('msg.js', ['list']);
    if (!listing.includes(dest)) throw new Error('sent message invisible in fresh-process list: ' + listing.slice(0, 200));
});

test('#170 msg read finds a sent message by id across the fresh process', () => {
    // Send via the CLI (the send verb echoes the message id), then read by
    // that id through a fresh CLI process.
    const dest = 'qc-readback-' + Date.now().toString(36);
    const sentOut = cli('msg.js', ['send', dest, 'readback body']);
    const mid = (sentOut.match(/message (msg_\S+)/) || [])[1];
    if (!mid) throw new Error('send output lost the message id: ' + sentOut);
    const readOut = cli('msg.js', ['read', mid]);
    if (!readOut.includes('readback body')) throw new Error('read lost the body: ' + readOut);
});

test('#170 msg channels/unread never crash on null info() (clean counts)', () => {
    const ch = cli('msg.js', ['channels']);
    if (!/^Channels: \d+/.test(ch.trim())) throw new Error('channels output shape: ' + ch.slice(0, 80));
    const un = cli('msg.js', ['unread']);
    if (!/^Unread: \d+/.test(un.trim())) throw new Error('unread output shape: ' + un.slice(0, 80));
});

test('#170 channels persist — fresh process sees a sent channel message', () => {
    // write a channel through the lib, then count channels via the CLI
    execFileSync('node', ['-e', `require('./lib/sandbox').defaultSandbox.setCapabilities({canRead:true,canWrite:true});
        const msg = require('./lib/msg'); msg.send('qc-ch-' + process.env.QC_TAG, { from: 'cli', text: 'x' });`],
        { encoding: 'utf8', timeout: 60000, env: { ...process.env, QC_TAG: String(Date.now()) } });
    const ch = cli('msg.js', ['channels']);
    const n = Number((ch.match(/Channels: (\d+)/) || [])[1]);
    if (!(n >= 1)) throw new Error('fresh process sees 0 channels (channels still volatile): ' + ch);
});

// ---- #168: sync --status ------------------------------------------------
test('#168 sync --status prints real git status (was "status: not found")', () => {
    const out = cli('sync.js', ['--status']);
    if (/not found|Command failed/.test(out)) throw new Error('status output still shell-garbage: ' + out.slice(0, 120));
    // (ci fix, pass 243d) Actions checks out a PR at a MERGE ref — git says
    // "HEAD detached at pull/198/merge", not "On branch". Accept every
    // truthful branch-state rendering; shell garbage still fails.
    if (!out.includes('On branch') && !out.includes('nothing to commit')
        && !out.includes('HEAD detached at') && !out.includes('Not currently on any branch')) {
        throw new Error('status did not print git output: ' + out.slice(0, 120));
    }
});

// (0.8.6 memo §7 residual) On a non-git tree the door reported
// "git status failed: Command failed: git status" — the one condition that is
// not a git failure named as one, and the real diagnosis (git's own `fatal:
// not a git repository`) discarded with the first line. It must name the
// condition, keep exit 1, and leave a genuine git error on the old shape.
test('#168/§7 sync --status on a non-git tree names the condition (not "git status failed")', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-sync-nongit-'));
    let res;
    try {
        res = execFileSync('node', [path.join(ROOT, 'bin', 'sync.js'), '--status'], {
            cwd: dir, encoding: 'utf8', timeout: 60000
        });
    } catch (e) {
        const out = String(e.stdout || '') + String(e.stderr || '');
        if (e.status !== 1) throw new Error('expected exit 1, got ' + e.status + ': ' + out.slice(0, 200));
        if (!/not a git repository/i.test(out)) throw new Error('did not name the condition: ' + out.slice(0, 200));
        if (/git status failed/i.test(out)) throw new Error('still reports it as a generic git failure: ' + out.slice(0, 200));
        return;
    }
    throw new Error('non-git tree exited 0 instead of refusing: ' + String(res).slice(0, 200));
});

// ---- #190 EW8: truth-in-help (auth posture named on every door) ----------
test('#190 EW8 root help names the auth posture of every network door', () => {
    const out = cli('vant.js', ['help']);
    if (!out.includes('Security posture')) throw new Error('root help lost the EW8 posture block');
    for (const key of ['server', 'mcp', 'loopback']) {
        if (!new RegExp(key).test(out)) throw new Error(`posture block missing "${key}"`);
    }
    if (!out.includes('VANT_AUTH_KEY')) throw new Error('posture block missing canonical VANT_AUTH_KEY');
    if (/VANT_SERVER_AUTH_REQUIRED for VANT_API_KEY/.test(out)) {
        throw new Error('posture block still names VANT_API_KEY as the active key');
    }
});

test('#190 EW8 server help names VANT_SERVER_AUTH_REQUIRED + VANT_AUTH_KEY', () => {
    const out = cli('vant.js', ['server', '--help']);
    if (!out.includes('VANT_SERVER_AUTH_REQUIRED')) throw new Error('server help does not name VANT_SERVER_AUTH_REQUIRED');
    if (!out.includes('VANT_AUTH_KEY')) throw new Error('server help does not name canonical VANT_AUTH_KEY');
    if (!out.includes('VANT_API_KEY')) throw new Error('server help does not note deprecated VANT_API_KEY alias');
    if (!out.includes('VANT_MCP_API_KEY')) throw new Error('server help does not note deprecated VANT_MCP_API_KEY alias');
    if (!out.includes('VANT_SERVER_CORS_ORIGINS')) throw new Error('server help does not name VANT_SERVER_CORS_ORIGINS');
    if (!out.includes('x-api-key')) throw new Error('server help does not name the x-api-key header');
    if (!out.includes('GET /tools')) throw new Error('server help does not describe GET /tools');
    if (/VANT_API_KEY=mykey/.test(out)) throw new Error('server help example still sets deprecated VANT_API_KEY');
});

test('#190 EW8 mcp help names the requireKey config, canonical key, + header shape', () => {
    const out = cli('mcp.js', ['--help']);
    if (!out.includes('mcp.requireKey')) throw new Error('mcp help does not name mcp.requireKey');
    if (!out.includes('VANT_AUTH_KEY')) throw new Error('mcp help does not name canonical VANT_AUTH_KEY');
    if (!out.includes('VANT_API_KEY')) throw new Error('mcp help does not note deprecated VANT_API_KEY alias');
    if (!out.includes('VANT_MCP_API_KEY')) throw new Error('mcp help does not note deprecated VANT_MCP_API_KEY alias');
    if (!out.includes('VANT_MCP_BIND')) throw new Error('mcp help does not name VANT_MCP_BIND');
    if (!out.includes('VANT_TOOL_TIER')) throw new Error('mcp help does not name VANT_TOOL_TIER');
    if (!out.includes('X-API-Key')) throw new Error('mcp help does not show the header shape');
    if (!/read one legacy\s+JSON or YAML request and exit/i.test(out)) throw new Error('mcp help does not describe one-shot stdio');
    if (!out.includes('/mcp/exec') || !out.includes('/mcp/events')) {
        throw new Error('mcp help does not name the exec and events endpoints');
    }
});

// ---- T1037 follow-up: a RESTORE must preserve the MODE -----------------
// `vant qc` writes round-trips into the brain it resolves and restores the
// config bytes afterwards. The restore went through atomicWriteFile with no
// mode, so a 0600 secret-bearing config.json came back 0644 - the battery
// silently DOWNGRADED a credential file, and the advisories that warned about
// it were the battery's own restore (re-running it kept the warning alive).
test('qc restore keeps a 0600 config.json at 0600', () => {
    const brain = require('../lib/state-store').currentBrain();
    const info = require('../lib/brain').resolveBrainPath(brain);
    const file = path.join(info.path, 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    fs.writeFileSync(file, JSON.stringify({ qcProbe: { secret: 'pin' } }, null, 2), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    try {
        try { cli('qc.js', [], { timeout: 120000 }); } catch (e) { /* qc exits nonzero on findings */ }
        const mode = fs.statSync(file).mode & 0o777;
        if (mode !== 0o600) throw new Error(`config.json came back 0${mode.toString(8)} (was 0600)`);
    } finally {
        if (before === null) { try { fs.unlinkSync(file); } catch (e) { /* absent */ } }
        else fs.writeFileSync(file, before);
    }
});

// (T1046) `vant qc` is the first-user battery, and the published artifact
// (npm-installed `vant-os`) is NOT a git checkout: the git-backed `sync
// --status` check can never run there, and counting it as a failure made the
// battery report "1 failed" on every such install. A check that cannot run is
// a SKIP with a named reason - counted, printed, and never silently a pass.
test('qc: a non-git install SKIPS the sync check with a reason instead of failing', () => {
    const os = require('os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-nogit-'));
    try {
        for (const link of ['bin', 'lib', 'models', 'node_modules']) {
            fs.symlinkSync(path.join(ROOT, link), path.join(tmp, link), 'dir');
        }
        for (const f of ['package.json', 'config.example.ini']) {
            fs.symlinkSync(path.join(ROOT, f), path.join(tmp, f));
        }
        // No .git in tmp: that is the npm-install posture.
        // spawnSync: the JSON summary is the assertion, and the exit code is
        // asserted separately (a non-git install must exit 0 - no failure).
        // --preserve-symlinks: without it node resolves `bin/qc.js` to the real
        // checkout, ROOT points back at the git tree, and the fixture would
        // grade the wrong install (it did, on the first attempt).
        const r = spawnSync('node', ['--preserve-symlinks', '--preserve-symlinks-main',
            path.join(tmp, 'bin', 'qc.js'), '--json'],
        { encoding: 'utf8', timeout: 180000, cwd: tmp, env: { ...process.env, VANT_BRAIN: '' } });
        const out = r.stdout || '';
        const summary = JSON.parse(out.slice(out.indexOf('{')));
        if (r.status !== 0) throw new Error('a non-git install exited ' + r.status + ': ' + String(r.stderr).slice(-200));
        if (summary.failed !== 0) throw new Error('a non-git install failed the battery: ' + JSON.stringify(summary.failures));
        if (summary.skipped !== 1) throw new Error('expected exactly one skip, got ' + summary.skipped);
        if (!/git/i.test(summary.skips[0].reason)) throw new Error('the skip reason does not name git: ' + summary.skips[0].reason);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('qc: a real checkout still RUNS the sync check (the skip does not mask it)', () => {
    // The battery may legitimately FAIL a check on a scratch brain; only the
    // skip lane is under test here, so the exit code is not asserted.
    const r = spawnSync('node', [path.join(ROOT, 'bin', 'qc.js'), '--json'],
        { encoding: 'utf8', timeout: 180000, cwd: ROOT });
    const out = r.stdout || '';
    const summary = JSON.parse(out.slice(out.indexOf('{')));
    const skippedSync = (summary.skips || []).some((k) => /sync --status/.test(k.name));
    if (skippedSync) throw new Error('a git checkout skipped the sync check: ' + JSON.stringify(summary.skips));
});

console.log(`\n=== QC CLI contract pins: ${results.passed} passed, ${results.failed} failed ===\n`);
process.exit(results.failed > 0 ? 1 : 0);
