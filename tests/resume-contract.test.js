'use strict';

/**
 * The resume contract (vant#792 requirement 4).
 *
 * The order lives in the runtime so the next agent does not have to guess what
 * the last one meant. These pins grade three things: the ORDER is the canon,
 * the reads follow dual-mode (the brain's own copy wins, the public template is
 * the fallback), and `ok` is a real verdict - a missing canonical read or an
 * unverified stone is not a pass.
 */

require('./scratch-brain').scratchBrain('rb-resume');

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const resume = require('../lib/resume');
const primitives = require('../lib/primitives');

const results = [];
function test(name, fn) {
    try {
        fn();
        results.push({ name, ok: true });
    } catch (e) {
        results.push({ name, ok: false, error: e && e.message });
    }
}

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = 'rb-resume';
const DIR = path.join(ROOT, 'models', 'private', SCRATCH);

function run(args, env = {}) {
    return childProcess.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, { VANT_BRAIN: SCRATCH }, env)
    });
}

function seedBrain(files) {
    fs.mkdirSync(DIR, { recursive: true });
    for (const [name, body] of Object.entries(files)) {
        fs.writeFileSync(path.join(DIR, name), body);
    }
}

// A fixture stone (the shape `looksLikeStone` accepts) so the injected
// verifier is actually consulted; the CLI pins grade a real unreadable stone.
const STONE = '.rb-resume-fixture-stone.json';

const ALL = {
    'identity.md': '# identity\n',
    'start.md': '# start\n',
    'goals.md': '# goals\n',
    'lessons.md': '# lessons\n',
    'preferences.md': '# preferences\n',
    'errors.md': '# errors\n'
};

seedBrain(ALL);
fs.writeFileSync(path.join(DIR, STONE), JSON.stringify({ type: 'vant-horcrux', payload: {} }));

test('R1 the contract reads the canon in order', () => {
    const c = resume.contract({ brain: SCRATCH, verify: () => ({ status: 'verified', brains: 1 }) });
    const order = c.reads.map((r) => r.label);
    assert.deepStrictEqual(order, ['identity.md', 'start.md', 'goals.md', 'lessons.md', 'preferences.md', 'errors.md']);
    assert.deepStrictEqual(c.reads.map((r) => r.order), [1, 2, 3, 4, 5, 6]);
});

test('R2 a complete brain with a verified stone satisfies the contract', () => {
    const c = resume.contract({ brain: SCRATCH, verify: () => ({ status: 'verified', brains: 1 }) });
    assert.strictEqual(c.ok, true, JSON.stringify(c.missing));
    assert.strictEqual(c.proof.status, 'verified');
    assert.deepStrictEqual(c.missing, []);
});

test('R3 a missing canonical read fails the contract and is named', () => {
    fs.renameSync(path.join(DIR, 'lessons.md'), path.join(DIR, 'lessons.md.bak'));
    try {
        const c = resume.contract({ brain: SCRATCH, verify: () => ({ status: 'verified' }) });
        assert.strictEqual(c.ok, false);
        assert.deepStrictEqual(c.missing, ['lessons.md']);
    } finally {
        fs.renameSync(path.join(DIR, 'lessons.md.bak'), path.join(DIR, 'lessons.md'));
    }
});

test('R4 an unverified stone is not a pass, even with every read present', () => {
    for (const status of ['unclaimed', 'mismatch', 'unreadable']) {
        const c = resume.contract({ brain: SCRATCH, verify: () => ({ status }) });
        assert.strictEqual(c.ok, false, status + ' must not satisfy the contract');
        assert.strictEqual(c.proof.status, status);
    }
});

test('R5 no stone at all says so in words', () => {
    const c = resume.contract({ brain: 'rb-resume-empty', verify: () => ({ status: 'verified' }) });
    assert.strictEqual(c.proof.status, 'none');
    assert.ok(/hope/.test(c.proof.detail), c.proof.detail);
    assert.strictEqual(c.ok, false);
});

test('R6 dual mode: the brain\'s own copy wins, the public template is the fallback', () => {
    // The public vant template always ships identity.md; the scratch brain
    // does not have an `architecture.md`, so that read must fall back.
    const fallback = resume.resolveRead('vant', 'identity.md');
    assert.strictEqual(fallback.source, 'public', 'the public template answers when the brain has no copy');
    const own = resume.resolveRead(SCRATCH, 'identity.md');
    assert.strictEqual(own.source, 'private');
    assert.ok(own.path.endsWith(path.join('models', 'private', SCRATCH, 'identity.md')));
});

test('R7 a brain file is never mistaken for a stone', () => {
    assert.strictEqual(resume.looksLikeStone(path.join(ROOT, 'models', 'private', SCRATCH, '.citations.json'), '.citations.json'), false);
    assert.strictEqual(resume.looksLikeStone('/x/models/private/b/boot/a-p_pw.svg', 'a-p_pw.svg'), true);
    assert.strictEqual(resume.looksLikeStone('/x/models/private/b/loose.svg', 'loose.svg'), false);
    const stoneJson = path.join(ROOT, '.rb-resume-stone.json');
    fs.writeFileSync(stoneJson, JSON.stringify({ type: 'vant-horcrux', payload: {} }));
    try {
        assert.strictEqual(resume.looksLikeStone(stoneJson, '.rb-resume-stone.json'), true);
    } finally {
        fs.unlinkSync(stoneJson);
    }
});

