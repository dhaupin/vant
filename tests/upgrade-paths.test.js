#!/usr/bin/env node
/**
 * Upgrade paths: an N-2 and an N-1 tree, upgraded by the shipped CLI (vant#660)
 *
 * THE GAP: every test ran against the current tree. A user who upgrades from a
 * release two back exercises the legacy import, the state synthesis and the
 * audit trail for the first time on their real brain, and nothing in this repo
 * performed that sequence. An upgrade is the one operation that must not fail
 * silently: the content is the product.
 *
 * WHAT THIS SUITE DOES: it takes three fixtures, copies each into a throwaway
 * install (lib/ + the bins it drives), and upgrades it with `bin/migrate.js`
 * exactly as a user would. It then reads the upgraded tree back through
 * `bin/health.js` and through `lib/brain` and `lib/audit`.
 *
 * THE FIXTURES ARE REAL SHAPES, SCRUBBED:
 *   v0.8.2-n2       the tree at tag v0.8.2 (056e631b): flat models/public/*.md,
 *                   models/private/planning.txt, models/.ledger.json, schema/
 *                   subdir. No state.json, no layout marker, no audit ledger
 *                   (lib/migrations.js did not exist at that tag).
 *   v0.8.4-n1       the tree at tag v0.8.4 (5a19b2ad): as above with no
 *                   models/private at all, plus models/latent/.resolution.vpatch
 *                   and models/public/.resolution.json.
 *   axolotl-v2-audit a layout-v2 multibrain tree that already carries an audit
 *                   ledger with three PRE-CHAIN rows (no seq/prev), so the
 *                   upgrade has a trail to keep.
 *
 * FINDING pinned by U8, not fixed here: `marker.write` is declared at
 * `version: 2`, and a v2 marker supersedes it, so a v2 tree settles as
 * `✓ up to date` while its marker still reads v2 against a v3 target.
 * Each fixture carries MANIFEST.json with its origin (tag, commit, package
 * version), the shape source command, and a sha256 per file. U10 checks the
 * fixture still matches that record.
 *
 * DISCRIMINATION, stated honestly: this harness is new, so pre-fix every pin
 * fails for the same reason: there is no fixture and no upgrade sequence to
 * run (the gap the issue names). Within the suite the behavioural pins are:
 *   U2  --dry-run must not write a byte (a fix that mutates while previewing
 *       fails it)
 *   U3  every fixture byte must exist at the multibrain destination (a lossy
 *       import fails it)
 *   U5  the migrated tree must read back through the shipped health surface
 *   U6  the audit chain on a freshly upgraded N-2 tree must verify and chain
 *   U8  a pre-chain trail must still verify, and the next append must chain
 *       onto it (the W1 half of the v2 upgrade)
 *   U9  a second migrate must change nothing (idempotence is the promise the
 *       registry makes)
 * U1, U4, U7 and U10 are shape guards: they name the CLI's verdict, the marker,
 * the N-1 destinations and the fixture record.
 *
 * Run: node tests/upgrade-paths.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(ROOT, 'tests', 'fixtures', 'upgrades');
const results = { passed: 0, failed: 0 };
const temps = [];

function report(name, ok, detail) {
    if (ok) { results.passed++; console.log('  ✓ ' + name); }
    else { results.failed++; console.log('  ✗ ' + name + ': ' + (detail === undefined ? 'assertion failed' : detail)); }
}

function cleanup() {
    for (const dir of temps) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* tmp cleanup is best effort */ }
    }
}
process.on('exit', cleanup);

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

/** rel -> sha256 for every file under a directory. */
function hashTree(dir) {
    const out = new Map();
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const abs = path.join(d, e.name);
            if (e.isDirectory()) walk(abs);
            else out.set(path.relative(dir, abs).replace(/\\/g, '/'), sha256(fs.readFileSync(abs)));
        }
    };
    walk(dir);
    return out;
}

/** A throwaway install that can run the fixture through the shipped CLI. */
function install(fixtureId) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-upgrade-' + fixtureId + '-'));
    temps.push(dir);
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'bin'));
    for (const b of ['migrate.js', 'health.js']) {
        fs.copyFileSync(path.join(ROOT, 'bin', b), path.join(dir, 'bin', b));
    }
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'package.json'));
    fs.cpSync(path.join(FIXTURES, fixtureId, 'models'), path.join(dir, 'models'), { recursive: true });
    return dir;
}

