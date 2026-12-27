#!/usr/bin/env node
/**
 * T1140-VANT-42VTV pins: CLI refusal exit codes and stale security prose.
 *
 * C1  `vant subject delete --apply --json` exits 1 on a keyless refusal
 * C2  `vant subject delete --apply` (human) exits 1 on a keyless refusal
 * C3  control: `vant subject delete` without --apply is a plan (exit 0)
 * C4  control: keyed `vant subject delete --apply --json` exits 0 and erases
 * C5  `vant erase --apply --json` exits 1 when the receipt is unwritable
 * C6  `vant erase --apply` (human) reports the refusal, not a dry-run plan
 * C7  control: `vant erase` without --apply is a plan (exit 0, human and JSON)
 * C8  control: `vant erase --apply` succeeds with exit 0
 * C9  `vant system healthy` exits 1 when unhealthy and 0 when healthy
 * C10 docs/security/clock.md names the guarded webhook lane, not the removed gap
 * C11 docs/operations/clock.md lists webhooks among the nine guarded modules
 * C12 ADR 0007 cites the current required-default pin, not the removed row
 *
 * Every CLI pin runs in its own temp cwd with its own models/ tree, so the
 * measure never reads or writes the operator's brain.
 *
 * Run: node tests/known-gap-cli-docs.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
let failed = 0;
const failures = [];
const roots = [];

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const detail = String((e && e.message) || e).split('\n')[0];
        failures.push(name + ': ' + detail);
        console.log('  \u2717 ' + name + ': ' + detail);
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || 'not equal') + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }

function makeWorld() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-t1140-'));
    roots.push(root);
    const brain = path.join(root, 'models', 'private', 'vant');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'state.json'),
        JSON.stringify({ stack: ['vant'], currentBrain: 'vant' }));
    fs.writeFileSync(path.join(brain, 'identity.md'),
        '# identity\n\nNAME: Alice Example\ncontact alice@example.com\n');
    return { root, brain };
}

function cleanEnv(extraEnv) {
    const env = Object.assign({}, process.env, {
        VANT_BRAIN: 'vant',
        VANT_GATE_QUIET: '1'
    });
    delete env.VANT_TOKEN_SECRET;
    delete env.VANT_ERASE_SALT;
    delete env.VANT_STORAGE_ENCRYPT;
    delete env.VANT_STORAGE_KEY;
    return Object.assign(env, extraEnv || {});
}

function runBin(bin, args, cwd, extraEnv) {
    const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', bin)].concat(args), {
        cwd,
        encoding: 'utf8',
        timeout: 60000,
        env: cleanEnv(extraEnv)
    });
    return { status: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function parseJson(text, label) {
    try { return JSON.parse(text); } catch (e) {
        throw new Error(label + ' answered unparseable JSON: ' + String(text).slice(0, 120));
    }
}

function systemHealthyExit(fakeHealthy) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-t1140-sys-'));
    roots.push(dir);
    const wrapper = path.join(dir, 'wrapper.js');
    fs.writeFileSync(wrapper, [
        "'use strict';",
        "const Module = require('module');",
        "const path = require('path');",
        'const orig = Module._load;',
        'Module._load = function (request, parent, isMain) {',
        "  let resolved = '';",
        '  try { resolved = Module._resolveFilename(request, parent, isMain); } catch (e) {}',
        "  if (resolved && resolved.endsWith(path.sep + 'lib' + path.sep + 'system.js')) {",
        "    return { healthy: () => process.env.FAKE_SYSTEM_HEALTHY === '1', status: () => ({}), getLayerStatus: () => ({}), isOperationAllowed: () => ({ allowed: true }) };",
        '  }',
        '  return orig.apply(this, arguments);',
        '};',
        'require(' + JSON.stringify(path.join(ROOT, 'bin', 'system.js')) + ');',
        ''
    ].join('\n'));
    const r = cp.spawnSync(process.execPath, [wrapper, 'healthy'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env: Object.assign({}, process.env, { FAKE_SYSTEM_HEALTHY: fakeHealthy ? '1' : '0' })
    });
    return { status: r.status, out: r.stdout || '', err: r.stderr || '' };
}

const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

console.log('\nCLI refusal exit codes and stale security docs (T1140-VANT-42VTV)\n');

try {
    check('C1 subject delete --apply --json exits 1 on a keyless refusal', () => {
        const w = makeWorld();
        const file = path.join(w.brain, 'identity.md');
        const r = runBin('subject.js', ['delete', '--id', 'alice@example.com', '--apply', '--json'], w.root);
        eq(r.status, 1, 'refused JSON delete exit code');
        const j = parseJson(r.out, 'subject delete');
        eq(j.refused, 'no-receipt-key', 'refusal reason');
        eq(j.phase, 'refused', 'phase');
        assert(fs.existsSync(file), 'a refused delete removed the subject file');
    });

    check('C2 subject delete --apply (human) exits 1 on a keyless refusal', () => {
        const w = makeWorld();
        const file = path.join(w.brain, 'identity.md');
        const r = runBin('subject.js', ['delete', '--id', 'alice@example.com', '--apply'], w.root);
        eq(r.status, 1, 'refused human delete exit code');
        assert(/E_SUBJECT_NO_KEY/.test(r.err + r.out), 'the refusal is not named: ' + r.err);
        assert(fs.existsSync(file), 'a refused delete removed the subject file');
    });

    check('C3 control: subject delete without --apply is a plan (exit 0)', () => {
        const w = makeWorld();
        const file = path.join(w.brain, 'identity.md');
        const r = runBin('subject.js', ['delete', '--id', 'alice@example.com', '--json'], w.root);
        eq(r.status, 0, 'plan exit code: ' + r.err);
        const j = parseJson(r.out, 'subject plan');
        eq(j.phase, 'planned', 'phase');
        eq(j.applied, false, 'applied');
        assert(!j.refused, 'a plan carries a refusal');
        assert(fs.existsSync(file), 'a plan removed the subject file');
    });

    check('C4 control: keyed subject delete --apply --json exits 0 and erases', () => {
        const w = makeWorld();
        const file = path.join(w.brain, 'identity.md');
        const r = runBin('subject.js', ['delete', '--id', 'alice@example.com', '--apply', '--json'], w.root,
            { VANT_TOKEN_SECRET: 't1140-subject-key' });
        eq(r.status, 0, 'keyed delete exit code: ' + r.err.slice(0, 200));
        const j = parseJson(r.out, 'subject delete');
        eq(j.phase, 'done', 'phase');
        eq(j.applied, true, 'applied');
        assert(!fs.existsSync(file), 'the subject file survived an applied delete');
    });

    check('C5 erase --apply --json exits 1 when the receipt is unwritable', () => {
        const w = makeWorld();
        const notes = path.join(w.brain, 'notes.md');
        fs.writeFileSync(notes, 'erasure target\n');
        fs.writeFileSync(path.join(w.brain, 'legal'), 'not a directory');
        const r = runBin('erase.js', ['alice@example.com', '--file', 'notes.md', '--apply',
            '--brain-root', w.brain, '--json'], w.root);
        eq(r.status, 1, 'refused JSON erase exit code');
        const j = parseJson(r.out, 'erase refused');
        eq(j.refused, 'receipt-unwritable', 'refusal reason');
        eq(j.applied, false, 'applied');
        assert(fs.existsSync(notes), 'a refused erasure deleted the target');
    });

    check('C6 erase --apply (human) reports the refusal, not a dry-run plan', () => {
        const w = makeWorld();
        const notes = path.join(w.brain, 'notes.md');
        fs.writeFileSync(notes, 'erasure target\n');
        fs.writeFileSync(path.join(w.brain, 'legal'), 'not a directory');
        const r = runBin('erase.js', ['alice@example.com', '--file', 'notes.md', '--apply',
            '--brain-root', w.brain], w.root);
        eq(r.status, 1, 'refused human erase exit code');
        assert(/refused/i.test(r.err), 'stderr does not report a refusal: ' + r.err);
        assert(!/no --apply/.test(r.out + r.err), 'a refused --apply was mislabeled as a dry run');
        assert(!/\bPLAN\b/.test(r.out), 'a refused --apply printed a PLAN');
        assert(fs.existsSync(notes), 'a refused erasure deleted the target');
    });

    check('C7 control: erase without --apply is a plan in human and JSON modes (exit 0)', () => {
        const w = makeWorld();
        const notes = path.join(w.brain, 'notes.md');
        fs.writeFileSync(notes, 'erasure target\n');
        const human = runBin('erase.js', ['alice@example.com', '--file', 'notes.md',
            '--brain-root', w.brain], w.root);
        eq(human.status, 0, 'human plan exit code: ' + human.err);
        assert(/\bPLAN\b/.test(human.out) && /no --apply/.test(human.out), 'human plan text missing');
        const json = runBin('erase.js', ['alice@example.com', '--file', 'notes.md',
            '--brain-root', w.brain, '--json'], w.root);
        eq(json.status, 0, 'JSON plan exit code: ' + json.err);
        const j = parseJson(json.out, 'erase plan');
        eq(j.applied, false, 'plan applied');
        eq(j.phase, 'planned', 'plan phase');
        assert(!j.refused, 'a plan carries a refusal');
        assert(fs.existsSync(notes), 'a plan deleted the target');
    });

    check('C8 control: erase --apply succeeds with exit 0', () => {
        const w = makeWorld();
        const notes = path.join(w.brain, 'notes.md');
        fs.writeFileSync(notes, 'erasure target\n');
        const r = runBin('erase.js', ['alice@example.com', '--file', 'notes.md', '--apply',
            '--brain-root', w.brain, '--json'], w.root, { VANT_TOKEN_SECRET: 't1140-erase-key' });
        eq(r.status, 0, 'applied erase exit code: ' + r.err.slice(0, 200));
        const j = parseJson(r.out, 'erase applied');
        eq(j.applied, true, 'applied');
        eq(j.phase, 'done', 'phase');
        eq(j.erased, 1, 'erased count');
        assert(!fs.existsSync(notes), 'the target survived an applied erasure');
    });

    check('C9 vant system healthy exits 1 when unhealthy and 0 when healthy', () => {
        const bad = systemHealthyExit(false);
        eq(bad.status, 1, 'unhealthy exit code');
        assert(/unhealthy/.test(bad.out), 'unhealthy verdict missing: ' + bad.out);
        const good = systemHealthyExit(true);
        eq(good.status, 0, 'healthy exit code');
        assert(/healthy/.test(good.out) && !/unhealthy/.test(good.out), 'healthy verdict missing: ' + good.out);
    });

    check('C10 docs/security/clock.md names the guarded webhook lane, not the removed gap', () => {
        const doc = readText('docs/security/clock.md');
        assert(!/One freshness path still reads `Date\.now\(\)` directly/.test(doc),
            'stale webhook-gap paragraph is still present');
        assert(/Nine modules ask the guard/.test(doc), 'caller count is not updated');
        assert(/lib\/webhooks\.js/.test(doc), 'webhook lane is not named');
        assert(/_resetWebhookClockGuard/.test(doc), 'webhook reset seam is missing');
        assert(/tests\/open-gap-webhook-clock\.test\.js/.test(doc), 'webhook pin suite is not cited');
        assert(!/webhook replay\s+window and seal-age check in `lib\/webhooks\.js`\. It is named in/.test(doc),
            'webhook path is still described as uncovered and in Known Gaps');
    });

    check('C11 docs/operations/clock.md lists webhooks among the nine guarded modules', () => {
        const doc = readText('docs/operations/clock.md');
        assert(/Nine modules now ask the guard/.test(doc), 'status count is not updated');
        assert(/Nine modules ask the guard before answering/.test(doc), 'caller count is not updated');
        assert(/\| `lib\/webhooks\.js` \|/.test(doc), 'webhook caller row is missing');
        assert(/tests\/open-gap-webhook-clock\.test\.js/.test(doc), 'webhook pin suite is not cited');
    });

    check('C12 ADR 0007 cites the required-default pin, not the removed known-gaps row', () => {
        const doc = readText('docs/adr/0007-key-separation-by-purpose.md');
        assert(!/known-gaps\.md` line 23/.test(doc), 'stale known-gaps citation is still present');
        assert(/default posture is `required`/.test(doc), 'required default is not stated');
        assert(/tests\/known-gap-mesh-signatures\.test\.js/.test(doc), 'current pin suite is not cited');
    });
} finally {
    for (const dir of roots) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* cleanup best-effort */ }
    }
}

console.log('\n--- RESULTS ---\n');
console.log('  Passed:  ' + passed);
console.log('  Failed:  ' + failed);
if (failures.length) for (const f of failures) console.log('    ' + f);
process.exit(failed > 0 ? 1 : 0);
