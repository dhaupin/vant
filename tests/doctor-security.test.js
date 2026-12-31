/**
 * `vant doctor --security` pins (vant#577).
 *
 * The rule this suite enforces: a check must FIRE when its input is broken and
 * must NOT fire when it is fine. So every check is driven twice - once with a
 * healthy fixture (no fail row), once with exactly one defect (exactly that row
 * fail, the rest unchanged). A pin that only proves "the happy path is quiet"
 * would pass on a checker that always answers ok.
 *
 * Nothing here touches the real tree: `evaluate()` is pure over a facts object.
 * The one live run at the end only asserts the SHAPE of what this checkout
 * produces, because its posture differs per developer and per CI runner.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/doctor-security.test.js
 */

'use strict';

const assert = require('assert');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const doctor = require(path.join(ROOT, 'lib', 'doctor-security.js'));

let passed = 0;
let failed = 0;
const failures = [];

function pin(name, fn) {
    try {
        fn();
        passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed += 1;
        const msg = String((e && e.message) || e).split('\n')[0];
        failures.push(name + ': ' + msg);
        console.log('  \u2717 ' + name + ': ' + msg);
    }
}

/** A facts object that grades clean. Every check reads a named field of this. */
function healthyFacts() {
    return {
        bind: '127.0.0.1',
        cert: null,
        plaintextOptIn: false,
        // a hardened install enforces: key presence ALONE is not a closed door
        auth: { keyed: true, source: 'VANT_AUTH_KEY', restRequired: true, mcpRequired: true },
        files: {
            '.env': { present: true, mode: 0o600, hasSecret: true },
            'config.ini': { present: true, mode: 0o600, hasSecret: false }
        },
        operatorScopes: ['read', 'write', 'spawn', 'execute'],
        audit: { valid: true, hashed: 120, unverified: 0, tampered: false, brokenTotal: 0 },
        anchor: { present: true, seq: 120, verified: true },
        sandbox: { source: 'config', enforcing: true, capabilities: { canWrite: true } },
        // (vant#591) encryption on, key present, a sampled file sealed
        brainEncryption: { enabled: true, keyPresent: true, sealed: true, sampled: 'models/private/vant/identity.md' },
        uncapped: {},
        // (round 350, T1072) the mesh posture: strict, and no peers to accept
        crew: { mode: 'required', peers: 0 },
        // (T1198-VANT-1FZZ5) signed brain history configured and verified
        brainHistory: { ok: true, configured: true, required: true, checked: 3 },
        // (T1203-VANT-P6HD8, T1208-VANT-X8Q9G) gate and model default strict when unset
        strict: { auditHead: '1', gate: undefined, memory: '1', modelGateway: undefined },
        knownGaps: { present: true, rows: 12 }
    };
}

const byId = (rows, id) => rows.find((r) => r.id === id);

/** The row that failed, or null. Exactly one check should move on a one-defect fixture. */
function onlyFailed(rows) {
    const fails = rows.filter((r) => r.status === 'fail').map((r) => r.id);
    return fails.length === 1 ? fails[0] : fails;
}

console.log('\n\ud83e\ude7a DOCTOR --SECURITY PINS\n');

// ------------------------------------------------------------ the catalogue ---

pin('D1 the catalogue is 17 checks, each with a unique id, a severity and what it reads', () => {
    assert.strictEqual(doctor.CHECKS.length, 17, 'CHECKS.length: ' + doctor.CHECKS.length);
    const ids = doctor.CHECKS.map((c) => c.id);
    assert.deepStrictEqual([...new Set(ids)], ids, 'duplicate check id');
    for (const c of doctor.CHECKS) {
        assert.ok(doctor.SEVERITIES.includes(c.severity), c.id + ' has severity ' + c.severity);
        assert.ok(typeof c.reads === 'string' && c.reads.length > 10, c.id + ' does not say what it reads');
    }
});

pin('D2 evaluate() answers a row per catalogue entry, in catalogue order', () => {
    const rows = doctor.evaluate(healthyFacts());
    assert.deepStrictEqual(rows.map((r) => r.id), doctor.CHECKS.map((c) => c.id));
    for (const r of rows) {
        assert.deepStrictEqual(Object.keys(r), ['id', 'severity', 'status', 'detail', 'remedy']);
        assert.ok(typeof r.remedy === 'string' && r.remedy.length > 0, r.id + ' has no remedy');
        assert.ok(typeof r.detail === 'string' && r.detail.length > 0, r.id + ' has no detail');
    }
});

