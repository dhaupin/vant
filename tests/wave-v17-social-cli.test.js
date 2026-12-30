#!/usr/bin/env node
/**
 * Wave v17 social CLI guard pins (T1228-VANT-QRMDR).
 *
 * These doors used to ignore unknown flags and consume bad values:
 *   O1  `org grant --bogus` persisted the operator grant, and `org config`
 *       ignored unknown flags.
 *   G1  `guest issue --name x --bogus y` minted a token, and `guest list`
 *       ignored unknown flags.
 *   E1  `escrow release <missing>` exited 0 after printing FAILED; invalid
 *       numeric values like `10abc` were truncated by parseFloat; unknown
 *       flags ran reconcile; setting an already-set daily cap reported failure.
 *   M1  `msg leave` printed `Leaving channel` without doing anything, and
 *       `msg` ignored unknown flags.
 *   S1  `skills list --bogus` and `skills remove x --bogus` ignored flags.
 *   F1  `forum list/post --bogus` ignored flags and `post` could publish.
 *   V1  `governance decide/status` ignored flags and could persist flag text.
 *   L1  `leisure list notch` silently used 20; `pursue --duration` without a
 *       value persisted the flag as want text; unknown flags were ignored.
 *   T1  `teams list --bogus` ignored flags, bad subcommands exited 0, and
 *       `teams get <missing>` printed `undefined` with exit 0.
 *   K1  `market skill-gate on --bogus` persisted the gate.
 *   P1  `play --steps nope` reached world.open with NaN; missing flag values
 *       were silently undefined.
 *
 * Run: node tests/wave-v17-social-cli.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = (name) => path.join(ROOT, 'bin', name);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wave17-social-cli-'));
let passed = 0;
let failed = 0;

function fresh() {
    return fs.mkdtempSync(path.join(TMP, 'case-'));
}

function run(bin, args, cwd) {
    return spawnSync(process.execPath, [BIN(bin), ...args], {
        cwd,
        encoding: 'utf8',
        timeout: 30000,
        env: {
            ...process.env,
            VANT_GATE_STRICT: '0',
            VANT_GATE_QUIET: '1',
            VANT_BRAIN: 'wave17',
            VANT_TEST: '1'
        }
    });
}

function output(r) {
    return (r.stdout || '') + (r.stderr || '');
}

function brainConfig(dir) {
    const p = path.join(dir, 'models', 'private', 'wave17', 'config.json');
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

console.log('\nT1228-VANT-QRMDR: social CLI argument and exit truth\n');

check('O1 org grant/config unknown flags refuse before persisting', () => {
    const dir = fresh();
    const g = run('org.js', ['grant', '--bogus'], dir);
    assert.strictEqual(g.status, 2, 'org grant --bogus exit ' + g.status + ': ' + output(g));
    assert(/unknown option/i.test(output(g)), 'refusal not named: ' + output(g));
    assert.strictEqual(brainConfig(dir), null, 'org grant persisted config on refusal');
    const c = run('org.js', ['config', '--set-operator-scopes', 'read', '--bogus'], dir);
    assert.strictEqual(c.status, 2, 'org config --bogus exit ' + c.status);
    assert.strictEqual(brainConfig(dir), null, 'org config persisted config on refusal');
    const s = run('org.js', ['status', '--bogus'], dir);
    assert.strictEqual(s.status, 2, 'org status --bogus exit ' + s.status);
});

check('G1 guest issue/list/revoke unknown flags refuse before minting or revoking', () => {
    const dir = fresh();
    const i = run('guest.js', ['issue', '--name', 'alice', '--bogus', 'x'], dir);
    assert.strictEqual(i.status, 2, 'guest issue --bogus exit ' + i.status + ': ' + output(i));
    assert(/unknown option/i.test(output(i)), 'refusal not named: ' + output(i));
    assert(!fs.existsSync(path.join(dir, 'models', 'private', 'wave17', '.guests.json')), 'guest roster written on refusal');
    const l = run('guest.js', ['list', '--bogus'], dir);
    assert.strictEqual(l.status, 2, 'guest list --bogus exit ' + l.status);
    const r = run('guest.js', ['revoke', 'alice', '--bogus'], dir);
    assert.strictEqual(r.status, 2, 'guest revoke --bogus exit ' + r.status);
});

check('E1 escrow release failure exits 1; bad values/flags refuse; daily unchanged succeeds', () => {
    const dir = fresh();
    const rel = run('escrow.js', ['release', 'missing-id'], dir);
    assert.strictEqual(rel.status, 1, 'escrow release missing exit ' + rel.status);
    assert(/FAILED \(not found\)/.test(output(rel)), 'missing release verdict: ' + output(rel));
    const rec = run('escrow.js', ['reconcile', '--bogus'], dir);
    assert.strictEqual(rec.status, 2, 'escrow reconcile --bogus exit ' + rec.status);
    assert(/unknown option/i.test(output(rec)), 'reconcile refusal: ' + output(rec));
    const cap = run('escrow.js', ['cap', 'ws', 'agent', '10abc'], dir);
    assert.strictEqual(cap.status, 2, 'escrow cap bad number exit ' + cap.status);
    assert(/must be a number/i.test(output(cap)), 'cap bad number message: ' + output(cap));
    const since = run('escrow.js', ['reconcile', '--since'], dir);
    assert.strictEqual(since.status, 2, 'escrow reconcile missing --since exit ' + since.status);
    const daily = run('escrow.js', ['daily', '0'], dir);
    assert.strictEqual(daily.status, 0, 'escrow daily 0 on default cap exit ' + daily.status + ': ' + output(daily));
    assert(/Daily cap already 0/.test(output(daily)), 'daily no-op receipt: ' + output(daily));
});

check('M1 msg leave refuses honestly and unknown flags fail before sending', () => {
    const dir = fresh();
    const leave = run('msg.js', ['leave', 'general'], dir);
    assert.strictEqual(leave.status, 1, 'msg leave exit ' + leave.status);
    assert(/Leave refused/.test(output(leave)), 'msg leave was not refused: ' + output(leave));
    assert(!/Leaving channel/.test(output(leave)), 'msg leave printed fake success');
    const bad = run('msg.js', ['list', '--bogus'], dir);
    assert.strictEqual(bad.status, 2, 'msg list --bogus exit ' + bad.status);
    const extra = run('msg.js', ['read', 'id', 'extra'], dir);
    assert.strictEqual(extra.status, 2, 'msg read extra exit ' + extra.status);
    const send = run('msg.js', ['send', 'bob', 'hi', '--bogus'], dir);
    assert.strictEqual(send.status, 2, 'msg send --bogus exit ' + send.status);
    assert(!fs.existsSync(path.join(dir, 'models', 'private', 'wave17', '.msg.json')), 'msg wrote on refusal');
});

check('S1 skills unknown flags and extra args refuse before remove/list', () => {
    const dir = fresh();
    const bare = run('skills.js', [], dir);
    assert.strictEqual(bare.status, 0, 'bare skills exit ' + bare.status + ': ' + output(bare));
    assert(/Installed skills/.test(output(bare)), 'bare skills lost list output: ' + output(bare));
    const l = run('skills.js', ['list', '--bogus'], dir);
    assert.strictEqual(l.status, 2, 'skills list --bogus exit ' + l.status);
    assert(/unknown option/i.test(output(l)), 'skills refusal: ' + output(l));
    const rm = run('skills.js', ['remove', 'x', '--bogus'], dir);
    assert.strictEqual(rm.status, 2, 'skills remove --bogus exit ' + rm.status);
    const info = run('skills.js', ['info', 'x', 'extra'], dir);
    assert.strictEqual(info.status, 2, 'skills info extra exit ' + info.status);
});

check('F1 forum unknown flags refuse before publishing or reading', () => {
    const dir = fresh();
    const p = run('forum.js', ['post', 'title', 'body', '--bogus'], dir);
    assert.strictEqual(p.status, 2, 'forum post --bogus exit ' + p.status);
    assert(/unknown option/i.test(output(p)), 'forum refusal: ' + output(p));
    const l = run('forum.js', ['list', '--bogus'], dir);
    assert.strictEqual(l.status, 2, 'forum list --bogus exit ' + l.status);
    const d = run('forum.js', ['decisions', 'abc', '--bogus'], dir);
    assert.strictEqual(d.status, 2, 'forum decisions --bogus exit ' + d.status);
    const links = run('forum.js', ['links', 'extra'], dir);
    assert.strictEqual(links.status, 2, 'forum links extra exit ' + links.status);
});

check('V1 governance flags refuse before writing or reading', () => {
    const dir = fresh();
    const d = run('governance.js', ['decide', 'topic', '--bogus'], dir);
    assert.strictEqual(d.status, 2, 'governance decide --bogus exit ' + d.status);
    assert(/unknown option/i.test(output(d)), 'governance refusal: ' + output(d));
    const s = run('governance.js', ['status', 'topic', '--bogus'], dir);
    assert.strictEqual(s.status, 2, 'governance status --bogus exit ' + s.status);
    const extra = run('governance.js', ['list', 'extra'], dir);
    assert.strictEqual(extra.status, 2, 'governance list extra exit ' + extra.status);
    const st = run('governance.js', ['status', 'topic'], dir);
    assert.strictEqual(st.status, 0, 'governance status exit ' + st.status);
    assert(/Allowed: NO/.test(output(st)), 'governance refusal wrote a decision: ' + output(st));
});

check('L1 leisure rejects bad counts and incomplete/unknown flags without persisting', () => {
    const dir = fresh();
    const l = run('leisure.js', ['list', 'notch'], dir);
    assert.strictEqual(l.status, 2, 'leisure list notch exit ' + l.status);
    assert(/positive whole number/i.test(output(l)), 'leisure list message: ' + output(l));
    const p = run('leisure.js', ['pursue', 'read', '--duration'], dir);
    assert.strictEqual(p.status, 2, 'leisure pursue missing --duration exit ' + p.status);
    assert(/needs a value/i.test(output(p)), 'leisure pursue message: ' + output(p));
    const w = run('leisure.js', ['want', 'play', '--bogus'], dir);
    assert.strictEqual(w.status, 2, 'leisure want --bogus exit ' + w.status);
    assert(!fs.existsSync(path.join(dir, 'models', 'private', 'vant', '.leisure.json')), 'leisure ledger written on refusal');
});

check('L2 leisure writes the ledger under the VANT_BRAIN-pinned brain', () => {
    const dir = fresh();
    const r = run('leisure.js', ['want', 'read outside'], dir);
    assert.strictEqual(r.status, 0, 'leisure want exit ' + r.status + ': ' + output(r));
    assert(fs.existsSync(path.join(dir, 'models', 'private', 'wave17', '.leisure.json')),
        'ledger not written under pinned brain: ' + output(r));
    assert(!fs.existsSync(path.join(dir, 'models', 'private', 'vant', '.leisure.json')),
        'ledger leaked into default vant brain');
});

check('T1 teams unknown flags/subcommands refuse; missing org exits 1', () => {
    const dir = fresh();
    const l = run('teams.js', ['list', '--bogus'], dir);
    assert.strictEqual(l.status, 2, 'teams list --bogus exit ' + l.status);
    const d = run('teams.js', ['dept', 'bogus'], dir);
    assert.strictEqual(d.status, 2, 'teams dept bogus exit ' + d.status);
    const g = run('teams.js', ['get', 'nope'], dir);
    assert.strictEqual(g.status, 1, 'teams get missing exit ' + g.status);
    assert(/not found/i.test(output(g)), 'teams get missing message: ' + output(g));
    assert(!/undefined/.test(output(g)), 'teams get printed undefined: ' + output(g));
    const h = run('teams.js', ['create', '--help'], dir);
    assert.strictEqual(h.status, 0, 'teams create --help exit ' + h.status);
});

check('K1 market skill-gate unknown flags refuse before persisting the gate', () => {
    const dir = fresh();
    const on = run('market.js', ['skill-gate', 'on', '--bogus'], dir);
    assert.strictEqual(on.status, 2, 'market skill-gate on --bogus exit ' + on.status);
    assert(/Usage: vant market skill-gate/.test(output(on)), 'market refusal: ' + output(on));
    const cfg = brainConfig(dir);
    assert(!cfg || !cfg.market || cfg.market.skillsEnabled !== true, 'market gate persisted on refusal: ' + JSON.stringify(cfg));
    const bad = run('market.js', ['skill-gate', '--bogus'], dir);
    assert.strictEqual(bad.status, 2, 'market skill-gate --bogus exit ' + bad.status);
    const help = run('market.js', ['skill-gate', '--help'], dir);
    assert.strictEqual(help.status, 0, 'market skill-gate --help exit ' + help.status);
});

check('P1 play rejects missing values and non-positive/bad --steps before opening a world', () => {
    const dir = fresh();
    const bad = run('play.js', ['--door', 'http://127.0.0.1:1', '--steps', 'nope'], dir);
    assert.strictEqual(bad.status, 2, 'play bad steps exit ' + bad.status);
    assert(/positive whole number/i.test(output(bad)), 'play steps message: ' + output(bad));
    const missing = run('play.js', ['--door'], dir);
    assert.strictEqual(missing.status, 2, 'play missing door value exit ' + missing.status);
    assert(/needs a value/i.test(output(missing)), 'play missing message: ' + output(missing));
    const zero = run('play.js', ['--door', 'http://127.0.0.1:1', '--steps', '0'], dir);
    assert.strictEqual(zero.status, 2, 'play zero steps exit ' + zero.status);
});

try {
    fs.rmSync(TMP, { recursive: true, force: true });
} catch (e) { /* tmp */ }
console.log('\n=== wave v17 social CLI: ' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed === 0 && passed > 0 ? 0 : 1);
