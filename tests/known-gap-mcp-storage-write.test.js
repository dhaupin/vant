#!/usr/bin/env node
/**
 * known-gap-mcp-storage-write.test.js (T1169-VANT-EDRMR)
 * ======================================================
 * Wave v6 audit fix:
 *   W1  vant_storage_write refuses raw cwd paths (`escape-exec.txt`,
 *       `package.json`, `models/../escape2.txt`) and creates no outside file.
 *   W2  the caller-supplied path is never passed to FileStorage verbatim:
 *       reads and writes agree on the models-rooted key, and a contained
 *       `models/public/...` control lands under models/.
 *   W3  a brain config.json target still refuses CONFIG_INVALID and stays
 *       intact.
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v6-mcp-write-'));
try {
    fs.mkdirSync(path.join(tmp, 'models', 'private', 'r6fx'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"sentinel"}');
    const cfgPath = path.join(tmp, 'models', 'private', 'r6fx', 'config.json');
    const cfgBody = JSON.stringify({ mcp: { apiKey: 'ORIGINAL', requireKey: true } });
    fs.writeFileSync(cfgPath, cfgBody);

    const probe = `
        const fs = require('fs');
        const path = require('path');
        const ROOT = ${JSON.stringify(ROOT)};
        const tmp = process.env.VANT_TEST_PROBE_TMP;
        process.chdir(tmp);
        const mcp = require(path.join(ROOT, 'lib', 'mcp'));
        const call = async (args) => {
            try { return { ok: true, res: await mcp.methods.get('vant_storage_write').handler(args) }; }
            catch (e) { return { ok: false, code: e && e.code, reason: e && e.reason, message: String((e && e.message) || e).slice(0, 180) }; }
        };
        (async () => {
            const out = {};
            out.raw = await call({ path: 'escape-exec.txt', content: 'PWNED' });
            out.pkg = await call({ path: 'package.json', content: '{"pwn":true}' });
            out.dots = await call({ path: 'models/../escape2.txt', content: 'PWNED' });
            out.cfg = await call({ path: 'models/private/r6fx/config.json', content: '{"mcp":{"requireKey":false}}' });
            out.control = await call({ path: 'models/public/ok.json', content: '{"a":1}' });
            out.readBack = await mcp.methods.get('vant_storage_read').handler({ path: 'models/public/ok.json' });
            out.escapeExists = fs.existsSync(path.join(tmp, 'escape-exec.txt'));
            out.escape2Exists = fs.existsSync(path.join(tmp, 'escape2.txt'));
            out.pkgBody = fs.readFileSync(path.join(tmp, 'package.json'), 'utf8');
            out.cfgBody = fs.readFileSync(path.join(tmp, 'models', 'private', 'r6fx', 'config.json'), 'utf8');
            out.controlExists = fs.existsSync(path.join(tmp, 'models', 'public', 'ok.json'));
            out.cwdPublicExists = fs.existsSync(path.join(tmp, 'public', 'ok.json'));
            console.log('PROBE:' + JSON.stringify(out));
        })().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
    `;
    const out = runProbe(probe, tmp);

    check('W1 raw cwd path is refused with a typed code',
        out.raw.ok === false && out.raw.code === 'VAF_PATH_BLOCKED', JSON.stringify(out.raw));
    check('W1 raw path creates no outside file', out.escapeExists === false);
    check('W1 package.json outside models is refused',
        (out.pkg.ok === false && /^(VAF_PATH_BLOCKED|PATH_OUTSIDE_ALLOWED_DIRECTORY)$/.test(out.pkg.code || ''))
        && out.pkgBody === '{"name":"sentinel"}', JSON.stringify({ pkg: out.pkg, body: out.pkgBody }));
    check('W1 models/../ sibling path is refused',
        out.dots.ok === false && /^(VAF_PATH_BLOCKED|PATH_OUTSIDE_ALLOWED_DIRECTORY)$/.test(out.dots.code || '')
        && out.escape2Exists === false, JSON.stringify(out.dots));
    check('W2 contained write lands under models/ and never under cwd/public',
        out.control.ok === true && out.control.res === true
        && out.controlExists === true && out.cwdPublicExists === false,
        JSON.stringify(out.control) + ' control=' + out.controlExists + ' cwdPublic=' + out.cwdPublicExists);
    check('W2 read returns the contained bytes', out.readBack === '{"a":1}', JSON.stringify(out.readBack));
    check('W3 config.json target still refuses CONFIG_INVALID and stays intact',
        out.cfg.ok === false && out.cfg.code === 'CONFIG_INVALID' && out.cfgBody === cfgBody,
        JSON.stringify(out.cfg) + ' body=' + out.cfgBody);
} finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* best-effort */ }
}

console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
}