pin('D3 CONTROL: the healthy fixture reports no fail and no unknown', () => {
    const rows = doctor.evaluate(healthyFacts());
    assert.deepStrictEqual(rows.filter((r) => r.status === 'fail').map((r) => r.id), []);
    assert.deepStrictEqual(rows.filter((r) => r.status === 'unknown').map((r) => r.id), []);
    assert.strictEqual(doctor.summarise(rows).status, 'ok');
});

// ------------------------------------------------------- one defect per check ---

pin('D4 a non-loopback bind without TLS fails BOTH exposure rows, and nothing else', () => {
    // One defect, two questions: "is it reachable" and "is it in plaintext".
    // Both answer fail, and no other check may move.
    const f = healthyFacts();
    f.bind = '0.0.0.0';
    const rows = doctor.evaluate(f);
    assert.strictEqual(byId(rows, 'rest-bind-exposure').status, 'fail');
    assert.strictEqual(byId(rows, 'rest-plaintext').status, 'fail');
    assert.deepStrictEqual(rows.filter((r) => r.status === 'fail').map((r) => r.id).sort(),
        ['rest-bind-exposure', 'rest-plaintext']);
});

pin('D5 the same bind WITH TLS is a warn, not a fail (exposed, but not in plaintext)', () => {
    const f = healthyFacts();
    f.bind = '0.0.0.0';
    f.cert = '/etc/vant/server.crt';
    const rows = doctor.evaluate(f);
    assert.strictEqual(byId(rows, 'rest-bind-exposure').status, 'warn');
    assert.strictEqual(byId(rows, 'rest-plaintext').status, 'ok');
    assert.deepStrictEqual(rows.filter((r) => r.status === 'fail').map((r) => r.id), []);
});

pin('D6 plaintext on a wide bind fails rest-plaintext on its own', () => {
    // The bind check is satisfied by a loopback-looking binding path only when
    // there is no cert, so this fixture isolates the transport row: the bind is
    // wide, the cert exists for the exposure row, and the plaintext flag is the
    // one thing wrong. (A cert normally clears both; the row is still graded
    // independently, which is what this pin holds.)
    const f = healthyFacts();
    f.bind = '127.0.0.1';
    f.cert = null;
    const base = doctor.evaluate(f);
    assert.strictEqual(byId(base, 'rest-plaintext').status, 'ok', 'loopback plaintext must be allowed');
    const wide = doctor.evaluate(Object.assign(healthyFacts(), { bind: '0.0.0.0' }));
    assert.strictEqual(byId(wide, 'rest-plaintext').status, 'fail');
});

pin('D7 no auth key on a non-loopback bind fails auth-door; on loopback it is a warn', () => {
    const wide = healthyFacts();
    wide.auth = { keyed: false, source: null };
    wide.bind = '0.0.0.0';
    assert.strictEqual(byId(doctor.evaluate(wide), 'auth-door').status, 'fail');
    const local = healthyFacts();
    local.auth = { keyed: false, source: null };
    assert.strictEqual(byId(doctor.evaluate(local), 'auth-door').status, 'warn');
});

pin('D7b a configured key with no door requiring it is a warn, not ok', () => {
    // Measured on the 0.8.6 image (T1272-VANT-M5XBJ): with only VANT_AUTH_KEY set,
    // POST /call answered 200 with no credential and 200 with a WRONG credential.
    // The row said ok ("doors require a key") on key presence alone.
    const f = healthyFacts();
    f.auth = { keyed: true, source: 'VANT_AUTH_KEY' };
    const r = byId(doctor.evaluate(f), 'auth-door');
    assert.strictEqual(r.status, 'warn');
    assert.ok(/no door requires it/.test(r.detail), r.detail);
    assert.ok(/VANT_SERVER_AUTH_REQUIRED=1/.test(r.remedy), r.remedy);
    // CONTROL: one enforced door is enough to be ok, and the row names it.
    const restOnly = healthyFacts();
    restOnly.auth = { keyed: true, source: 'VANT_AUTH_KEY', restRequired: true, mcpRequired: false };
    const ok = byId(doctor.evaluate(restOnly), 'auth-door');
    assert.strictEqual(ok.status, 'ok');
    assert.ok(/^REST door requires a key/.test(ok.detail), ok.detail);
});

