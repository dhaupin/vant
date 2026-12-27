#!/usr/bin/env node
/**
 * known-gap-mcp-storage-vaf.test.js (T1156-VANT-RMD21)
 * ====================================================
 * Wave v5 audited gaps:
 *   M1  vant_storage_listRecursive refuses a symlinked target and a symlink
 *       entry inside an otherwise valid directory.
 *   M2  vant_storage_rm refuses a symlink target and does not traverse a
 *       directory containing a symlink to the outside.
 *   M3  vant_storage_cp refuses a symlinked source, a destination under a
 *       symlinked component, and a symlinked destination file.
 *   M4  vant_storage_mkdir refuses a target under a symlinked component.
 *   M5  valid in-root list/cp/mkdir/rm controls still work and outside files
 *       stay untouched.
 *   V1  trust.record runs the real vaf.check object gate and refuses a
 *       too-deep payload with VALIDATION_FAILED; a normal record still lands.
 *   V2  market.list, market.bid and market.trade refuse malformed object input
 *       with VALIDATION_FAILED; a normal listing still returns an id.
 *   V3  hermes.connect refuses a malformed config with VAF_VALIDATION_FAILED;
 *       a normal config still connects.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
const failures = [];

function check(name, cond, detail) {
    if (cond) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failures.push(name + (detail ? ': ' + detail : ''));
        console.log('  \u2717 ' + name + (detail ? ': ' + detail : ''));
    }
}

function runProbe(script, tmp) {
    const res = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        env: { ...process.env, VANT_BRAIN: '', VANT_TEST_PROBE_TMP: tmp },
        encoding: 'utf8',
        timeout: 60000
    });
    const line = String(res.stdout || '').split('\n').find((l) => l.includes('PROBE:'));
    if (res.status !== 0 || !line) {
        throw new Error('probe failed (exit ' + res.status + '): ' + String(res.stderr || res.stdout).slice(-500));
    }
    return JSON.parse(line.slice(line.indexOf('PROBE:') + 'PROBE:'.length));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v5-mcp-vaf-'));
const outside = path.join(tmp, 'outside');
const models = path.join(tmp, 'models');
try {
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret');
    fs.mkdirSync(path.join(models, 'private', 'okdir'), { recursive: true });
    fs.mkdirSync(path.join(models, 'private', 'rmtree'), { recursive: true });
    fs.mkdirSync(path.join(models, 'private', 'nested', 'okdir'), { recursive: true });
    fs.writeFileSync(path.join(models, 'private', 'okdir', 'file.txt'), 'inside');
    fs.writeFileSync(path.join(models, 'private', 'source.txt'), 'source');
    fs.symlinkSync(outside, path.join(models, 'private', 'link'), 'dir');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(models, 'private', 'okdir', 'escape.txt'), 'file');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(models, 'private', 'okdir', 'dest-link.txt'), 'file');
    fs.symlinkSync(outside, path.join(models, 'private', 'rmtree', 'escape-dir'), 'dir');

    const mcpProbe = `
        const fs = require('fs');
        const path = require('path');
        const ROOT = ${JSON.stringify(ROOT)};
        const tmp = process.env.VANT_TEST_PROBE_TMP;
        process.chdir(tmp);
        require(path.join(ROOT, 'lib', 'sudo')).can = () => true;
        const mcp = require(path.join(ROOT, 'lib', 'mcp'));
        const call = async (name, args) => {
            try { return { ok: true, res: await mcp.methods.get(name).handler(args) }; }
            catch (e) { return { ok: false, code: e && e.code, message: String((e && e.message) || e).slice(0, 160) }; }
        };
        (async () => {
            const out = {};
            out.listLink = await call('vant_storage_listRecursive', { dir: 'private/link' });
            out.listNestedLink = await call('vant_storage_listRecursive', { dir: 'private/okdir' });
            out.rmLink = await call('vant_storage_rm', { path: 'private/link', recursive: true });
            out.rmTreeLink = await call('vant_storage_rm', { path: 'private/rmtree', recursive: true });
            out.cpSrcLink = await call('vant_storage_cp', { src: 'private/link', dest: 'public/copy' });
            out.cpDestLinkDir = await call('vant_storage_cp', { src: 'private/source.txt', dest: 'private/link/new.txt' });
            out.cpDestLinkFile = await call('vant_storage_cp', { src: 'private/source.txt', dest: 'private/okdir/dest-link.txt' });
            out.mkdirLink = await call('vant_storage_mkdir', { dir: 'private/link/newdir' });
            out.controlMkdir = await call('vant_storage_mkdir', { dir: 'private/control' });
            out.controlCp = await call('vant_storage_cp', { src: 'private/source.txt', dest: 'private/control/copied.txt' });
            out.controlList = await call('vant_storage_listRecursive', { dir: 'private/control' });
            out.controlRm = await call('vant_storage_rm', { path: 'private/control', recursive: true });
            out.outsideSecret = fs.readFileSync(path.join(tmp, 'outside', 'secret.txt'), 'utf8');
            out.outsideNewExists = fs.existsSync(path.join(tmp, 'outside', 'new.txt'))
                || fs.existsSync(path.join(tmp, 'outside', 'newdir'));
            console.log('PROBE:' + JSON.stringify(out));
        })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
    `;
    const m = runProbe(mcpProbe, tmp);
    const symlink = 'SECURITY_SYMLINK_ATTACK';
    check('M1 listRecursive refuses a symlinked target', m.listLink.ok === false && m.listLink.code === symlink, JSON.stringify(m.listLink));
    check('M1 listRecursive refuses a nested symlink entry', m.listNestedLink.ok === false && m.listNestedLink.code === symlink, JSON.stringify(m.listNestedLink));
    check('M2 rm refuses a symlink target', m.rmLink.ok === false && m.rmLink.code === symlink, JSON.stringify(m.rmLink));
    check('M2 rm refuses to traverse a directory containing a symlink', m.rmTreeLink.ok === false && m.rmTreeLink.code === symlink, JSON.stringify(m.rmTreeLink));
    check('M3 cp refuses a symlinked source', m.cpSrcLink.ok === false && m.cpSrcLink.code === symlink, JSON.stringify(m.cpSrcLink));
    check('M3 cp refuses a destination under a symlinked component', m.cpDestLinkDir.ok === false && m.cpDestLinkDir.code === symlink, JSON.stringify(m.cpDestLinkDir));
    check('M3 cp refuses a symlinked destination file', m.cpDestLinkFile.ok === false && m.cpDestLinkFile.code === symlink, JSON.stringify(m.cpDestLinkFile));
    check('M4 mkdir refuses a target under a symlinked component', m.mkdirLink.ok === false && m.mkdirLink.code === symlink, JSON.stringify(m.mkdirLink));
    check('M5 mkdir control works', m.controlMkdir.ok === true && m.controlMkdir.res.created.endsWith(path.join('private', 'control')));
    check('M5 cp control works', m.controlCp.ok === true && m.controlCp.res.copied.endsWith(path.join('private', 'source.txt')));
    check('M5 listRecursive control lists the copied file', m.controlList.ok === true && m.controlList.res.entries.some((e) => e.path.endsWith('copied.txt') && e.type === 'file'));
    check('M5 rm control removes the directory', m.controlRm.ok === true && m.controlRm.res.removed.endsWith(path.join('private', 'control')));
    check('M5 outside files stay untouched', m.outsideSecret === 'outside-secret' && m.outsideNewExists === false, JSON.stringify({ outsideSecret: m.outsideSecret, outsideNewExists: m.outsideNewExists }));

    const vafProbe = `
        const path = require('path');
        const ROOT = ${JSON.stringify(ROOT)};
        process.chdir(process.env.VANT_TEST_PROBE_TMP);
        const deep = (n) => { let o = { leaf: 'x' }; for (let i = 0; i < n; i++) o = { nested: o }; return o; };
        const longKey = 'k'.repeat(201);
        (async () => {
            const out = {};
            const trust = require(path.join(ROOT, 'lib', 'trust'));
            out.trustBad = trust.record('v5-e1', 'delegate', { positive: true, ...deep(12) });
            out.trustOk = trust.record('v5-e1', 'delegate', { positive: true });
            const market = require(path.join(ROOT, 'lib', 'market'));
            const ctx = { agentId: 'v5-market-probe', consentGiven: true };
            out.marketListBad = await market.list('knowledge', { title: 'ok', [longKey]: 'x' }, ctx);
            out.marketBidBad = await market.bid('t', { [longKey]: 'x' }, ctx);
            out.marketTradeBad = await market.trade({ [longKey]: 'x' }, 'buyer', ctx);
            out.marketListOk = await market.list('knowledge', { title: 'ok', summary: 'ok', seller: 's', price: 1 }, ctx);
            const { HermesConnector } = require(path.join(ROOT, 'lib', 'connectors', 'hermes'));
            const bad = new HermesConnector();
            bad.config = { hermesPath: 'x', host: 'localhost', port: 3457, [longKey]: 'x' };
            try { await bad.connect(); out.hermesBad = { ok: true }; }
            catch (e) { out.hermesBad = { ok: false, code: e && e.code, message: String((e && e.message) || e).slice(0, 160) }; }
            const okH = new HermesConnector();
            try { await okH.connect(); out.hermesOk = { connected: okH.connected }; }
            catch (e) { out.hermesOk = { connected: false, code: e && e.code, message: String((e && e.message) || e).slice(0, 160) }; }
            console.log('PROBE:' + JSON.stringify(out));
        })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
    `;
    const v = runProbe(vafProbe, tmp);
    check('V1 trust.record refuses a malformed payload via VAF', v.trustBad.code === 'VALIDATION_FAILED' && /depth/i.test(v.trustBad.error || ''), JSON.stringify(v.trustBad));
    check('V1 trust.record valid control still lands', v.trustOk && typeof v.trustOk.score === 'number' && v.trustOk.code === undefined, JSON.stringify(v.trustOk));
    check('V2 market.list refuses malformed input via VAF', v.marketListBad.code === 'VALIDATION_FAILED', JSON.stringify(v.marketListBad));
    check('V2 market.bid refuses malformed input via VAF', v.marketBidBad.code === 'VALIDATION_FAILED', JSON.stringify(v.marketBidBad));
    check('V2 market.trade refuses malformed input via VAF', v.marketTradeBad.code === 'VALIDATION_FAILED', JSON.stringify(v.marketTradeBad));
    check('V2 market.list valid control returns a listing id', !!(v.marketListOk && v.marketListOk.id), JSON.stringify(v.marketListOk));
    check('V3 hermes.connect refuses malformed config via VAF', v.hermesBad && v.hermesBad.ok === false && v.hermesBad.code === 'VAF_VALIDATION_FAILED', JSON.stringify(v.hermesBad));
    check('V3 hermes.connect valid control connects', !!(v.hermesOk && v.hermesOk.connected), JSON.stringify(v.hermesOk));
} finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best-effort */ }
}

console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
