#!/usr/bin/env node
/**
 * Wave v25 security pass pins (T1261-VANT-Q2EP0).
 *
 * Each pin was reproduced on the pre-fix 0.8.6 tree:
 *
 *   S1  JSON horcrux fallback is encrypted (AES-256-GCM), bound to the
 *       password, refuses wrong/missing passwords in every reader, keeps
 *       legacy plaintext JSON readable, and is discovered by resume.
 *   S2  a JSON horcrux backup can be replaced without turning into SVG bytes;
 *       the replacement stays encrypted JSON and restore refuses a wrong key.
 *   S3  `vant horcrux drill --json` passes on a fresh checkout with no
 *       VANT_GATE_STRICT override, and on an at-rest encrypted scratch with
 *       plaintext or sealed source files.
 *   S4  drill honors a supplied stone password, sends the password through
 *       child env (never argv), and defaults to a CSPRNG secret not derived
 *       from the stone filename/runId.
 *   S5  docs-build anchors on cwd: stamps scratch docs, refuses a directory
 *       without package.json, and leaves the checkout docs untouched.
 *   S6  inspectHorcrux and horcrux-verify refuse canRead:false with
 *       CAPABILITY_NOT_ALLOWED and leak no payload.
 *   S7  audit ledger, head, tamper journal and corrupt-evidence files are
 *       0600; the offsite audit anchor file is 0600.
 *   S8  two ledger-cap rotations in the same millisecond keep both archives.
 *   S9  two audit-anchor file rotations in the same millisecond keep both
 *       rotated files (no renameSync overwrite).
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v25-security.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v25-sec-'));
process.once('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

const ENV_CLEAR = [
    'VANT_BRAIN', 'VANT_BRAIN_PASSWORD', 'VANT_STORAGE_KEY', 'VANT_STORAGE_ENCRYPT',
    'VANT_TOKEN_SECRET', 'VANT_AUDIT_HEAD_SECRET', 'VANT_AUDIT_ANCHOR_DIR',
    'VANT_AUDIT_ANCHOR_SINKS', 'VANT_AUDIT_ANCHOR_MAX_BYTES'
];

function cleanEnv(extra = {}) {
    const env = Object.assign({}, process.env, { VANT_GATE_STRICT: '0', VANT_GATE_QUIET: '1' });
    for (const k of ENV_CLEAR) delete env[k];
    return Object.assign(env, extra);
}

function runNode(code, cwd, env = {}) {
    return spawnSync(process.execPath, ['-e', code], {
        cwd,
        env: cleanEnv(env),
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL'
    });
}

function mustRun(res, label) {
    assert.strictEqual(res.status, 0,
        label + ' failed (rc=' + res.status + '): ' + String(res.stderr || res.stdout || '').trim().slice(-700));
    assert.ok(/PASS/.test(res.stdout || ''), label + ' did not print PASS: ' + String(res.stdout || '').slice(-300));
    return res;
}

function scratchTree(name, brain = 'v25') {
    const dir = path.join(TMP, name);
    fs.mkdirSync(path.join(dir, 'models', 'private', brain), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'state.json'),
        JSON.stringify({ currentBrain: brain, stack: [brain], mode: 'dual' }));
    fs.writeFileSync(path.join(dir, 'models', 'private', brain, 'identity.md'),
        '# identity\n\nV25-PLAINTEXT-SENTINEL\n');
    return dir;
}

console.log('\nT1261-VANT-Q2EP0 wave v25 security pins\n');

(async () => {
    await check('S1 JSON horcrux fallback is encrypted, password-bound, and legacy-readable', () => {
        const dir = scratchTree('s1-json-stone');
        const code = `
            const assert = require('assert');
            const fs = require('fs');
            const path = require('path');
            const ROOT = ${JSON.stringify(ROOT)};
            const transform = require(path.join(ROOT, 'lib', 'transform'));
            const hverify = require(path.join(ROOT, 'lib', 'horcrux-verify'));
            const rv = require(path.join(ROOT, 'lib', 'restore-verify'));
            const resume = require(path.join(ROOT, 'lib', 'resume'));
            const SENT = 'V25-PLAINTEXT-SENTINEL';
            const PW = 'V25-PASSWORD-SENTINEL';
            (async () => {
                const minted = await transform.toHorcrux('stone.json', { password: PW, brains: ['v25'] });
                assert.strictEqual(minted.embedded, false);
                assert.strictEqual(minted.encrypted, true, 'toHorcrux did not report an encrypted JSON stone');
                const raw = fs.readFileSync('stone.json', 'utf8');
                assert.ok(!raw.includes(SENT), 'plaintext sentinel is in the JSON stone');
                assert.ok(!raw.includes(PW), 'password is in the JSON stone');
                const env = JSON.parse(raw);
                assert.strictEqual(env.type, 'vant-horcrux-encrypted');
                assert.strictEqual(env.payload, undefined, 'envelope carries a plaintext payload');
                assert.strictEqual(fs.statSync('stone.json').mode & 0o777, 0o600, 'stone mode');
                assert.strictEqual(resume.looksLikeStone(path.resolve('stone.json'), 'stone.json'), true,
                    'resume does not recognize an encrypted JSON stone');

                const good = await transform.fromHorcrux('stone.json', { password: PW });
                assert.ok(JSON.stringify(good).includes(SENT), 'payload missing with the right password');
                let wrongCode = null;
                try { await transform.fromHorcrux('stone.json', { password: 'WRONG-PASSWORD' }); }
                catch (e) { wrongCode = e.code; }
                assert.ok(wrongCode, 'fromHorcrux accepted a wrong password');

                const ig = await transform.inspectHorcrux('stone.json', { password: PW });
                assert.strictEqual(ig.valid, true, 'inspect failed with the right password');
                const ib = await transform.inspectHorcrux('stone.json', { password: 'WRONG-PASSWORD' });
                assert.strictEqual(ib.valid, false, 'inspect accepted a wrong password');
                assert.strictEqual(ib.passwordRequired, true);

                const vg = await transform.validateHorcruxFile('stone.json', { password: PW });
                assert.strictEqual(vg.valid, true, 'validate failed: ' + JSON.stringify(vg.errors));
                const vb = await transform.validateHorcruxFile('stone.json', { password: 'WRONG-PASSWORD' });
                assert.strictEqual(vb.valid, false, 'validate accepted a wrong password');
                const v0 = await transform.validateHorcruxFile('stone.json', {});
                assert.strictEqual(v0.valid, false, 'validate accepted a missing password');

                const rg = hverify.readStone('stone.json', { password: PW });
                assert.strictEqual(rg.ok, true);
                assert.strictEqual(rg.encrypted, true);
                assert.ok(JSON.stringify(rg.payload).includes(SENT));
                const rb = hverify.readStone('stone.json', { password: 'WRONG-PASSWORD' });
                assert.strictEqual(rb.ok, false, 'readStone accepted a wrong password');
                assert.strictEqual(rb.payload, undefined);
                const r0 = hverify.readStone('stone.json', {});
                assert.strictEqual(r0.ok, false, 'readStone accepted a missing password');
                assert.strictEqual(r0.code, 'HORCRUX_NO_PAYLOAD');
                assert.match(String(r0.error || ''), /password/i, 'missing-password refusal does not say a password is needed');

                const vok = hverify.verifyStone('stone.json', { password: PW });
                assert.strictEqual(vok.status, 'verified');
                const vbad = hverify.verifyStone('stone.json', { password: 'WRONG-PASSWORD' });
                assert.strictEqual(vbad.status, 'unreadable', 'verify accepted a wrong password');

                const av = await rv.verifyArtifact('stone.json', { password: PW });
                assert.strictEqual(av.ok, true, 'restore-verify refused a valid encrypted JSON stone: ' + JSON.stringify(av.failures));

                // Legacy plaintext JSON stones stay readable (backward compatibility).
                fs.writeFileSync('legacy.json', JSON.stringify(rg.wrapper, null, 2));
                const legacy = await transform.fromHorcrux('legacy.json', {});
                assert.ok(JSON.stringify(legacy).includes(SENT), 'legacy plaintext JSON is no longer readable');
                const lr = hverify.readStone('legacy.json', {});
                assert.strictEqual(lr.ok, true);
                assert.strictEqual(lr.encrypted, false);
                const li = await transform.inspectHorcrux('legacy.json', {});
                assert.strictEqual(li.valid, true);
                const lv = await transform.validateHorcruxFile('legacy.json', {});
                assert.strictEqual(lv.valid, true);
                assert.strictEqual(resume.looksLikeStone(path.resolve('legacy.json'), 'legacy.json'), true);
                console.log('PASS');
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `;
        mustRun(runNode(code, dir), 'S1 JSON horcrux');
    });

    await check('S2 replacing an existing JSON horcrux backup keeps encrypted JSON and restores', () => {
        const dir = scratchTree('s2-backup-replace');
        const code = `
            const assert = require('assert');
            const fs = require('fs');
            const path = require('path');
            const backup = require(path.join(${JSON.stringify(ROOT)}, 'lib', 'backup'));
            const PW = 'V25-BACKUP-PW';
            (async () => {
                await backup.create({ type: 'horcrux', outputPath: 'out.json', password: PW, quiet: true });
                const replaced = await backup.create({ type: 'horcrux', outputPath: 'out.json', password: PW, quiet: true });
                assert.strictEqual(replaced.replaced, true, 'second create did not report replacement');
                const raw = fs.readFileSync('out.json', 'utf8');
                assert.ok(!raw.includes('V25-PLAINTEXT-SENTINEL'), 'replacement carries plaintext');
                assert.strictEqual(JSON.parse(raw).type, 'vant-horcrux-encrypted', 'replacement is not encrypted JSON');
                assert.strictEqual(fs.statSync('out.json').mode & 0o777, 0o600, 'backup mode');
                await backup.restore('out.json', { password: PW });
                let wrong = null;
                try { await backup.restore('out.json', { password: 'WRONG-BACKUP-PW' }); }
                catch (e) { wrong = e.code || e.message; }
                assert.ok(wrong, 'restore accepted a wrong password');
                console.log('PASS');
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `;
        mustRun(runNode(code, dir), 'S2 backup replace');
    });

    await check('S3 drill passes on a fresh CLI env and an at-rest encrypted scratch', () => {
        function freshCliEnv(extra = {}) {
            const env = Object.assign({}, process.env, extra);
            for (const k of ['VANT_GATE_STRICT', 'VANT_GATE_QUIET', ...ENV_CLEAR]) delete env[k];
            return Object.assign(env, extra);
        }
        function drillJson(cwd, env) {
            const res = spawnSync(process.execPath,
                [path.join(ROOT, 'bin', 'vant.js'), 'horcrux', 'drill', '--brain', 'v25', '--json'], {
                    cwd, env, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL'
                });
            assert.strictEqual(res.status, 0,
                'drill failed (rc=' + res.status + '): ' + String(res.stdout || res.stderr || '').trim().slice(-600));
            const start = String(res.stdout || '').indexOf('{');
            assert.ok(start >= 0, 'drill printed no JSON: ' + String(res.stdout || '').slice(0, 200));
            const receipt = JSON.parse(String(res.stdout).slice(start));
            assert.strictEqual(receipt.brain, 'v25', 'drill labelled the pinned brain: ' + receipt.brain);
            assert.strictEqual(receipt.drill, 'pass', 'drill receipt failed: ' + JSON.stringify(receipt.failures));
            return receipt;
        }

        const dir = scratchTree('s3-drill-clean');
        drillJson(dir, freshCliEnv());

        const key = 'v25-storage-key-0123456789abcdef';
        const sealedDir = scratchTree('s3-drill-sealed');
        const seal = `
            const fs = require('fs');
            const shared = require(${JSON.stringify(path.join(ROOT, 'lib', 'storage', 'shared'))});
            const p = 'models/private/v25/identity.md';
            fs.writeFileSync(p, shared.sealBrainContent(fs.readFileSync(p, 'utf8'), ${JSON.stringify(key)}));
            console.log('PASS');
        `;
        mustRun(runNode(seal, sealedDir), 'S3 seal fixture');
        drillJson(sealedDir, freshCliEnv({ VANT_STORAGE_ENCRYPT: 'required', VANT_STORAGE_KEY: key }));

        const plainDir = scratchTree('s3-drill-plain-enc');
        drillJson(plainDir, freshCliEnv({ VANT_STORAGE_ENCRYPT: 'required', VANT_STORAGE_KEY: key }));
    });

    await check('S4 drill honors the supplied password and never puts it in child argv', () => {
        const dir = scratchTree('s4-drill-password');
        const code = `
            const assert = require('assert');
            const fs = require('fs');
            const path = require('path');
            const ROOT = ${JSON.stringify(ROOT)};
            const cp = require('child_process');
            const realSpawn = cp.spawnSync;
            const calls = [];
            cp.spawnSync = function (cmd, args, opts) {
                calls.push({ cmd, args: Array.isArray(args) ? args.slice() : [], opts: opts || {} });
                return realSpawn.apply(cp, arguments);
            };
            const transform = require(path.join(ROOT, 'lib', 'transform'));
            const drill = require(path.join(ROOT, 'lib', 'horcrux-drill'));
            const PW = 'V25-DRILL-PASSWORD-SENTINEL';
            function restoreCall() {
                return calls.find((c) => Array.isArray(c.args) && c.args[0] === '-e' && /transform/.test(c.args[1] || ''));
            }
            (async () => {
                await transform.toHorcrux('given.svg', { password: PW, brains: ['v25'], allowSecrets: true });
                calls.length = 0;
                const r1 = await drill.drill({ stone: path.resolve('given.svg'), password: PW });
                assert.strictEqual(r1.drill, 'pass', 'supplied-password drill failed: ' + JSON.stringify(r1.failures));
                const c1 = restoreCall();
                assert.ok(c1, 'restore child was not spawned');
                assert.ok(!c1.args.some((a) => String(a).includes(PW)), 'drill password is in child argv');
                assert.strictEqual(c1.opts.env && c1.opts.env.VANT_BRAIN_PASSWORD, PW, 'child env lacks the stone password');

                calls.length = 0;
                const r2 = await drill.drill({ brain: 'v25' });
                assert.strictEqual(r2.drill, 'pass', 'default drill failed: ' + JSON.stringify(r2.failures));
                const c2 = restoreCall();
                assert.ok(c2, 'default restore child was not spawned');
                const defPw = c2.opts.env && c2.opts.env.VANT_BRAIN_PASSWORD;
                assert.match(String(defPw), /^[0-9a-f]{48}$/, 'default drill password is not a CSPRNG hex secret: ' + defPw);
                assert.ok(!c2.args.some((a) => String(a).includes(defPw)), 'default password is in child argv');
                assert.ok(!String(defPw).includes(PW));
                const fileTail = path.basename(r2.scratch.stone).replace(/^vant-horcrux-drill-/, '');
                assert.ok(!fileTail.includes(String(defPw).slice(0, 8)), 'default password is derived from the runId filename');
                console.log('PASS');
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `;
        mustRun(runNode(code, dir), 'S4 drill password');
    });

    await check('S5 docs-build anchors on cwd and leaves the checkout docs untouched', () => {
        const BIN = path.join(ROOT, 'bin', 'docs-build.js');
        const checkoutFiles = [
            'docs/index.md', 'docs/getting-started/install.md', 'docs/getting-started/quick-start.md',
            'docs/getting-started/migration.md', 'docs/reference/cli.md', 'docs/reference/config.md',
            'docs/reference/schema.md', 'docs/reference/api-runtime.md'
        ];
        const before = new Map();
        for (const rel of checkoutFiles) {
            const abs = path.join(ROOT, rel);
            if (!fs.existsSync(abs)) continue;
            const st = fs.statSync(abs);
            before.set(abs, { content: fs.readFileSync(abs, 'utf8'), ino: st.ino, mtimeMs: st.mtimeMs });
        }
        const dir = path.join(TMP, 's5-docs-cwd');
        fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'scratch', version: '9.9.9' }));
        const page = path.join(dir, 'docs', 'index.md');
        fs.writeFileSync(page, '---\nversion: 0.0.1\n---\n\n# Scratch docs\n');
        try {
            const res = spawnSync(process.execPath, [BIN], {
                cwd: dir,
                env: cleanEnv(),
                encoding: 'utf8',
                timeout: 60000
            });
            assert.strictEqual(res.status, 0, 'docs-build failed: ' + String(res.stderr || res.stdout || '').slice(0, 300));
            assert.match(res.stdout, /Updated 1 files/, 'scratch docs were not stamped: ' + String(res.stdout || '').slice(0, 200));
            assert.match(fs.readFileSync(page, 'utf8'), /^version: 9\.9\.9$/m, 'scratch docs kept the old version');
            for (const [abs, snap] of before) {
                assert.strictEqual(fs.readFileSync(abs, 'utf8'), snap.content, 'checkout doc content changed: ' + abs);
                const st = fs.statSync(abs);
                assert.strictEqual(st.ino, snap.ino, 'checkout doc was rewritten (inode changed): ' + abs);
                assert.strictEqual(st.mtimeMs, snap.mtimeMs, 'checkout doc was rewritten (mtime changed): ' + abs);
            }

            const empty = path.join(TMP, 's5-docs-empty');
            fs.mkdirSync(empty, { recursive: true });
            const refused = spawnSync(process.execPath, [BIN], {
                cwd: empty, env: cleanEnv(), encoding: 'utf8', timeout: 60000
            });
            assert.notStrictEqual(refused.status, 0, 'docs-build ran in a directory with no package.json');
            assert.ok(/package\.json not found/.test(refused.stderr || ''), 'refusal did not name package.json: ' + refused.stderr);
        } finally {
            for (const [abs, snap] of before) {
                try {
                    if (fs.readFileSync(abs, 'utf8') !== snap.content) fs.writeFileSync(abs, snap.content);
                } catch (e) { /* best effort */ }
            }
        }
    });

    await check('S6 inspect and horcrux-verify refuse canRead:false without leaking payload', () => {
        const dir = scratchTree('s6-capability');
        const code = `
            const assert = require('assert');
            const path = require('path');
            const ROOT = ${JSON.stringify(ROOT)};
            const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
            const transform = require(path.join(ROOT, 'lib', 'transform'));
            const hverify = require(path.join(ROOT, 'lib', 'horcrux-verify'));
            const SENT = 'V25-PLAINTEXT-SENTINEL';
            const all = { canRead: true, canWrite: true, canNetwork: false, canTrade: false, canSpawn: false };
            (async () => {
                sandbox.defaultSandbox.setCapabilities(all);
                await transform.toHorcrux('secret.svg', { password: 'cap-pw', brains: ['v25'] });
                await transform.toHorcrux('secret.json', { password: 'cap-pw', brains: ['v25'] });
                sandbox.defaultSandbox.setCapabilities({ canRead: false, canWrite: false, canNetwork: false, canTrade: false, canSpawn: false });
                for (const p of ['secret.svg', 'secret.json']) {
                    let fCode = null;
                    try { await transform.fromHorcrux(p, { password: 'cap-pw' }); }
                    catch (e) { fCode = e.code; assert.ok(!String(e.message).includes(SENT)); }
                    assert.strictEqual(fCode, 'CAPABILITY_NOT_ALLOWED', 'fromHorcrux not denied for ' + p);

                    let iCode = null;
                    let iValue;
                    try { iValue = await transform.inspectHorcrux(p, { password: 'cap-pw' }); }
                    catch (e) { iCode = e.code; assert.ok(!String(e.message).includes(SENT)); }
                    assert.strictEqual(iCode, 'CAPABILITY_NOT_ALLOWED', 'inspect not denied for ' + p);
                    assert.strictEqual(iValue, undefined, 'inspect returned data under canRead:false for ' + p);

                    const rs = hverify.readStone(p, { password: 'cap-pw' });
                    assert.strictEqual(rs.ok, false, 'readStone returned data under canRead:false for ' + p);
                    assert.strictEqual(rs.code, 'CAPABILITY_NOT_ALLOWED');
                    assert.strictEqual(rs.payload, undefined);
                    assert.ok(!JSON.stringify(rs).includes(SENT), 'readStone refusal leaked payload');

                    const vs = hverify.verifyStone(p, { password: 'cap-pw' });
                    assert.strictEqual(vs.status, 'unreadable', 'verifyStone passed under canRead:false for ' + p);
                    assert.strictEqual(vs.code, 'CAPABILITY_NOT_ALLOWED');
                    assert.ok(!vs.carrier, 'verifyStone hashed the file while read-denied');
                    assert.ok(!JSON.stringify(vs).includes(SENT), 'verifyStone refusal leaked payload');
                }
                sandbox.defaultSandbox.setCapabilities(all);
                const rs = hverify.readStone('secret.svg', { password: 'cap-pw' });
                assert.strictEqual(rs.ok, true);
                assert.ok(JSON.stringify(rs.payload).includes(SENT));
                const iv = await transform.inspectHorcrux('secret.svg', { password: 'cap-pw' });
                assert.strictEqual(iv.valid, true);
                const vv = hverify.verifyStone('secret.svg', { password: 'cap-pw' });
                assert.strictEqual(vv.status, 'verified');
                console.log('PASS');
            })().catch((e) => { console.error(e.stack || e); process.exit(1); });
        `;
        mustRun(runNode(code, dir), 'S6 capability');
    });

    await check('S7 audit ledger, head, tamper journal, corrupt evidence and anchor are 0600', () => {
        const dir = scratchTree('s7-audit-modes');
        const modeCode = `
            const assert = require('assert');
            const fs = require('fs');
            const path = require('path');
            const audit = require(path.join(${JSON.stringify(ROOT)}, 'lib', 'audit'));
            const mode = (p) => fs.statSync(p).mode & 0o777;
            const brainDir = path.join('models', 'private', 'v25');
            audit.log('v25.probe', { ok: true });
            assert.strictEqual(mode(path.join(brainDir, '.audit.json')), 0o600, 'ledger mode');
            assert.strictEqual(mode(path.join(brainDir, '.audit-head.json')), 0o600, 'head mode');
            audit.clear();
            assert.strictEqual(mode(path.join(brainDir, '.audit-tamper.json')), 0o600, 'tamper journal mode');
            console.log('PASS');
        `;
        mustRun(runNode(modeCode, dir), 'S7 audit modes');

        const corruptDir = scratchTree('s7-audit-corrupt');
        const corruptCode = `
            const assert = require('assert');
            const fs = require('fs');
            const path = require('path');
            const audit = require(path.join(${JSON.stringify(ROOT)}, 'lib', 'audit'));
            const mode = (p) => fs.statSync(p).mode & 0o777;
            const brainDir = path.join('models', 'private', 'v25');
            fs.writeFileSync(path.join(brainDir, '.audit.json'), '{not valid json');
            let code = null;
            try { audit.getLedger(); } catch (e) { code = e.code; }
            assert.strictEqual(code, 'E_AUDIT_LEDGER_CORRUPT', 'corrupt ledger did not refuse');
            const evidence = fs.readdirSync(brainDir).filter((f) => /^\\.audit\\.json\\.corrupt-/.test(f));
            assert.strictEqual(evidence.length, 1, 'no corrupt evidence file: ' + JSON.stringify(fs.readdirSync(brainDir)));
            assert.strictEqual(mode(path.join(brainDir, evidence[0])), 0o600, 'corrupt evidence mode');
            assert.strictEqual(mode(path.join(brainDir, '.audit-tamper.json')), 0o600, 'tamper journal mode');
            console.log('PASS');
        `;
        mustRun(runNode(corruptCode, corruptDir), 'S7 corrupt evidence');

        const anchorDir = scratchTree('s7-audit-anchor');
        const anchorCode = `
            const assert = require('assert');
            const fs = require('fs');
            const path = require('path');
            const ROOT = ${JSON.stringify(ROOT)};
            const sink = path.resolve('anchor-sink');
            process.env.VANT_AUDIT_ANCHOR_DIR = sink;
            process.env.VANT_AUDIT_ANCHOR_SINKS = 'file';
            process.env.VANT_AUDIT_HEAD_SECRET = 'v25-audit-head-secret-0123456789abcdef';
            process.env.VANT_TOKEN_SECRET = 'v25-token-secret-0123456789abcdef';
            const anchor = require(path.join(ROOT, 'lib', 'audit-anchor'));
            const pub = anchor.publish(
                { seq: 1, hash: 'a'.repeat(16), count: 1, at: new Date().toISOString() },
                { brainPath: path.resolve('models', 'private', 'v25') });
            assert.ok(pub && pub.published >= 1, 'anchor did not publish: ' + JSON.stringify(pub));
            const file = path.join(sink, 'audit-anchor.jsonl');
            assert.ok(fs.existsSync(file), 'anchor file missing');
            assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, 'anchor file mode');
            console.log('PASS');
        `;
        mustRun(runNode(anchorCode, anchorDir), 'S7 anchor mode');
    });

    await check('S8 two ledger-cap rotations in the same millisecond keep both archives', () => {
        const dir = scratchTree('s8-audit-collision');
        const code = `
            const assert = require('assert');
            const fs = require('fs');
            const path = require('path');
            const audit = require(path.join(${JSON.stringify(ROOT)}, 'lib', 'audit'));
            const realNow = Date.now;
            Date.now = () => 1700000000000;
            const rows = (base) => Array.from({ length: 10000 }, (_, i) => ({ action: 'v25.seed', data: { i: base + i } }));
            audit.batch(rows(0));
            audit.batch(rows(10000));
            audit.batch(rows(20000));
            Date.now = realNow;
            const rotateDir = path.join('models', 'audit-rotate');
            const archives = fs.readdirSync(rotateDir).filter((f) => /^audit-\\d+\\.json$/.test(f)).sort();
            assert.strictEqual(archives.length, 2, 'same-ms cap overwrote an archive: ' + JSON.stringify(archives));
            let total = 0;
            for (const f of archives) {
                const list = JSON.parse(fs.readFileSync(path.join(rotateDir, f), 'utf8'));
                assert.ok(Array.isArray(list));
                total += list.length;
            }
            assert.strictEqual(total, 20000, 'archived rows must sum to 20000, got ' + total);
            console.log('PASS');
        `;
        mustRun(runNode(code, dir), 'S8 archive collision');
    });

    await check('S9 two audit-anchor rotations in the same millisecond keep both files', () => {
        const dir = scratchTree('s9-anchor-rotation');
        const code = `
            const assert = require('assert');
            const fs = require('fs');
            const path = require('path');
            const ROOT = ${JSON.stringify(ROOT)};
            const sink = path.resolve('anchor-sink');
            fs.mkdirSync(sink, { recursive: true });
            const active = path.join(sink, 'audit-anchor.jsonl');
            fs.writeFileSync(active, 'FIRST-ROTATED-MARKER\\n' + 'x'.repeat(4200) + '\\n');
            process.env.VANT_AUDIT_ANCHOR_DIR = sink;
            process.env.VANT_AUDIT_ANCHOR_SINKS = 'file';
            process.env.VANT_AUDIT_ANCHOR_MAX_BYTES = '4096';
            process.env.VANT_AUDIT_HEAD_SECRET = 'v25-audit-head-secret-0123456789abcdef';
            const RealDate = Date;
            class FakeDate extends RealDate {
                constructor(...a) { if (a.length) super(...a); else super('2026-12-31T00:00:00.000Z'); }
                static now() { return RealDate.now(); }
            }
            global.Date = FakeDate;
            const anchor = require(path.join(ROOT, 'lib', 'audit-anchor'));
            const brainPath = path.resolve('models', 'private', 'v25');
            const head = (seq) => ({ seq, hash: String(seq).padStart(16, 'a'), count: seq, at: '2026-12-31T00:00:00.000Z' });
            anchor.publish(head(1), { brainPath });
            fs.appendFileSync(active, 'SECOND-ROTATED-MARKER\\n' + 'y'.repeat(4200) + '\\n');
            anchor.publish(head(2), { brainPath });
            const rotated = fs.readdirSync(sink).filter((f) => f !== 'audit-anchor.jsonl' && /^audit-anchor-.*\\.jsonl$/.test(f));
            assert.strictEqual(rotated.length, 2, 'same-ms anchor rotation overwrote a file: ' + JSON.stringify(rotated));
            const all = rotated.map((f) => fs.readFileSync(path.join(sink, f), 'utf8')).join('\\n');
            assert.ok(all.includes('FIRST-ROTATED-MARKER'), 'first rotated bytes were lost');
            assert.ok(all.includes('SECOND-ROTATED-MARKER'), 'second rotated bytes were lost');
            console.log('PASS');
        `;
        mustRun(runNode(code, dir), 'S9 anchor rotation collision');
    });

    console.log('\n=== T1261-VANT-Q2EP0 wave v25 security: ' + passed + ' passed, ' + failed + ' failed ===');
    if (failures.length) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})();