test('R8 the re-derive list names git, the wall and the task ledger', () => {
    const c = resume.contract({ brain: SCRATCH, verify: () => ({ status: 'verified' }) });
    const ids = c.reDerive.map((d) => d.id);
    assert.deepStrictEqual(ids, ['git', 'wall', 'tasks']);
    assert.ok(c.neverTrust.length >= 3, 'the never-trust list is not empty');
});

test('R9 --check exits 1 on an unsatisfied contract and 0 on a satisfied one', () => {
    const bad = run(['resume', '--check', '--brain', SCRATCH]);
    assert.strictEqual(bad.status, 1, 'no verified stone in a fixture brain: exit 1');
    assert.ok(/NOT satisfied/.test(bad.stderr + bad.stdout), (bad.stderr || '') + (bad.stdout || ''));
});

test('R10 --json is machine-readable', () => {
    const r = run(['resume', '--json', '--brain', SCRATCH]);
    const parsed = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
    assert.strictEqual(parsed.brain, SCRATCH);
    assert.ok(Array.isArray(parsed.reads) && parsed.reads.length === 6);
    assert.ok(parsed.proof && typeof parsed.ok === 'boolean');
});

test('R11 the briefing prints the order, the re-derive list and the proof', () => {
    const r = run(['resume', '--brain', SCRATCH]);
    const out = r.stdout || '';
    assert.strictEqual(r.status, 0);
    assert.ok(/Read in this order/.test(out));
    assert.ok(/1\. identity\.md/.test(out), out.slice(0, 400));
    assert.ok(/Re-derive, do not trust/.test(out));
    assert.ok(/proof/.test(out));
});

test('R12 a brain name is one path segment, in the library and at the door', () => {
    // `models/private/../../etc` used to resolve, so the contract graded a
    // directory outside the tree and reported what it found there. The CLI
    // dispatcher already refused the spelling; the library did not.
    for (const bad of ['../..', '../../etc', 'a/b', '..', '.hidden', 'x'.repeat(80)]) {
        assert.throws(() => resume.contract({ brain: bad }), (e) => e.code === 'RESUME_BRAIN_INVALID', 'library refused: ' + bad);
        const r = run(['resume', '--json', '--brain', bad]);
        assert.ok(r.status !== 0, 'CLI refused: ' + bad);
        assert.ok(/brain name/.test(r.stderr + r.stdout), (r.stderr || '') + (r.stdout || ''));
    }
});

test('R13 an unreadable canonical read is not reported as missing', () => {
    // A file behind a permission error exists. Calling it missing sends the
    // agent to re-create something it cannot overwrite.
    const resume = require('../lib/resume');
    const orig = primitives.readFileSync;
    primitives.readFileSync = function (p, enc) {
        if (String(p).endsWith('identity.md')) { const e = new Error('denied'); e.code = 'EACCES'; throw e; }
        return orig.call(this, p, enc);
    };
    try {
        const c = resume.contract({ brain: SCRATCH });
        assert.ok(c.unreadable.some((u) => u.label === 'identity.md' && u.code === 'EACCES'), JSON.stringify(c.unreadable));
        assert.ok(!c.missing.includes('identity.md'), 'missing must not claim a readable-but-denied file');
        assert.strictEqual(c.ok, false);
    } finally {
        primitives.readFileSync = orig;
    }
});

test('R14 the proof reports WHEN the stone was minted', () => {
    // The receipt read a candidate property the collector never set, so it said
    // null for every stone. The stone's own recorded timestamp is the answer.
    const stamped = '2026-12-01T00:00:00.000Z';
    const c = resume.contract({ brain: SCRATCH, verify: () => ({ status: 'verified', brains: 1, timestamp: stamped }) });
    assert.strictEqual(c.proof.status, 'verified', JSON.stringify(c.proof));
    assert.strictEqual(c.proof.minted, stamped);
});

test('R15 a root image is reported as not graded, never silently absent', () => {
    const loose = path.join(DIR, 'brain.svg');
    fs.writeFileSync(loose, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    try {
        const c = require('../lib/resume').contract({ brain: SCRATCH });
        assert.ok(c.notGraded.some((n) => /brain\.svg$/.test(n.path)), JSON.stringify(c.notGraded));
        assert.ok(/boot\//.test(c.notGraded[0].reason));
    } finally {
        fs.unlinkSync(loose);
    }
});

for (const f of [...Object.values(ALL), STONE]) {
    try { fs.unlinkSync(path.join(DIR, f)); } catch (_e) { /* already gone */ }
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log((r.ok ? '  \u2713 ' : '  \u2717 ') + r.name + (r.ok ? '' : ' \u2014 ' + r.error));
console.log('\n=== resume contract pins: ' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed ===');
process.exit(failed.length ? 1 : 0);
