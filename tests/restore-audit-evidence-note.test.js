// A user who restores the shipped stone and then runs `vant doctor` meets a
// red critical `audit-chain` check: the payload's ledger rows replace this
// install's, so the tamper detector records a tear. The failure is honest but
// unexplained - the operator did exactly what the boot log told them to.
//
// The restore now says why, once, and names the command that clears it. These
// pins grade both directions: the line appears when evidence is REPLACED, and
// stays away when there was nothing to replace (a fresh restore) - a warning
// that fired on every restore would be noise nobody reads.
//
// Run: node tests/restore-audit-evidence-note.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const NOTE = /replaced this install's audit evidence/;

let pass = 0;
let fail = 0;
function pin(name, fn) {
    try {
        fn();
        pass += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        fail += 1;
        console.log('  \u2717 ' + name + ' :: ' + (e && e.message));
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

let seq = 0;
function dir() {
    seq += 1;
    const d = path.join(ROOT, '.agent_tmp', 'restore-note-' + process.pid + '-' + seq);
    fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(path.join(d, 'models', 'private', 'wb'), { recursive: true });
    fs.writeFileSync(path.join(d, 'models', 'state.json'),
        JSON.stringify({ stack: ['wb'], currentBrain: 'wb' }));
    return d;
}
function seedBrain(d) {
    fs.writeFileSync(path.join(d, 'models', 'private', 'wb', 'identity.md'), '# Identity\n\nNAME: wb\n');
    fs.writeFileSync(path.join(d, 'models', 'private', 'wb', '.audit.json'),
        JSON.stringify({ version: '1.0', entries: [{ seq: 1, action: 'seed', timestamp: '2026-01-01T00:00:00.000Z' }] }));
}
function run(argv, cwd) {
    const env = { ...process.env, VANT_BRAIN: 'wb', VANT_GATE_STRICT: '0' };
    delete env.VANT_LOG_LEVEL;
    const r = spawnSync(process.execPath, argv, { cwd, env, encoding: 'utf8', timeout: 120000 });
    if (r.error) throw new Error('spawn failed: ' + r.error.message);
    return { code: r.status, text: String(r.stdout || '') + String(r.stderr || '') };
}
function mintStone() {
    const d = dir();
    seedBrain(d);
    const stone = path.join(d, 'wb-stone.svg');
    const out = run([VANT, 'horcrux', 'create', stone, 'pw-test', '--brains', 'wb'], d);
    assert(fs.existsSync(stone), 'fixture stone was not minted: ' + out.text.slice(-300));
    return { stone, dir: d };
}

const { stone } = mintStone();

pin('A1 a restore that REPLACES audit evidence names the cause and the ack', () => {
    const d = dir();
    seedBrain(d);                               // this install already has a ledger
    try {
        const r = run([VANT, 'horcrux', 'restore', stone, 'pw-test'], d);
        assert(r.code === 0, 'restore exit ' + r.code + ': ' + r.text.slice(-300));
        const hits = r.text.match(NOTE) || [];
        assert(hits.length === 1, 'expected exactly one note, got ' + hits.length);
        assert(/vant audit tamper-status --ack/.test(r.text), 'the note must name the clearing command');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

pin('A2 a restore into an empty install says nothing (nothing was replaced)', () => {
    const d = dir();                            // state.json only: no .audit.json
    try {
        const r = run([VANT, 'horcrux', 'restore', stone, 'pw-test'], d);
        assert(r.code === 0, 'restore exit ' + r.code + ': ' + r.text.slice(-300));
        assert(!NOTE.test(r.text), 'a fresh restore must not warn about replaced evidence');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

pin('A3 the restore still lands the brain files in both cases', () => {
    const d = dir();
    seedBrain(d);
    fs.writeFileSync(path.join(d, 'models', 'private', 'wb', 'identity.md'), '# Identity\n\nNAME: replaced-by-restore\n');
    try {
        const r = run([VANT, 'horcrux', 'restore', stone, 'pw-test'], d);
        assert(r.code === 0, 'restore exit ' + r.code);
        const body = fs.readFileSync(path.join(d, 'models', 'private', 'wb', 'identity.md'), 'utf8');
        assert(/NAME: wb/.test(body), 'the payload content must land over the local copy, got: ' + body.slice(0, 80));
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

console.log('\n' + (fail === 0 ? '\u2713 ' : '\u2717 ') + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail === 0 ? 0 : 1;