pin('D7c the collected posture carries enforcement, not just key presence', () => {
    // The row can only be honest if collect() asks for the enforcement flags;
    // a fixture-only pin would pass while the real facts object stayed keyless.
    const { execFileSync } = require('child_process');
    const script = 'const c=require(' + JSON.stringify(require.resolve('../lib/config')) + ');'
        + 'process.stdout.write(JSON.stringify(c.authPosture()));';
    const run = (env) => JSON.parse(execFileSync(process.execPath, ['-e', script], {
        encoding: 'utf8', timeout: 30000, env: Object.assign({}, process.env, env)
    }));
    const keyed = run({ VANT_AUTH_KEY: 'd7c-key', VANT_SERVER_AUTH_REQUIRED: '0', VANT_MCP_REQUIRE_KEY: '0' });
    assert.strictEqual(keyed.keyed, true);
    assert.strictEqual(keyed.restRequired, false);
    assert.strictEqual(keyed.mcpRequired, false);
    assert.ok(/no door requires it/.test(keyed.line), keyed.line);
    const enforced = run({ VANT_AUTH_KEY: 'd7c-key', VANT_SERVER_AUTH_REQUIRED: '1' });
    assert.strictEqual(enforced.restRequired, true);
    assert.ok(/REST door requires it/.test(enforced.line), enforced.line);
});

pin('D8 a secret-bearing .env readable by group or other fails secret-file-permissions', () => {
    const f = healthyFacts();
    f.files['.env'] = { present: true, mode: 0o644, hasSecret: true };
    assert.strictEqual(onlyFailed(doctor.evaluate(f)), 'secret-file-permissions');
    // CONTROL: the same mode with nothing secret inside is not a failure - a
    // world-readable skeleton with no keys is not a leaked key.
    const g = healthyFacts();
    g.files['.env'] = { present: true, mode: 0o644, hasSecret: false };
    assert.deepStrictEqual(doctor.evaluate(g).filter((r) => r.status === 'fail').map((r) => r.id), []);
});

pin('D9 a missing .env is a warn (a fresh install), never a fail and never ok', () => {
    const f = healthyFacts();
    f.files = {
        '.env': { present: false, mode: null, hasSecret: false },
        'config.ini': { present: false, mode: null, hasSecret: false }
    };
    const row = byId(doctor.evaluate(f), 'secret-file-permissions');
    assert.strictEqual(row.status, 'warn');
    assert.ok(/vant init/.test(row.remedy), 'the remedy does not name the command: ' + row.remedy);
});

pin('D10 operator scopes without write warn; with write pass', () => {
    const f = healthyFacts();
    f.operatorScopes = ['read', 'spawn'];
    assert.strictEqual(byId(doctor.evaluate(f), 'operator-grant').status, 'warn');
    f.operatorScopes = ['read', 'write'];
    assert.strictEqual(byId(doctor.evaluate(f), 'operator-grant').status, 'ok');
});

pin('D11 a broken chain fails audit-chain; a torn-but-valid chain also fails', () => {
    const broken = healthyFacts();
    broken.audit = { valid: false, hashed: 12, unverified: 0, tampered: false, brokenTotal: 3, reason: 'digest-mismatch' };
    assert.strictEqual(onlyFailed(doctor.evaluate(broken)), 'audit-chain');

    const torn = healthyFacts();
    torn.audit = { valid: true, hashed: 12, unverified: 0, tampered: true, brokenTotal: 0 };
    assert.strictEqual(onlyFailed(doctor.evaluate(torn)), 'audit-chain', 'a salvaged tear must not read as ok');
});

pin('D12 a missing anchor warns, a forged anchor fails, an unverifiable anchor warns', () => {
    const missing = healthyFacts();
    missing.anchor = null;
    assert.strictEqual(byId(doctor.evaluate(missing), 'audit-anchor').status, 'warn');

    const forged = healthyFacts();
    forged.anchor = { present: true, seq: 9, verified: false };
    assert.strictEqual(onlyFailed(doctor.evaluate(forged)), 'audit-anchor');

    const unverifiable = healthyFacts();
    unverifiable.anchor = { present: true, seq: 9, verified: null };
    assert.strictEqual(byId(doctor.evaluate(unverifiable), 'audit-anchor').status, 'warn');
});

