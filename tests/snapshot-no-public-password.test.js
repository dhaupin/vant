#!/usr/bin/env node
/**
 * `vant snapshot` must not encrypt a user's stone with a public default or
 * name the agent `axolotl`.
 *
 * The stones-free package dogfood found `bin/snapshot.js` still carried
 * `DEFAULT_AGENT = 'axolotl'` and `DEFAULT_PASSWORD = 'axolotl2026'`: a bare
 * `vant snapshot` keyed the first stone with a password anyone can read in the
 * source. Now the password must come from `--password`, `VANT_BRAIN_PASSWORD`
 * or an interactive prompt, and a non-interactive run with none refuses with
 * instructions. The default agent is the resolved active brain.
 *
 * Run: node tests/snapshot-no-public-password.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SNAPSHOT = path.join(ROOT, 'bin', 'snapshot.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-snapshot-pw-'));

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

function run(args, cwd, env) {
    return spawnSync(process.execPath, [SNAPSHOT, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, {
            VANT_GATE_QUIET: '1',
            VANT_BRAIN: '',
            VANT_BRAIN_PASSWORD: ''
        }, env || {})
    });
}

function project(name) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(path.join(dir, 'models', 'private', name), { recursive: true });
    fs.mkdirSync(path.join(dir, 'models', 'public', name), { recursive: true });
    fs.writeFileSync(path.join(dir, 'models', 'private', name, 'identity.md'), '# identity\n\nmarker ' + name + '\n');
    fs.writeFileSync(path.join(dir, 'models', 'state.json'), JSON.stringify({ stack: [name], currentBrain: name }) + '\n');
    return dir;
}

function svgFiles(dir) {
    const out = [];
    const walk = (d) => {
        if (!fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name.endsWith('.svg')) out.push(p);
        }
    };
    walk(dir);
    return out;
}

try {
    test('N1 no-password non-interactive run refuses, names the ways to supply one, and mints nothing', () => {
        const dir = project('river');
        const r = run([], dir);
        const out = (r.stdout || '') + (r.stderr || '');
        assert.notStrictEqual(r.status, 0, 'expected a refusal, got exit ' + r.status + ': ' + out.slice(-300));
        assert.ok(/Password required/.test(out), 'refusal does not say Password required: ' + out.slice(-300));
        assert.ok(/--password/.test(out), 'refusal does not name --password: ' + out.slice(-300));
        assert.ok(/VANT_BRAIN_PASSWORD/.test(out), 'refusal does not name VANT_BRAIN_PASSWORD: ' + out.slice(-300));
        assert.ok(/terminal|prompt/i.test(out), 'refusal does not name the interactive prompt: ' + out.slice(-300));
        assert.ok(!/axolotl2026/.test(out), 'refusal mentions the public default password');
        assert.deepStrictEqual(svgFiles(path.join(dir, 'models')), [], 'a refused snapshot still wrote a stone');
    });

    test('N2 an env password mints under the resolved brain name, not the removed axolotl default', () => {
        const dir = project('river');
        const r = run([], dir, { VANT_BRAIN_PASSWORD: 'user-secret-pw' });
        const out = (r.stdout || '') + (r.stderr || '');
        assert.strictEqual(r.status, 0, 'snapshot exited ' + r.status + ': ' + out.slice(-400));
        const boot = path.join(dir, 'models', 'public', 'river', 'boot');
        assert.ok(fs.existsSync(path.join(boot, 'river-p_user-secret-pw.svg')),
            'expected river-p_user-secret-pw.svg; stones: ' + JSON.stringify(svgFiles(path.join(dir, 'models'))));
        assert.ok(!fs.existsSync(path.join(boot, 'axolotl-p_user-secret-pw.svg')),
            'the default agent is still axolotl');
        assert.ok(!/axolotl2026/.test(out), 'output mentions the public default password');
    });

    test('N3 --help no longer advertises an axolotl default or the old password fallbacks', () => {
        const r = run(['--help'], ROOT);
        const out = (r.stdout || '') + (r.stderr || '');
        assert.strictEqual(r.status, 0, 'help exited ' + r.status + ': ' + out.slice(-300));
        assert.ok(!/default: axolotl|axolotl2026|agent convention|lib\/secret/.test(out),
            'help still advertises the old defaults: ' + out.slice(0, 600));
        assert.ok(/VANT_BRAIN_PASSWORD, then interactive prompt/.test(out), 'help does not name the password chain');
        assert.ok(/default: the active brain/.test(out), 'help does not say the agent defaults to the active brain');
    });
} finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* scratch */ }
}

console.log(`\n=== snapshot no-public-password: ${passed} passed, ${failed} failed ===`);
process.exit(failed === 0 && passed > 0 ? 0 : 1);