/**
 * The child env is the install's, not the suite's: an ambient VANT_BRAIN or
 * VANT_REPO_ROOT would point the fixture's own resolvers at this checkout.
 */
function childEnv() {
    const env = Object.assign({}, process.env);
    for (const k of ['VANT_BRAIN', 'VANT_REPO_ROOT', 'MODEL_PATH', 'VANT_BRAIN_PATH',
        'VANT_STORAGE_PATH', 'VANT_CONFIG', 'VANT_TOKEN_SECRET']) {
        delete env[k];
    }
    env.NODE_PATH = [path.join(ROOT, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);
    env.VANT_GATE_QUIET = '1';
    return env;
}

/** Run one of the install's bins. Never rejects: a refusal is a result here. */
async function runCli(dir, bin, args) {
    try {
        const r = await spawnCollect(process.execPath, [path.join(dir, 'bin', bin), ...args], {
            cwd: dir, env: childEnv(), timeoutMs: 120000, label: bin + ' ' + args.join(' ')
        });
        return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
        return { code: e.code === undefined ? -1 : e.code, stdout: e.stdout || '', stderr: e.stderr || e.message };
    }
}

/** Run a script inside the install's own lib graph and read its `##` line. */
async function runLib(dir, body) {
    const script = "const DIR = " + JSON.stringify(dir) + ";\n"
        + "const out = (x) => console.log('##' + JSON.stringify(x));\n" + body;
    const child = await spawnCollect(process.execPath, ['-e', script], {
        cwd: dir, env: childEnv(), timeoutMs: 120000, label: 'lib-script'
    }).then((x) => ({ code: 0, stdout: x.stdout, stderr: x.stderr }))
        .catch((e) => ({ code: e.code, stdout: e.stdout || '', stderr: e.stderr || e.message }));
    const lines = String(child.stdout).split('\n').filter((l) => l.startsWith('##'));
    let json = null;
    try { json = JSON.parse(lines[lines.length - 1].slice(2)); } catch (e) { json = null; }
    return { code: child.code, json, stdout: child.stdout, stderr: child.stderr };
}

/** Every fixture file's bytes must be at the multibrain destination. */
function missingAfterImport(fixtureId, dir) {
    const src = path.join(FIXTURES, fixtureId, 'models');
    const lost = [];
    for (const [rel, digest] of hashTree(src)) {
        const parts = rel.split('/');
        const dest = (parts[0] === 'public' || parts[0] === 'private')
            ? path.join(dir, 'models', parts[0], 'vant', parts.slice(1).join(path.sep))
            : path.join(dir, 'models', rel.split('/').join(path.sep));
        let got = null;
        try { got = sha256(fs.readFileSync(dest)); } catch (e) { got = '<absent>'; }
        if (got !== digest) lost.push(rel + ' -> ' + path.relative(dir, dest) + ' (' + got + ')');
    }
    return lost;
}

const suite = [];
function pin(name, fn) { suite.push({ name, fn }); }

// --------------------------------------------------------------- U1/U2/U3 ---
// The N-2 tree: status names the pending import, a dry run writes nothing, and
// the apply preserves every byte.
const n2 = { dir: null, before: null };

pin('U1 the N-2 tree (v0.8.2 shape) reports the pending legacy import and writes nothing on --status', async () => {
    n2.dir = install('v0.8.2-n2');
    n2.before = hashTree(path.join(n2.dir, 'models'));
    const st = await runCli(n2.dir, 'migrate.js', ['--status']);
    assert.strictEqual(st.code, 0, 'status exited ' + st.code + ': ' + st.stderr.trim());
    assert(/marker version: \(none\)/.test(st.stdout), 'status did not report the absent marker:\n' + st.stdout);
    assert(/legacy\.multibrain-import/.test(st.stdout), 'status did not name the legacy import:\n' + st.stdout);
    assert(/OLD-STYLE BRAIN DETECTED/.test(st.stdout), 'status did not warn about the old layout:\n' + st.stdout);
    assert.deepStrictEqual([...hashTree(path.join(n2.dir, 'models'))], [...n2.before], '--status wrote to the tree');
});

pin('U2 --dry-run moves nothing and names the plan (the fixture tree is byte-identical after)', async () => {
    const before = hashTree(path.join(n2.dir, 'models'));
    const dr = await runCli(n2.dir, 'migrate.js', ['--dry-run']);
    assert.strictEqual(dr.code, 0, 'dry run exited ' + dr.code + ': ' + dr.stderr.trim());
    assert(/\[DRY-RUN\] Would apply/.test(dr.stdout), 'dry run did not announce itself:\n' + dr.stdout);
    assert(/legacy\.multibrain-import/.test(dr.stdout), 'dry run did not plan the import:\n' + dr.stdout);
    assert.deepStrictEqual([...hashTree(path.join(n2.dir, 'models'))], [...before], '--dry-run wrote to the tree');
});

pin('U3 the N-2 tree upgrades and every fixture byte survives at the multibrain destination', async () => {
    // `--apply` is the word that writes: a bare run (and --dry-run) is a preview
    // by design (vant#655), which U2 grades.
    const ap = await runCli(n2.dir, 'migrate.js', ['--apply']);
    assert.strictEqual(ap.code, 0, 'migrate exited ' + ap.code + ': ' + ap.stderr.trim() + '\n' + ap.stdout);
    assert(/✓ Layout at v3/.test(ap.stdout), 'migrate did not confirm the layout:\n' + ap.stdout);
    assert(/legacy\.multibrain-import/.test(ap.stdout), 'migrate did not run the import:\n' + ap.stdout);
    const lost = missingAfterImport('v0.8.2-n2', n2.dir);
    assert.deepStrictEqual(lost, [], 'files lost or changed by the upgrade: ' + lost.join(', '));
    // The flat roots are drained: nothing at models/public/*.md, no planning.txt.
    const flatMd = fs.readdirSync(path.join(n2.dir, 'models', 'public')).filter((f) => f.endsWith('.md'));
    assert.deepStrictEqual(flatMd, [], 'flat public content remains: ' + flatMd.join(', '));
    assert(!fs.existsSync(path.join(n2.dir, 'models', 'private', 'planning.txt')), 'flat private planning.txt remains');
    assert(fs.existsSync(path.join(n2.dir, 'models', 'private', 'vant', 'planning.txt')), 'planning.txt was not imported');
    assert(fs.existsSync(path.join(n2.dir, 'models', 'public', 'vant', 'schema', 'transport-protocol.txt')),
        'the schema/ subdir was not imported');
    // The models-root ledger belongs to no brain root and must not move.
    assert(fs.existsSync(path.join(n2.dir, 'models', '.ledger.json')), 'models/.ledger.json was moved by the import');
});

pin('U4 after the upgrade the marker is v3 and --status reports the tree current', async () => {
    const st = await runCli(n2.dir, 'migrate.js', ['--status']);
    assert.strictEqual(st.code, 0, 'status exited ' + st.code + ': ' + st.stderr.trim());
    assert(/marker version: v3/.test(st.stdout), 'status does not name marker v3:\n' + st.stdout);
    assert(/✓ up to date/.test(st.stdout), 'status does not report an up-to-date tree:\n' + st.stdout);
    const marker = JSON.parse(fs.readFileSync(path.join(n2.dir, 'models', 'private', '.layout-version.json'), 'utf8'));
    assert.strictEqual(marker.version, 3, 'marker version is ' + marker.version);
    const state = JSON.parse(fs.readFileSync(path.join(n2.dir, 'models', 'state.json'), 'utf8'));
    assert.deepStrictEqual(state.stack, ['vant'], 'the synthesized stack is ' + JSON.stringify(state.stack));
});

pin('U5 the upgraded N-2 tree reads back through the shipped health surface', async () => {
    const h = await runCli(n2.dir, 'health.js', ['--json']);
    const report_ = h.stdout.trim();
    let json = null;
    try { json = JSON.parse(report_); } catch (e) { json = null; }
    assert(json && Array.isArray(json.checks), 'health --json did not print a report (exit ' + h.code + '): ' + report_.slice(0, 200));
    const row = (id) => json.checks.find((c) => c.id === id) || {};
    assert.strictEqual(row('brain').status, 'ok', 'brain row: ' + JSON.stringify(row('brain')));
    assert.strictEqual(row('migration').status, 'ok', 'migration row: ' + JSON.stringify(row('migration')));
    assert.strictEqual(row('audit-ledger').status, 'ok', 'audit-ledger row: ' + JSON.stringify(row('audit-ledger')));
});

pin('U6 the audit chain verifies on the freshly upgraded N-2 tree', async () => {
    const r = await runLib(n2.dir, [
        "const audit = require(DIR + '/lib/audit');",
        "audit.log('upgrade.pin', { n: 1 });",
        "audit.log('upgrade.pin', { n: 2 });",
        "const v = audit.verify();",
        "const h = audit.healthCheck();",
        "out({ valid: v.valid, chained: v.chained, brokenTotal: v.chain && v.chain.brokenTotal,",
        "  anchorMissing: v.anchorMissing, anchorSeq: v.anchor && v.anchor.seq, health: h.status,",
        "  entries: audit.getLedger().entries.length });"
    ].join('\n'));
    const j = r.json || {};
    assert.strictEqual(r.code, 0, 'the chain script failed: ' + r.stderr.trim().split('\n').pop());
    assert.strictEqual(j.valid, true, 'the chain is invalid on the upgraded tree: ' + JSON.stringify(j));
    assert.strictEqual(j.chained, 2, 'chained rows: ' + j.chained);
    assert.strictEqual(j.brokenTotal, 0, 'chain breaks: ' + j.brokenTotal);
    assert.strictEqual(j.anchorMissing, false, 'the anchor is missing');
    assert.strictEqual(j.anchorSeq, 2, 'anchor seq: ' + j.anchorSeq);
    assert.strictEqual(j.health, 'ok', 'audit health: ' + j.health);
});

// -------------------------------------------------------------------- U7 ---
pin('U7 the N-1 tree (v0.8.4 shape) upgrades, including its latent patch and resolution file', async () => {
    const dir = install('v0.8.4-n1');
    const ap = await runCli(dir, 'migrate.js', ['--apply']);
    assert.strictEqual(ap.code, 0, 'migrate exited ' + ap.code + ': ' + ap.stderr.trim() + '\n' + ap.stdout);
    const lost = missingAfterImport('v0.8.4-n1', dir);
    assert.deepStrictEqual(lost, [], 'files lost or changed by the upgrade: ' + lost.join(', '));
    assert(fs.existsSync(path.join(dir, 'models', 'public', 'vant', 'schema', 'transport-protocol.md')),
        'the schema dir was not imported');
    assert(fs.existsSync(path.join(dir, 'models', 'public', 'vant', '.resolution.json')),
        'the resolution file was not imported');
    assert(fs.existsSync(path.join(dir, 'models', 'latent', '.resolution.vpatch')),
        'the latent patch is not where the v0.8.4 tree kept it');
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'models', 'state.json'), 'utf8'));
    assert.deepStrictEqual(state.stack, ['vant'], 'the synthesized stack is ' + JSON.stringify(state.stack));
});