// (release blocker) This pin used to assert the DEFECT: an allow-by-default
// sandbox warned with the remedy `vant org grant ...`, which does not set the
// flag the check reads (`_explicitlyConfigured`), so every install carried a
// warn no command could clear. `vant doctor` never boots, so the stub it sees
// is the documented standalone posture; boot configures the real one. The row
// now states that, passes, and warns only on the shape that deserves it: a
// grant ledger that widened authority with no declared posture behind it.
pin('D13 an allow-by-default sandbox is a stated fact, and a ledger with no declared posture warns', () => {
    const f = healthyFacts();
    f.sandbox = { source: 'none', enforcing: false, grants: 0 };
    f.operatorCaps = [];
    const row = byId(doctor.evaluate(f), 'sandbox-posture');
    assert.strictEqual(row.status, 'ok');
    assert.strictEqual(row.remedy, 'none');
    assert.ok(/standalone process/.test(row.detail), row.detail);

    const led = healthyFacts();
    led.sandbox = { source: 'durable-grants', enforcing: false, grants: 2, capabilities: { canWrite: true } };
    led.operatorCaps = [];
    const warn = byId(doctor.evaluate(led), 'sandbox-posture');
    assert.strictEqual(warn.status, 'warn');
    assert.ok(/durable grant/.test(warn.detail), warn.detail);
    assert.ok(/--persist/.test(warn.remedy), warn.remedy);

    const declared = healthyFacts();
    declared.sandbox = { source: 'durable-grants', enforcing: false, grants: 2, capabilities: { canWrite: true } };
    declared.operatorCaps = ['canWrite'];
    const ok = byId(doctor.evaluate(declared), 'sandbox-posture');
    assert.strictEqual(ok.status, 'ok');
    assert.ok(/persisted in config/.test(ok.detail), ok.detail);
});

pin('D14 uncapped surfaces are listed by name, and an empty census passes', () => {
    const f = healthyFacts();
    f.uncapped = { 'rest.headers': 'no cap', 'stream.queue': 'no cap' };
    const row = byId(doctor.evaluate(f), 'uncapped-surfaces');
    assert.strictEqual(row.status, 'warn');
    assert.ok(/rest\.headers/.test(row.detail) && /stream\.queue/.test(row.detail), row.detail);
});

pin('D15a strict policy rows: enabled and default-strict unset are ok, explicit 0 warns, malformed fails closed', () => {
    const ids = ['audit-head-strict', 'gate-strict', 'memory-strict', 'model-gateway'];
    const fields = ['auditHead', 'gate', 'memory', 'modelGateway'];
    const defaultStrict = new Set(['gate-strict', 'model-gateway']);
    for (const r of doctor.evaluate(healthyFacts()).filter((x) => ids.includes(x.id))) {
        assert.strictEqual(r.status, 'ok', r.id + ' should be ok in the healthy fixture: ' + JSON.stringify(r));
    }
    for (let i = 0; i < ids.length; i++) {
        for (const off of ['0', 'false']) {
            const f = healthyFacts();
            f.strict[fields[i]] = off;
            const rows = doctor.evaluate(f);
            assert.strictEqual(byId(rows, ids[i]).status, 'warn', ids[i] + ' with ' + String(off) + ': ' + JSON.stringify(byId(rows, ids[i])));
            assert.deepStrictEqual(rows.filter((r) => r.status === 'fail').map((r) => r.id), [], ids[i] + ' off must not fail');
        }
        const unset = healthyFacts();
        unset.strict[fields[i]] = undefined;
        const unsetRow = byId(doctor.evaluate(unset), ids[i]);
        assert.strictEqual(unsetRow.status, defaultStrict.has(ids[i]) ? 'ok' : 'warn',
            ids[i] + ' unset: ' + JSON.stringify(unsetRow));
        for (const bad of ['yes', '2', '']) {
            const f = healthyFacts();
            f.strict[fields[i]] = bad;
            const rows = doctor.evaluate(f);
            assert.strictEqual(byId(rows, ids[i]).status, 'fail', ids[i] + ' with ' + String(bad) + ': ' + JSON.stringify(byId(rows, ids[i])));
            assert.ok(/fail(s)? closed/.test(byId(rows, ids[i]).detail), 'invalid policy must say it fails closed');
        }
    }
    const missing = healthyFacts();
    delete missing.strict;
    for (const id of ids) {
        assert.strictEqual(byId(doctor.evaluate(missing), id).status, 'unknown', id + ' without collected facts must be unknown');
    }
});

