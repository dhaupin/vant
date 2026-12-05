#!/usr/bin/env node
/**
 * Round 16 - the canvas: a share that never settled, and three verbs that
 * printed a Promise.
 *
 *  - `lib/canvas.js share()` ran `save()` from INSIDE its own `_withLock`
 *    body. `save()` queues on the same mutex behind the task that is waiting
 *    for it, so the returned promise NEVER settled: a caller hung forever, a
 *    CLI exited 0 with no output, and the typed "Nothing painted" refusal was
 *    never delivered.
 *  - `bin/canvas.js` called the async `paintSpiral`/`share` without awaiting
 *    (round 15's class, one door out): `spiral` printed `Promise { <pending> }`
 *    and exited before the paint landed, `share` printed nothing at all.
 *  - `lib/canvas.js toMarkdown()` dereferenced the null canvas state and threw
 *    a TypeError, while `toSVG()` answers an empty document for the same case.
 *
 * Run: node tests/canvas-share-deadlock.test.js
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const SCRATCH = require('./scratch-brain').scratchBrain('r16-canvas-' + Date.now().toString(36));
process.env.VANT_PUBLIC_PIN = '1';

const runCli = (args) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'canvas.js'), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 30000, input: '',
    env: { ...process.env, VANT_BRAIN: SCRATCH, VANT_PUBLIC_PIN: '1', VANT_GATE_QUIET: '1' }
});

async function main() {
    console.log('\n🎨 THE SHARE THAT NEVER SETTLED\n');

    // ---------- R16-1: the locked-twice deadlock ----------
    // Run in a child: pre-fix the promise never settles AND poisons the mutex
    // for every later canvas call, so an in-process probe would hang the suite.
    const probe = (body, ms) => {
        const script = `
            const canvas = require(${JSON.stringify(path.join(ROOT, 'lib', 'canvas'))});
            (async () => { ${body} })().catch(e => { console.log('SETTLED ' + JSON.stringify({ error: e.message, code: e.code })); });
        `;
        const r = spawnSync(process.execPath, ['-e', script], {
            cwd: ROOT, encoding: 'utf8', timeout: ms, input: '',
            env: { ...process.env, VANT_BRAIN: SCRATCH, VANT_PUBLIC_PIN: '1', VANT_GATE_QUIET: '1' }
        });
        if (r.error && r.error.code === 'ETIMEDOUT') return { timedOut: true };
        const line = ((r.stdout || '') + (r.stderr || '')).split('\n').find((l) => l.startsWith('SETTLED '));
        return line ? JSON.parse(line.slice(8)) : { noVerdict: true, out: (r.stdout || '') + (r.stderr || '') };
    };

    test('share() on an unpainted canvas REFUSES instead of hanging', () => {
        const r = probe("const v = await canvas.share('r16-unpainted'); console.log('SETTLED ' + JSON.stringify(v));", 8000);
        if (r.timedOut) return bad('share() never settled (locked twice on the same mutex)');
        if (r.noVerdict) return bad('no verdict: ' + String(r.out).split('\n').slice(-2).join(' '));
        if (!r.error) return bad('resolved without a canvas: ' + JSON.stringify(r));
        return r.code === 'STORAGE_WRITE_DENIED' ? ok() : bad('refusal was not typed: ' + r.error);
    });

    test('share() on a painted canvas settles and names what it wrote', () => {
        const r = probe("await canvas.paintSpiral({ arms: 2 }); const v = await canvas.share('r16-share'); console.log('SETTLED ' + JSON.stringify(v));", 8000);
        if (r.timedOut) return bad('share() never settled');
        if (r.noVerdict) return bad('no verdict: ' + String(r.out).split('\n').slice(-2).join(' '));
        if (r.error) return bad('rejected: ' + r.error);
        if (!r.filePath) return bad('no filePath in ' + JSON.stringify(r));
        if (r.synced !== false) return bad('unexpected sync verdict ' + r.synced);
        if (!fs.existsSync(path.join(ROOT, r.filePath))) return bad('filePath does not exist: ' + r.filePath);
        return ok();
    });

    // ---------- R16-3: toMarkdown on an empty canvas ----------
    test('toMarkdown() answers a document for an unpainted canvas', () => {
        // Fresh module instance so the paint above cannot mask the null state.
        const p = require.resolve(path.join(ROOT, 'lib', 'canvas'));
        delete require.cache[p];
        const fresh = require(p);
        const md = fresh.toMarkdown('Empty Canvas');
        if (typeof md !== 'string') return bad('not a string');
        if (!md.includes('# Empty Canvas')) return bad('missing title');
        if (!md.includes('Themes: none')) return bad('missing empty-state theme line');
        if (!md.includes('Tiles: 0')) return bad('missing empty-state tile count');
        return ok();
    });

    // ---------- R16-2: the CLI verbs ----------
    test('canvas spiral prints an SVG, not a Promise', () => {
        const r = runCli(['spiral', '3']);
        if (r.status !== 0) return bad('exit ' + r.status + ': ' + (r.stderr || '').split('\n')[0]);
        const out = r.stdout || '';
        if (/Promise \{/.test(out)) return bad('printed a pending Promise');
        if (!/<svg[\s>]/.test(out)) return bad('no svg element in output');
        if (/<svg><\/svg>/.test(out)) return bad('svg is empty - the paint never landed');
        return ok();
    });

    test('canvas share refuses out loud when nothing is painted', () => {
        const r = runCli(['share', 'r16-cli']);
        const out = ((r.stdout || '') + (r.stderr || '')).split('\n')
            .filter((l) => l && !l.startsWith('[config]') && !l.startsWith('[brain]')).join('\n');
        if (!out.trim()) return bad('printed nothing at all');
        if (/Promise \{/.test(out)) return bad('printed a pending Promise');
        if (r.status === 0) return bad('exited 0 on a refusal');
        if (!/Nothing painted/.test(out)) return bad('refusal was not the typed one: ' + out.trim());
        return ok();
    });

    test('canvas spiral persists what it painted, and svg <name> reads it back', () => {
        const painted = runCli(['spiral', '3']);
        if (painted.status !== 0) return bad('spiral exit ' + painted.status);
        const file = path.join(ROOT, 'models', 'private', SCRATCH, 'canvas', 'spiral.svg');
        if (!fs.existsSync(file)) return bad('no artifact at ' + path.relative(ROOT, file));
        const readBack = runCli(['svg', 'spiral']);
        if (readBack.status !== 0) return bad('svg spiral exit ' + readBack.status + ': ' + (readBack.stderr || '').split('\n')[0]);
        if (!/<svg[\s>]/.test(readBack.stdout || '')) return bad('svg spiral printed no svg');
        if (/<svg><\/svg>/.test(readBack.stdout || '')) return bad('the saved canvas is empty');
        return ok();
    });

    test('control: svg <missing-name> refuses instead of printing an empty document', () => {
        const r = runCli(['svg', 'no-such-artifact']);
        if (r.status === 0) return bad('exited 0 for a missing artifact');
        return /not found/.test((r.stderr || '') + (r.stdout || '')) ? ok() : bad('refusal was not named');
    });

    test('canvas markdown exits 0 on an empty canvas', () => {
        const r = runCli(['md']);
        if (r.status !== 0) return bad('exit ' + r.status + ': ' + (r.stderr || '').split('\n').slice(-3).join(' '));
        if (!/^# /m.test(r.stdout || '')) return bad('no markdown title');
        return ok();
    });

    test('control: canvas svg answers the empty document for an unpainted canvas', () => {
        const r = runCli(['svg']);
        if (r.status !== 0) return bad('exit ' + r.status);
        return /<svg><\/svg>/.test(r.stdout || '') ? ok() : bad('unexpected svg: ' + (r.stdout || '').slice(0, 60));
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('harness error:', e); process.exit(1); });
