// The gather caps a body at 100000 bytes and still ships the file, so a record
// that size arrives cut mid-token. Measured on the shipped stone: the guest
// roster AND a brain's audit ledger arrive that way, and the audit one leaves
// `vant health` FAIL and every later audit write refusing.
//
// The guard is JSON-only and exact-cap: a cut markdown body is still readable
// prose and must land, and an intact JSON file of the same size must land.
//
// Run: node tests/restore-cut-json-guard.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VANT = path.join(ROOT, 'bin', 'vant.js');
const CAP = 100000;

let pass = 0;
let fail = 0;
function pin(name, fn) {
    try { fn(); pass += 1; console.log('  \u2713 ' + name); }
    catch (e) { fail += 1; console.log('  \u2717 ' + name + ' :: ' + (e && e.message)); }
}
function assert(c, m) { if (!c) throw new Error(m); }

let seq = 0;
function fixture(extra) {
    seq += 1;
    const d = path.join(ROOT, '.agent_tmp', 'cut-guard-' + process.pid + '-' + seq);
    fs.rmSync(d, { recursive: true, force: true });
    const brain = path.join(d, 'models', 'private', 'wb');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(d, 'models', 'state.json'), JSON.stringify({ stack: ['wb'], currentBrain: 'wb' }));
    fs.writeFileSync(path.join(brain, 'identity.md'), '# Identity\n\nNAME: wb\n');
    for (const [name, body] of Object.entries(extra || {})) fs.writeFileSync(path.join(brain, name), body);
    return d;
}
function run(argv, cwd) {
    const env = { ...process.env, VANT_BRAIN: 'wb', VANT_GATE_STRICT: '0' };
    delete env.VANT_LOG_LEVEL;
    const r = spawnSync(process.execPath, argv, { cwd, env, encoding: 'utf8', timeout: 120000 });
    if (r.error) throw new Error('spawn failed: ' + r.error.message);
    return { code: r.status, text: String(r.stdout || '') + String(r.stderr || '') };
}
function mint(extra) {
    const d = fixture(extra);
    const stone = path.join(d, 'stone.svg');
    const out = run([VANT, 'horcrux', 'create', stone, 'pw-test', '--brains', 'wb'], d);
    assert(fs.existsSync(stone), 'stone not minted: ' + out.text.slice(-300));
    return stone;
}
// A body cut at EXACTLY the cap: JSON ends mid-token.
function cutJson(head) { return (head + 'x'.repeat(CAP)).slice(0, CAP); }

const cutAuditStone = mint({ '.audit.json': cutJson('{"version":"1.0","entries":[{"seq":1,"action":"') });
// Exactly the cap and valid: the guard must not judge a body by its size alone.
const intactRoster = (() => {
    const base = JSON.stringify({ guests: [], pendingPairing: null });
    return base + ' '.repeat(CAP - base.length);
})();
const intactStone = mint({ '.guests.json': intactRoster });
const cutMdStone = mint({ 'learnings.md': ('# Learnings\n\n' + 'prose '.repeat(20000)).slice(0, CAP) });

pin('A1 a JSON record cut at the cap is left out, and named', () => {
    const d = fixture(null);
    try {
        const r = run([VANT, 'horcrux', 'restore', cutAuditStone, 'pw-test'], d);
        assert(r.code === 0, 'restore exit ' + r.code + ': ' + r.text.slice(-300));
        assert(/Left out \.audit\.json \(wb\)/.test(r.text), 'the line must name the file and brain');
        assert(/exactly 100000 bytes/.test(r.text), 'and the cap');
        // The restore writes its own audit rows, so a fresh ledger is expected -
        // what must not be there is the 100000-byte cut copy.
        const landed = path.join(d, 'models', 'private', 'wb', '.audit.json');
        if (fs.existsSync(landed)) {
            assert(fs.statSync(landed).size !== CAP, 'the cut copy must not be written');
            JSON.parse(fs.readFileSync(landed, 'utf8'));
        }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

pin('A2 an intact JSON record of the same size still lands (no over-reach)', () => {
    const d = fixture(null);
    try {
        const r = run([VANT, 'horcrux', 'restore', intactStone, 'pw-test'], d);
        assert(r.code === 0, 'restore exit ' + r.code);
        assert(!/Left out \.guests\.json/.test(r.text), 'an intact record must not be left out');
        const f = path.join(d, 'models', 'private', 'wb', '.guests.json');
        assert(fs.existsSync(f) && fs.statSync(f).size === CAP, 'the intact record must land at its size');
        assert(Array.isArray(JSON.parse(fs.readFileSync(f, 'utf8')).guests), 'and parse');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

pin('A3 a cut MARKDOWN body still lands (prose is readable when cut)', () => {
    const d = fixture(null);
    try {
        const r = run([VANT, 'horcrux', 'restore', cutMdStone, 'pw-test'], d);
        assert(r.code === 0, 'restore exit ' + r.code);
        assert(!/Left out learnings\.md/.test(r.text), 'prose must not be judged by the JSON rule');
        const f = path.join(d, 'models', 'private', 'wb', 'learnings.md');
        assert(fs.existsSync(f), 'the markdown body must land');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

console.log('\n' + (fail === 0 ? '\u2713 ' : '\u2717 ') + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail === 0 ? 0 : 1;