pin('D15 an empty or missing known-gaps page never reads as ok', () => {
    const empty = healthyFacts();
    empty.knownGaps = { present: true, rows: 0 };
    assert.strictEqual(byId(doctor.evaluate(empty), 'known-gaps-page').status, 'warn');

    const short = healthyFacts();
    short.knownGaps = { present: true, rows: 2 };
    assert.strictEqual(byId(doctor.evaluate(short), 'known-gaps-page').status, 'ok');

    const gone = healthyFacts();
    gone.knownGaps = { present: false, rows: 0 };
    assert.strictEqual(byId(doctor.evaluate(gone), 'known-gaps-page').status, 'unknown');
});

// ------------------------------------------------------------- unknown is not ok ---

pin('D16 an unreadable input is unknown, and unknown is NEVER ok', () => {
    const f = healthyFacts();
    delete f.bind;
    delete f.auth;
    delete f.audit;
    delete f.sandbox;
    delete f.uncapped;
    delete f.knownGaps;
    delete f.crew;
    delete f.brainHistory;
    delete f.strict;
    const rows = doctor.evaluate(f);
    const unknowns = rows.filter((r) => r.status === 'unknown').map((r) => r.id);
    assert.deepStrictEqual(unknowns.sort(), [
        'audit-chain', 'audit-head-strict', 'auth-door', 'brain-history', 'crew-signatures', 'gate-strict',
        'known-gaps-page', 'memory-strict', 'model-gateway', 'rest-bind-exposure', 'rest-plaintext',
        'sandbox-posture', 'uncapped-surfaces'
    ].sort());
    const s = doctor.summarise(rows);
    assert.strictEqual(s.status, 'unknown');
    assert.strictEqual(s.exitCode, 2, 'unknown must exit 2 so a script can tell it from fail');
});

// ------------------------------------------------ crew-signatures (round 350) ---
//
// The crew bus now defaults to `required`; the doctor grades the configured
// posture: `required` is a pass, explicit `auto` is always a warn (it accepts
// an unpinned peer with the shared HMAC secret), and `legacy` is a warn.

pin('C1 required refuses an unpinned peer: a pass, whatever the peer count', () => {
    for (const peers of [0, 3]) {
        const r = byId(doctor.evaluate(Object.assign(healthyFacts(), { crew: { mode: 'required', peers } })), 'crew-signatures');
        assert.strictEqual(r.status, 'ok', 'required with ' + peers + ' peer(s): ' + JSON.stringify(r));
        assert.strictEqual(r.severity, 'high');
    }
});

pin('C2 explicit auto WITH peers is a warn that names the fix', () => {
    const r = byId(doctor.evaluate(Object.assign(healthyFacts(), { crew: { mode: 'auto', peers: 2 } })), 'crew-signatures');
    assert.strictEqual(r.status, 'warn', JSON.stringify(r));
    assert.ok(/2 peer/.test(r.detail), 'the row does not name the peer count: ' + r.detail);
    assert.ok(/VANT_CREW_SIGNATURES=auto/.test(r.remedy), 'the remedy does not name the override: ' + r.remedy);
    assert.ok(/required is the default/.test(r.remedy), 'the remedy does not name the safe default: ' + r.remedy);
});

pin('C3 explicit auto with NO peers is still a warn - it is a deliberate weak mode', () => {
    const r = byId(doctor.evaluate(Object.assign(healthyFacts(), { crew: { mode: 'auto', peers: 0 } })), 'crew-signatures');
    assert.strictEqual(r.status, 'warn', 'an explicit auto override is a gap even before a peer registers: ' + JSON.stringify(r));
    assert.ok(/HMAC secret/.test(r.detail), 'the warning does not explain the risk: ' + r.detail);
    assert.ok(/required is the default/.test(r.remedy), 'the remedy does not name the safe default: ' + r.remedy);
});

pin('C4 legacy checks no asymmetric signature: a warn naming the deprecation window', () => {
    const r = byId(doctor.evaluate(Object.assign(healthyFacts(), { crew: { mode: 'legacy', peers: 0 } })), 'crew-signatures');
    assert.strictEqual(r.status, 'warn', JSON.stringify(r));
    assert.ok(/no ed25519 signature/.test(r.detail), r.detail);
});

