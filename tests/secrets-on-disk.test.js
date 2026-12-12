#!/usr/bin/env node
/**
 * Secrets on disk (vant#599).
 *
 * MEASURED on the tree before this change (a private brain config.json holding
 * mcp.apiKey, chmod 0644):
 *
 *   mode after read : 644       (unchanged)
 *   warnings        : 0         (silent read of a group/other-readable secret)
 *   vant config get mcp.apiKey  ->  mcp.apiKey=sk-l****   (first 4 chars printed)
 *   vant config get mcp.apiKey --reveal -> same line, exit 0  (flag silently ignored)
 *   keychain path   : none (no VANT_KEYCHAIN, no platform lookup)
 *
 * THE FIX, and what each half is: the READ side now WARNS and names the exact
 * fix, and never rewrites the operator's file (a read that chmods is a write in
 * disguise). 0600 stays the WRITE contract, where the storage layer pins it.
 * `maskIfSecret` prints no fragment of the value at all. `--reveal` is the one
 * plain-text path and it needs an interactive confirm; a piped/CI read refuses.
 * The OS keychain is an OPTIONAL, opt-in backend (`VANT_KEYCHAIN=1`) that asks
 * the platform's own tool - no new dependency, and a missing tool/entry just
 * falls through to the other sources.
 *
 * DISCRIMINATION, stated honestly. S1/S3/S4/S10 are CONTROLS that hold on both
 * trees: a loose file still reads, an owner-only file stays quiet, a stricter
 * 0400 is never widened, and a write replaces a loose mode with 0600. The pins
 * that FAIL pre-fix are S2 (no warning existed), S5 (the old mask was
 * `sk-l****`), S6/S7 (the CLI leaked a fragment and ignored `--reveal`), and
 * S8/S9, which fail by ABSENCE - neither `keychainSecret` nor `VANT_KEYCHAIN`
 * existed before this change.
 *
 * Run: node tests/secrets-on-disk.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'config.js');
const VALUE = 'sk-live-SECRET-999';
const FRAGMENT = VALUE.slice(0, 4);

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + extra : '')); }
}
function modeOf(p) { return (fs.statSync(p).mode & 0o777).toString(8); }

// A throwaway install root: models/private/<brain>/config.json, no repo state.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-599-'));
const repoCwd = process.cwd();
function brainDir(name) {
    const dir = path.join(TMP, 'models', 'private', name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}
function writeConfig(name, mode) {
    const f = path.join(brainDir(name), 'config.json');
    fs.writeFileSync(f, JSON.stringify({ mcp: { apiKey: VALUE } }), 'utf8');
    fs.chmodSync(f, mode);
    return f;
}
// config's brain resolution is anchored when the module loads, so chdir first.
process.chdir(TMP);
const config = require(path.join(ROOT, 'lib', 'config'));
const audit = require(path.join(ROOT, 'lib', 'audit'));

console.log('\n\ud83d\udd10 SECRETS ON DISK (#599)\n');

// ---------------------------------------------------------------- S1/S2 ---
// A 0644 secret file still READS (the value is not held hostage), but the read
// now names the mode and the exact fix.
{
    const f = writeConfig('mode-loose', 0o644);
    const seen = [];
    const orig = audit.warn;
    audit.warn = (m) => { seen.push(String(m)); };
    let value = null, err = null;
    try { value = config.get('mcp.apiKey', null, { brain: 'mode-loose' }); } catch (e) { err = e.message; }
    audit.warn = orig;
    ok('S1 control: a 0644 secret file still reads (the value is not silently lost)', value === VALUE && !err,
        JSON.stringify({ value, err }));
    ok('S2 the same read WARNS, names the mode and the exact fix (chmod 600), and does not rewrite the file',
        seen.length === 1 && /mode 0644/.test(seen[0]) && /chmod 600/.test(seen[0]) && seen[0].includes(f)
        && modeOf(f) === '644',
        JSON.stringify({ seen, mode: modeOf(f) }));
}

// ---------------------------------------------------------------- S3/S4 ---
// Owner-only is the whole test: 0600 is quiet, and a stricter 0400 is never
// widened by a read (the mode is the operator's, never loosened).
{
    const f600 = writeConfig('mode-owner', 0o600);
    const seen = [];
    const orig = audit.warn;
    audit.warn = (m) => { seen.push(String(m)); };
    const v600 = config.get('mcp.apiKey', null, { brain: 'mode-owner' });
    audit.warn = orig;
    ok('S3 control: a 0600 file reads with no warning and keeps its mode',
        v600 === VALUE && seen.length === 0 && modeOf(f600) === '600', JSON.stringify({ seen, mode: modeOf(f600) }));

    const f400 = writeConfig('mode-strict', 0o400);
    const seen2 = [];
    audit.warn = (m) => { seen2.push(String(m)); };
    const v400 = config.get('mcp.apiKey', null, { brain: 'mode-strict' });
    audit.warn = orig;
    ok('S4 a stricter 0400 file is never widened (a read cannot loosen a mode)',
        v400 === VALUE && seen2.length === 0 && modeOf(f400) === '400', JSON.stringify({ seen2, mode: modeOf(f400) }));
}

// ---------------------------------------------------------------- S5 ---
// The masked form prints NO part of the secret.
{
    const masked = config.maskIfSecret('mcp.apiKey', VALUE);
    ok('S5 maskIfSecret prints no fragment of the value (the old mask was ' + FRAGMENT + '****)',
        masked === '****' && !String(masked).includes(FRAGMENT), JSON.stringify(masked));
    ok('S5b a non-secret key is still returned as-is, and a non-string secret does not throw',
        config.maskIfSecret('plain.key', 'ok') === 'ok' && config.maskIfSecret('github.token', 12345) === '****');
}

// ---------------------------------------------------------------- S6/S7 ---
// The CLI: masked by default, and `--reveal` refuses when nobody can confirm.
function runCli(args, env) {
    return spawnSync(process.execPath, [CLI].concat(args), {
        cwd: TMP,
        env: Object.assign({}, process.env, { VANT_BRAIN: 'cli-secret' }, env || {}),
        encoding: 'utf8',
        timeout: 30000,
        input: ''                       // a pipe, not a TTY: the CI case
    });
}
{
    writeConfig('cli-secret', 0o600);
    const masked = runCli(['get', 'mcp.apiKey']);
    ok('S6 `vant config get` masks the secret and prints no fragment, exit 0',
        masked.status === 0 && /mcp\.apiKey=\*{4}/.test(masked.stdout) && !masked.stdout.includes(FRAGMENT)
        && !masked.stdout.includes(VALUE), JSON.stringify({ status: masked.status, out: masked.stdout }));

    const revealed = runCli(['get', 'mcp.apiKey', '--reveal']);
    ok('S7 `--reveal` on a pipe REFUSES (exit 2) and never prints the key: a reveal needs a human',
        revealed.status === 2 && !revealed.stdout.includes(VALUE) && !revealed.stdout.includes(FRAGMENT)
        && /interactive terminal/.test(revealed.stderr),
        JSON.stringify({ status: revealed.status, out: revealed.stdout, err: revealed.stderr }));
    ok('S7b the refusal names a usable alternative for a scripted read',
        /node -e/.test(revealed.stderr) || /models\/private/.test(revealed.stderr), JSON.stringify(revealed.stderr));
}

// ---------------------------------------------------------------- S8/S9 ---
// The OS keychain is OPTIONAL: off unless VANT_KEYCHAIN=1, and then it asks the
// platform tool. Probed in a CHILD so the resolver's 30s cache cannot leak
// between pins.
{
    const tool = process.platform === 'darwin' ? 'security' : 'secret-tool';
    const binDir = path.join(TMP, 'fake-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const stub = path.join(binDir, tool);
    fs.writeFileSync(stub, '#!/bin/sh\nprintf %s "sk-from-keychain"\n', { mode: 0o755 });
    const childEnv = Object.assign({}, process.env, { PATH: binDir + path.delimiter + process.env.PATH });
    delete childEnv.VANT_AUTH_KEY; delete childEnv.VANT_API_KEY; delete childEnv.VANT_MCP_API_KEY;
    delete childEnv.VANT_KEYCHAIN; delete childEnv.VANT_BRAIN; delete childEnv.GITHUB_TOKEN;

    const probe = (extraEnv) => {
        const src = [
            'const c = require(' + JSON.stringify(path.join(ROOT, 'lib', 'config')) + ');',
            'process.stdout.write(JSON.stringify({ key: c.resolveAuthKey(), source: c.authPosture().source, hasFn: typeof c.keychainSecret }));'
        ].join('\n');
        const r = spawnSync(process.execPath, ['-e', src], {
            cwd: TMP, env: Object.assign({}, childEnv, extraEnv || {}), encoding: 'utf8', timeout: 30000
        });
        try { return JSON.parse(r.stdout); } catch (e) { return { parseError: String(r.stdout) + String(r.stderr) }; }
    };

    const off = probe({});
    ok('S8 control: with VANT_KEYCHAIN unset the resolver answers no key (nothing is spawned)',
        off.key === null && off.hasFn === 'function', JSON.stringify(off));

    const on = probe({ VANT_KEYCHAIN: '1' });
    ok('S9 VANT_KEYCHAIN=1 reads the key from the platform tool and names the source',
        on.key === 'sk-from-keychain' && /OS keychain \(VANT_KEYCHAIN\)/.test(String(on.source)),
        JSON.stringify(on));

    const missing = probe({ VANT_KEYCHAIN: '1', PATH: path.join(TMP, 'no-such-bin') });
    ok('S9b a missing keychain tool is a quiet fall-through, never a crash',
        missing.key === null && !missing.parseError, JSON.stringify(missing));
}

// ---------------------------------------------------------------- S10 ---
// The write contract: config set never leaves a secret file looser than 0600,
// even when the file on disk was 0644 before the write.
{
    const name = 'write-mode';
    const dir = brainDir(name);
    const f = path.join(dir, 'config.json');
    fs.writeFileSync(f, JSON.stringify({ mcp: { apiKey: 'old' } }), 'utf8');
    fs.chmodSync(f, 0o644);
    const saved = config.saveBrainConfig(name, { mcp: { apiKey: VALUE } });
    ok('S10 control: a write replaces a 0644 secret file with 0600',
        saved === true && modeOf(f) === '600' && JSON.parse(fs.readFileSync(f, 'utf8')).mcp.apiKey === VALUE,
        JSON.stringify({ saved, mode: modeOf(f) }));
}

process.chdir(repoCwd);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n--- RESULTS ---');
console.log('  Passed:  ' + pass);
console.log('  Failed:  ' + fail);
process.exit(fail > 0 ? 1 : 0);
