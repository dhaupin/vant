// A person who restores the shipped stone and then runs the command the docs
// name first - `vant guest issue --name dashboard` - met:
//
//   guests ledger at .../.guests.json is corrupt (invalid JSON) ... run "vant
//   guest repair --yes"
//
// on a roster they never wrote. Cause: a gathered body is capped at 100000
// bytes and the stone still ships the file, so the copy lands cut mid-token.
// That is a capture artifact, not content, so the RESTORE now skips it (and
// says so once) instead of landing a corrupt roster. #950's refusal stays for
// a genuinely corrupt local ledger.
//
// Run: node tests/guest-ledger-truncated-cap.test.js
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
function fixture(rosterBytes) {
    seq += 1;
    const d = path.join(ROOT, '.agent_tmp', 'guest-cap-' + process.pid + '-' + seq);
    fs.rmSync(d, { recursive: true, force: true });
    const brain = path.join(d, 'models', 'private', 'wb');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(d, 'models', 'state.json'), JSON.stringify({ stack: ['wb'], currentBrain: 'wb' }));
    fs.writeFileSync(path.join(brain, 'identity.md'), '# Identity\n\nNAME: wb\n');
    if (rosterBytes) fs.writeFileSync(path.join(brain, '.guests.json'), rosterBytes);
    return d;
}
function run(argv, cwd) {
    const env = { ...process.env, VANT_BRAIN: 'wb', VANT_GATE_STRICT: '0' };
    delete env.VANT_LOG_LEVEL;
    const r = spawnSync(process.execPath, argv, { cwd, env, encoding: 'utf8', timeout: 120000 });
    if (r.error) throw new Error('spawn failed: ' + r.error.message);
    return { code: r.status, text: String(r.stdout || '') + String(r.stderr || '') };
}
// The shape the shipped stone carries: a roster cut at EXACTLY the cap, so the
// JSON ends mid-token. (A fresh gather chunks a bigger file properly, which is
// why this must be built at the cap rather than above it - the defect is what
// an older mint left behind, and the restore is what must survive it.)
function bigRoster() {
    const head = '{\n  "guests": [\n    {\n      "id": "35bed99d99b586f140",\n      "role": "human",\n      "note": "';
    const body = head + 'x'.repeat(CAP);
    return body.slice(0, CAP);
}
function mint(rosterBytes) {
    const d = fixture(rosterBytes);
    const stone = path.join(d, 'stone.svg');
    const out = run([VANT, 'horcrux', 'create', stone, 'pw-test', '--brains', 'wb'], d);
    assert(fs.existsSync(stone), 'stone not minted: ' + out.text.slice(-300));
    return stone;
}

const cutStone = mint(bigRoster());
const wholeStone = mint('{"guests": [], "pendingPairing": null}');

pin('G1 a stone whose roster was cut at the cap does not land a corrupt roster', () => {
    const d = fixture(null);
    try {
        const r = run([VANT, 'horcrux', 'restore', cutStone, 'pw-test'], d);
        assert(r.code === 0, 'restore exit ' + r.code + ': ' + r.text.slice(-300));
        assert(/Left out \.guests\.json \(wb\)/.test(r.text), 'the restore must say it skipped the cut copy');
        assert(/exactly 100000 bytes/.test(r.text), 'and name the cap that cut it');
        assert(!fs.existsSync(path.join(d, 'models', 'private', 'wb', '.guests.json')),
            'a cut roster must not be written at all');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

pin('G2 the first guest command then works instead of refusing', () => {
    const d = fixture(null);
    try {
        run([VANT, 'horcrux', 'restore', cutStone, 'pw-test'], d);
        const r = run([VANT, 'guest', 'issue', '--name', 'dashboard'], d);
        assert(r.code === 0, 'guest issue exit ' + r.code + ': ' + r.text.slice(-300));
        assert(/vguest_/.test(r.text), 'a token must be issued');
        assert(!/is corrupt/.test(r.text), 'no corrupt-roster refusal may appear');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

pin('G3 an intact roster in the payload still lands (no over-reach)', () => {
    const d = fixture(null);
    try {
        const r = run([VANT, 'horcrux', 'restore', wholeStone, 'pw-test'], d);
        assert(r.code === 0, 'restore exit ' + r.code);
        assert(!/Left out \.guests\.json \(wb\)/.test(r.text), 'an intact roster must not be skipped');
        const roster = path.join(d, 'models', 'private', 'wb', '.guests.json');
        assert(fs.existsSync(roster), 'the intact roster must land');
        assert(Array.isArray(JSON.parse(fs.readFileSync(roster, 'utf8')).guests), 'and parse');
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

console.log('\n' + (fail === 0 ? '\u2713 ' : '\u2717 ') + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail === 0 ? 0 : 1;