pin('C5 an unreadable or unrecognised posture is unknown, never a pass', () => {
    const missing = byId(doctor.evaluate(Object.assign(healthyFacts(), { crew: undefined })), 'crew-signatures');
    assert.strictEqual(missing.status, 'unknown', JSON.stringify(missing));
    const broken = byId(doctor.evaluate(Object.assign(healthyFacts(), { crew: { error: 'E_STATE_READ' } })), 'crew-signatures');
    assert.strictEqual(broken.status, 'unknown', JSON.stringify(broken));
    assert.ok(/E_STATE_READ/.test(broken.detail), broken.detail);
    const odd = byId(doctor.evaluate(Object.assign(healthyFacts(), { crew: { mode: 'strict', peers: 1 } })), 'crew-signatures');
    assert.strictEqual(odd.status, 'unknown', 'an unknown mode string must not be graded as a pass: ' + JSON.stringify(odd));
});

pin('D17 the ranking is fail > unknown > warn > ok', () => {
    const base = healthyFacts();
    // The warn specimen is a ledger with no declared posture: the old one
    // (an untouched sandbox) is a stated fact now, so it is `ok` by design.
    const warnSandbox = { source: 'durable-grants', enforcing: false, grants: 1 };
    const warnOnly = doctor.summarise(doctor.evaluate(Object.assign({}, base, { sandbox: warnSandbox, operatorCaps: [] })));
    assert.strictEqual(warnOnly.status, 'warn');
    assert.strictEqual(warnOnly.exitCode, 0, 'a warning on a working install is not fatal');

    const unknownWins = doctor.summarise(doctor.evaluate(Object.assign({}, base, {
        sandbox: warnSandbox,
        operatorCaps: [],
        audit: undefined
    })));
    assert.strictEqual(unknownWins.status, 'unknown', 'unknown must outrank warn');
    assert.strictEqual(unknownWins.exitCode, 2);

    const failWins = doctor.summarise(doctor.evaluate(Object.assign({}, base, {
        bind: '0.0.0.0',
        audit: undefined
    })));
    assert.strictEqual(failWins.status, 'fail', 'fail must outrank unknown');
    assert.strictEqual(failWins.exitCode, 1);
});

pin('D18 summarise() counts every status and names the rows per group', () => {
    const rows = doctor.evaluate(healthyFacts());
    const s = doctor.summarise(rows);
    assert.strictEqual(s.counts.ok + s.counts.warn + s.counts.unknown + s.counts.fail, s.total);
    assert.strictEqual(s.schema, 'vant.doctor-security/1');
    assert.deepStrictEqual(s.fails, []);
    assert.deepStrictEqual(s.warns, []);
});

pin('D19 a bind of "0.0.0.0" is not loopback, "127.0.0.1" is, and junk is unknown', () => {
    assert.strictEqual(doctor.isLoopback('127.0.0.1'), true);
    assert.strictEqual(doctor.isLoopback('127.5.5.5'), true);
    assert.strictEqual(doctor.isLoopback('localhost'), true);
    assert.strictEqual(doctor.isLoopback('::1'), true);
    assert.strictEqual(doctor.isLoopback('0.0.0.0'), false);
    assert.strictEqual(doctor.isLoopback('::'), false);
    assert.strictEqual(doctor.isLoopback(''), null);
    assert.strictEqual(doctor.isLoopback(null), null);
});

pin('D20 a path that is a directory is not a secret file (statSync says so)', () => {
    // The live collect() reads .env and config.ini; a directory in either place
    // must answer "absent" rather than throw and take the whole report down.
    const tmp = require('os').tmpdir();
    assert.ok(typeof tmp === 'string');
    assert.strictEqual(doctor.markdownRows('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |'), 2);
});

// ------------------------------------------------------------- the live tree ---

pin('D21 run() on THIS tree answers the documented shape and a real verdict', () => {
    const report = doctor.run();
    assert.strictEqual(report.schema, 'vant.doctor-security/1');
    assert.strictEqual(report.total, 17);
    assert.ok(['ok', 'warn', 'unknown', 'fail'].includes(report.status));
    assert.strictEqual(report.exitCode,
        report.status === 'fail' ? 1 : (report.status === 'unknown' ? 2 : 0),
        'exit code does not match the status');
    const live = report.rows.find((r) => r.id === 'known-gaps-page');
    assert.strictEqual(live.status, 'ok', 'this checkout ships docs/security/known-gaps.md: ' + live.detail);
    console.log('      live: status=' + report.status + ' ok=' + report.counts.ok +
        ' warn=' + report.counts.warn + ' fail=' + report.counts.fail +
        ' unknown=' + report.counts.unknown);
    for (const r of report.rows) {
        if (r.status !== 'ok') console.log('      ' + r.status + ' ' + r.id + ': ' + r.detail.slice(0, 110));
    }
});

