#!/usr/bin/env node
/**
 * Mesh/genesis suite isolation pins.
 *
 * A suite that writes protocol state (org chart, genesis topology, node
 * registry, consensus ledgers) must write a THROWAWAY brain. The pre-pass-378
 * shape did not: tests/genesis-ring.test.js hardcoded
 * `models/private/vant/{state,orgchart}` and deleted them on every run, and
 * eight mesh suites wrote into whatever brain happened to be active — so a
 * `node tests/x.test.js` on an operator's machine silently destroyed their
 * live org chart and protocol state (verified: the mesh-lab org, its dept,
 * team, role and four assignments were replaced by a fixture's fixtures).
 *
 * These pins are structural: they fail if a suite drops its scratch-brain
 * declaration or starts naming a real brain path again.
 */
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');

const SUITES = [
    'genesis-ring', 'genesis-ceremony', 'genesis-snapshot',
    'crew-bus', 'crew-bus-lan-peer', 'mesh-status',
    'agora-sync', 'agora-distributed', 'agora-hygiene', 'agora-loop', 'agora-tenancy',
    'consensus', 'consensus-read-scope', 'consensus-reap-crossprocess',
    'forum', 'forum-consensus-exports', 'forum-decisions-persistence',
    'forum-msg-escrow', 'forum-trail-consensus', 'scope'
];

let pass = 0, fail = 0;
function test(name, fn) {
    try { fn(); console.log('  \u2713 ' + name); pass++; }
    catch (e) { console.log('  \u2717 ' + name + ': ' + e.message); fail++; }
}

console.log('\n\ud83e\uddf1 MESH SUITE ISOLATION\n');

test('every mesh suite declares a scratch brain', () => {
    const missing = SUITES.filter((s) => {
        const src = fs.readFileSync(path.join(ROOT, 'tests', s + '.test.js'), 'utf8');
        return !/scratch-brain/.test(src);
    });
    if (missing.length) throw new Error('not isolated: ' + missing.join(', '));
});

test('no mesh suite names the operator brain (models/private/vant)', () => {
    const offenders = SUITES.filter((s) => {
        const src = fs.readFileSync(path.join(ROOT, 'tests', s + '.test.js'), 'utf8');
        return /models['"],\s*['"]private['"],\s*['"]vant['"]/.test(src);
    });
    if (offenders.length) throw new Error('hardcode a real brain: ' + offenders.join(', '));
});

test('a brain wipe always targets the scratch brain, never a literal name', () => {
    const SAFE = new Set(['BRAIN', 'SCRATCH_BRAIN', 'ACTIVE_BRAIN']);
    const offenders = [];
    for (const s of SUITES) {
        const src = fs.readFileSync(path.join(ROOT, 'tests', s + '.test.js'), 'utf8');
        const re = /fs\.rmSync\(\s*path\.join\(ROOT,\s*['"]models['"]\s*,\s*['"]private['"]\s*,\s*([^\s,)]+)/g;
        let m;
        while ((m = re.exec(src))) {
            if (!SAFE.has(m[1])) offenders.push(s + ' (' + m[1] + ')');
        }
    }
    if (offenders.length) throw new Error('literal brain wipe: ' + offenders.join(', '));
});

test('scratchBrain points VANT_BRAIN at a throwaway name', () => {
    const sb = require('./scratch-brain');
    const name = sb.scratchBrain('pin-' + Date.now().toString(36));
    if (process.env.VANT_BRAIN !== name) throw new Error('VANT_BRAIN not pointed at the scratch brain');
    sb.reapScratchBrain(name);
});

console.log('\n=== mesh isolation: ' + pass + ' passed, ' + fail + ' failed ===\n');
process.exit(fail ? 1 : 0);