// -------------------------------------------------------------------- U8 ---
pin('U8 a pre-chain audit trail survives the v2 upgrade and the next append chains onto it', async () => {
    const dir = install('axolotl-v2-audit');
    const st = await runCli(dir, 'migrate.js', ['--status']);
    assert.strictEqual(st.code, 0, 'status exited ' + st.code + ': ' + st.stderr.trim());
    assert(/marker version: v2/.test(st.stdout), 'status does not name marker v2:\n' + st.stdout);
    const ap = await runCli(dir, 'migrate.js', ['--apply']);
    assert.strictEqual(ap.code, 0, 'migrate exited ' + ap.code + ': ' + ap.stderr.trim() + '\n' + ap.stdout);
    // FINDING, pinned as current behaviour (not fixed here; lib/migrations.js is
    // not this suite's to change): `marker.write` is declared at `version: 2`,
    // and the marker-supersedes rule skips every step whose version is at or
    // below the marker. A v2 tree therefore settles with marker v2 while
    // `target version` reads v3. The layout is up to date in every way that
    // matters (nothing pending), and the marker stays two versions honest about
    // its own gap. The fix belongs to a migrations pass: declare marker.write at
    // LAYOUT_VERSION. This pin fails the day that lands, which is the point.
    const st2 = await runCli(dir, 'migrate.js', ['--status']);
    assert.strictEqual(st2.code, 0, 'status after the upgrade exited ' + st2.code + ': ' + st2.stderr.trim());
    assert(/✓ up to date/.test(st2.stdout), 'the v2 tree did not settle:\n' + st2.stdout);
    assert(/marker version: v2/.test(st2.stdout), 'the marker row moved (re-check the finding):\n' + st2.stdout);
    const marker = JSON.parse(fs.readFileSync(path.join(dir, 'models', 'private', '.layout-version.json'), 'utf8'));
    assert.strictEqual(marker.version, 2, 'marker version after the upgrade is ' + marker.version);

    const r = await runLib(dir, [
        "const audit = require(DIR + '/lib/audit');",
        "const before = audit.verify();",
        "const healthBefore = audit.healthCheck();",
        "audit.log('upgrade.after-v2', { n: 1 });",
        "const rows = audit.getLedger().entries;",
        "const last = rows[rows.length - 1];",
        "const after = audit.verify();",
        "out({ legacyValid: before.valid, legacyChained: before.chained,",
        "  anchorMissingBefore: before.anchorMissing, healthBefore: healthBefore.status,",
        "  beforeEntries: rows.length - 1, seq: last.seq, prevChains: last.prev === rows[rows.length - 2].hash,",
        "  validAfter: after.valid, anchorSeq: after.anchor && after.anchor.seq, healthAfter: audit.healthCheck().status });"
    ].join('\n'));
    const j = r.json || {};
    assert.strictEqual(r.code, 0, 'the chain script failed: ' + r.stderr.trim().split('\n').pop());
    assert.strictEqual(j.beforeEntries, 3, 'the fixture trail has ' + j.beforeEntries + ' rows before the append');
    assert.strictEqual(j.legacyValid, true, 'the pre-chain trail was invalidated by the upgrade: ' + JSON.stringify(j));
    assert.strictEqual(j.legacyChained, 0, 'pre-chain rows were counted as chained: ' + j.legacyChained);
    assert.strictEqual(j.anchorMissingBefore, false, 'a pre-chain trail was held to an anchor it never had');
    assert.strictEqual(j.healthBefore, 'ok', 'a pre-chain trail reads as degraded: ' + j.healthBefore);
    assert.strictEqual(j.seq, 4, 'the new row took seq ' + j.seq + ', expected 4');
    assert.strictEqual(j.prevChains, true, 'the new row does not chain to the legacy row');
    assert.strictEqual(j.validAfter, true, 'the trail broke when it grew a chained row');
    assert.strictEqual(j.anchorSeq, 4, 'the anchor was not established: ' + j.anchorSeq);
});