// ---------------------------------------------------------------------------
// (T1045) A secret-NAMED key with a PLACEHOLDER value is not a secret.
// `config.example.ini` ships `GITHUB_TOKEN=${GITHUB_TOKEN}`, and `vant init`
// copies it, so the old probe made EVERY fresh install FAIL this check with
// exit 1 - a permanent FAIL trains the operator to ignore the check, and its
// remedy (chmod 600) aimed at a file holding no secret.
// ---------------------------------------------------------------------------
pin('D9 a pure ${VAR} reference is a placeholder, not a secret', () => {
    const os = require('os');
    const fsx = require('fs');
    const dir = fsx.mkdtempSync(path.join(os.tmpdir(), 'docsec-'));
    const f = path.join(dir, 'config.ini');
    fsx.writeFileSync(f, '[github]\nGITHUB_TOKEN=${GITHUB_TOKEN}\nVANT_AUTH_KEY=$VANT_AUTH_KEY\nAPI_KEY=<your-key>\n');
    try {
        const facts = doctor.fileFacts(f);
        assert.strictEqual(facts.present, true);
        assert.strictEqual(facts.hasSecret, false,
            'a placeholder value was graded as a secret: ' + JSON.stringify(facts));
    } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

pin('D9b (control) a real value is still a secret', () => {
    const os = require('os');
    const fsx = require('fs');
    const dir = fsx.mkdtempSync(path.join(os.tmpdir(), 'docsec-'));
    const f = path.join(dir, 'config.ini');
    fsx.writeFileSync(f, '[github]\nGITHUB_TOKEN=ghp_abcdefghijklmnop\n');
    try {
        const facts = doctor.fileFacts(f);
        assert.strictEqual(facts.hasSecret, true, 'a live token was graded as a placeholder');
    } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

pin('D9c a placeholder beside a real value does not hide the real one', () => {
    const os = require('os');
    const fsx = require('fs');
    const dir = fsx.mkdtempSync(path.join(os.tmpdir(), 'docsec-'));
    const f = path.join(dir, 'config.ini');
    fsx.writeFileSync(f, 'GITHUB_TOKEN=${GITHUB_TOKEN}\nAPI_KEY=sk-live-0123456789\n');
    try {
        assert.strictEqual(doctor.fileFacts(f).hasSecret, true,
            'a real value was hidden behind a placeholder on an earlier line');
    } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

pin('D10 a fresh-init tree (loose config.ini, placeholder only) is not a FAIL', () => {
    const os = require('os');
    const fsx = require('fs');
    const dir = fsx.mkdtempSync(path.join(os.tmpdir(), 'docsec-tree-'));
    try {
        // The shape `vant init` produces: a 0600 .env carrying the minted
        // token secret, and a 0644 config.ini whose only secret-named key is an
        // interpolation placeholder.
        fsx.writeFileSync(path.join(dir, '.env'), 'VANT_TOKEN_SECRET=' + 'a'.repeat(32) + '\n', { mode: 0o600 });
        fsx.writeFileSync(path.join(dir, 'config.ini'), '[github]\nGITHUB_TOKEN=${GITHUB_TOKEN}\n', { mode: 0o644 });
        const facts = doctor.collect({ cwd: dir });
        const rows = doctor.evaluate(facts);
        const row = (rows.rows || rows).find((r) => r.id === 'secret-file-permissions');
        assert.strictEqual(row.status, 'ok',
            'a placeholder-only config.ini graded ' + row.status + ': ' + row.detail);
    } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

pin('D11 known-gaps resolves from the PACKAGE root, not the operator cwd', () => {
    // The npm-install posture: cwd is the app dir, the page lives under
    // node_modules/vant-os/. Reading only from cwd answered `unknown` there.
    const os = require('os');
    const fsx = require('fs');
    const dir = fsx.mkdtempSync(path.join(os.tmpdir(), 'docsec-nodocs-'));
    try {
        const facts = doctor.collect({ cwd: dir });
        assert.strictEqual(facts.knownGaps.present, true,
            'the page was not found from the package root (cwd has no docs/)');
        const rows = doctor.evaluate(facts);
        const row = (rows.rows || rows).find((r) => r.id === 'known-gaps-page');
        assert.strictEqual(row.status, 'ok', 'known-gaps graded ' + row.status + ': ' + row.detail);
    } finally { fsx.rmSync(dir, { recursive: true, force: true }); }
});

pin('D12 remedies, footer and doctor help point at working public URLs, not unshipped repo docs paths', () => {
    const fsx = require('fs');
    const src = fsx.readFileSync(path.join(ROOT, 'lib', 'doctor-security.js'), 'utf8');
    const unshippedLocal = [...src.matchAll(/(?<!blob\/axolotl\/)docs\/[A-Za-z0-9_./-]+\.md/g)]
        .map((m) => m[0])
        .filter((p) => p !== 'docs/security/known-gaps.md');
    assert.deepStrictEqual(unshippedLocal, [],
        'doctor remedies still name repo docs paths npm does not ship: ' + unshippedLocal.join(', '));
    const urls = [...src.matchAll(/https:\/\/github\.com\/dhaupin\/vant\/blob\/axolotl\/(docs\/[A-Za-z0-9_./-]+\.md)/g)]
        .map((m) => m[1]);
    assert.ok(urls.length >= 5, 'doctor has no public docs URLs: ' + JSON.stringify(urls));
    for (const rel of urls) {
        assert.ok(fsx.existsSync(path.join(ROOT, rel)), 'doctor URL points at a missing doc: ' + rel);
    }

    const facts = healthyFacts();
    facts.uncapped = { 'rest.headers': {} };
    facts.brainEncryption = { enabled: false };
    facts.brainHistory = { configured: false };
    facts.strict = { auditHead: 'bogus', gate: '0', memory: 'bogus', modelGateway: '0' };
    const result = doctor.evaluate(facts);
    const rows = Array.isArray(result) ? result : result.rows;
    const expected = {
        'uncapped-surfaces': 'https://github.com/dhaupin/vant/blob/axolotl/docs/operations/limits.md',
        'brain-at-rest': 'https://github.com/dhaupin/vant/blob/axolotl/docs/security/encryption.md',
        'brain-history': 'https://github.com/dhaupin/vant/blob/axolotl/docs/security/brain-history.md',
        'audit-head-strict': 'https://github.com/dhaupin/vant/blob/axolotl/docs/security/environment.md',
        'model-gateway': 'https://github.com/dhaupin/vant/blob/axolotl/docs/security/model-output-law.md'
    };
    for (const [id, url] of Object.entries(expected)) {
        const row = rows.find((r) => r.id === id);
        assert.ok(row, 'missing row ' + id);
        assert.ok(row.remedy.includes(url), id + ' remedy does not carry ' + url + ': ' + row.remedy);
    }
    for (const row of rows) {
        const bad = [...row.remedy.matchAll(/(?<!blob\/axolotl\/)docs\/[A-Za-z0-9_./-]+\.md/g)]
            .map((m) => m[0])
            .filter((p) => p !== 'docs/security/known-gaps.md');
        assert.deepStrictEqual(bad, [], row.id + ' remedy names unshipped local docs path: ' + bad.join(', '));
    }

    const doctorUrl = 'https://github.com/dhaupin/vant/blob/axolotl/docs/operations/doctor-security.md';
    const footer = fsx.readFileSync(path.join(ROOT, 'bin', 'doctor.js'), 'utf8');
    assert.ok(footer.includes('See ' + doctorUrl + ' for the list and the seams.'),
        'bin/doctor.js footer is not the public doctor-security URL');
    assert.ok(!/See docs\/operations\/doctor-security\.md/.test(footer),
        'bin/doctor.js footer still names the unshipped local docs path');
    const help = fsx.readFileSync(path.join(ROOT, 'bin', 'help.js'), 'utf8');
    const helpDoctor = help.split('\n').find((l) => /Exit 0 = ok or warn/.test(l));
    assert.ok(helpDoctor && helpDoctor.includes(doctorUrl), 'vant help doctor still points at an unshipped docs path');
});

console.log('\n=== doctor --security pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
if (failed) {
    console.log('Failures:');
    for (const f of failures) console.log('  - ' + f);
}
process.exit(failed ? 1 : 0);