// -------------------------------------------------------------------- U9 ---
pin('U9 a second migrate changes nothing and says so (idempotence)', async () => {
    const before = hashTree(path.join(n2.dir, 'models'));
    const again = await runCli(n2.dir, 'migrate.js', ['--apply']);
    assert.strictEqual(again.code, 0, 'second migrate exited ' + again.code + ': ' + again.stderr.trim());
    assert(/Nothing to migrate/.test(again.stdout), 'the second run did not settle:\n' + again.stdout);
    const after = hashTree(path.join(n2.dir, 'models'));
    const moved = [...after.keys()].filter((k) => before.get(k) !== after.get(k));
    assert.deepStrictEqual(moved, [], 'the second migrate changed: ' + moved.join(', '));
});

// ------------------------------------------------------------------- U10 ---
pin('U10 every fixture still matches the shape its manifest records', async () => {
    const bad = [];
    for (const id of ['v0.8.2-n2', 'v0.8.4-n1', 'axolotl-v2-audit']) {
        const root = path.join(FIXTURES, id);
        const m = JSON.parse(fs.readFileSync(path.join(root, 'MANIFEST.json'), 'utf8'));
        if (m.schema !== 'vant-upgrade-fixture/1') { bad.push(id + ': schema ' + m.schema); continue; }
        if (!m.origin || m.origin.scrubbed !== true) { bad.push(id + ': no scrubbed origin record'); continue; }
        const onDisk = hashTree(path.join(root, 'models'));
        // Manifest rows are fixture-root relative (`models/...`); the disk map
        // is models-root relative.
        const recorded = new Map(m.files.map((f) => [f.relpath.replace(/^models\//, ''), f.sha256]));
        for (const [rel, digest] of recorded) {
            if (onDisk.get(rel) !== digest) bad.push(id + ': ' + rel + ' does not match the manifest');
        }
        for (const rel of onDisk.keys()) {
            if (!recorded.has(rel)) bad.push(id + ': unrecorded file ' + rel);
        }
    }
    assert.deepStrictEqual(bad, [], bad.join('; '));
});

(async () => {
    console.log('\n🔁 UPGRADE PATHS (vant#660): N-2 and N-1 fixtures, upgraded by the shipped CLI\n');
    for (const { name, fn } of suite) {
        try {
            await fn();
            report(name, true);
        } catch (e) {
            report(name, false, e.message);
        }
    }
    cleanup();
    console.log(`\n=== upgrade paths: ${results.passed} passed, ${results.failed} failed ===\n`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
