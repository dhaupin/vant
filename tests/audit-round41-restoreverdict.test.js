#!/usr/bin/env node
/**
 * Restore verdict pins (round 41)
 *
 * The defect: transform.restore() pushed 'brainStorage' after the brain-storage
 * loop no matter how the loop ended. With sandbox scopes ['read'] only, every
 * write was refused (results.errors carried 'Write permission required'), no
 * file landed — and the returned object still listed mode/state/currentBrain/
 * brainStorage, so a caller could not tell a real restore from a no-op.
 *
 * Contract now:
 *   - 'brainStorage' / 'state' / 'currentBrain' are pushed only when they
 *     actually happened (files landed, brain state persisted);
 *   - a written file is read back through the store and must match its content;
 *   - refused files are named in result.refused;
 *   - the result carries verdict/complete/partial and brainFiles counts.
 *
 * Each scenario runs in a throwaway cwd (its own models/ tree) so no pin can
 * touch the live brain. Run: node tests/audit-round41-restoreverdict.test.js
 */

'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { runNode } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'r41-restore-'));

const results = { passed: 0, failed: 0 };
const suite = [];
function define(name, fn) { suite.push({ name, fn }); }
async function runSuite() {
    for (const { name, fn } of suite) {
        try {
            const result = await fn();
            const ok = result === true || (result && result.success);
            if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
            else { results.failed++; console.log(`  ✗ ${name}: ${(result && result.error) || 'assertion failed'}`); }
        } catch (e) {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message}`);
        }
    }
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}`);
    try { fs.rmSync(TMPROOT, { recursive: true, force: true }); } catch (e) {}
    process.exit(results.failed > 0 ? 1 : 0);
}

// The child runs restore in its own cwd and reports one JSON line. Everything
// the libraries print goes to stdout too, so the result is sentinel-prefixed.
const CHILD = `
const path = require('path');
const fs = require('fs');
const ROOT = process.env.R41_ROOT;
const sandbox = require(path.join(ROOT, 'lib', 'sandbox'));
if (process.env.R41_SCOPES) sandbox.setScopes(process.env.R41_SCOPES.split(','));
const transform = require(path.join(ROOT, 'lib', 'transform'));
const data = JSON.parse(process.env.R41_PAYLOAD);
(async () => {
  const out = { restored: [], errors: [], verdict: null, complete: null, partial: null, brainFiles: null, refused: null, threw: null };
  try {
    const r = await transform.restore(data);
    out.restored = r.restored || [];
    out.errors = (r.errors || []).map(e => String((e && (e.error || e.state || e.brainStorage || e.multibrain)) || JSON.stringify(e)));
    out.verdict = r.verdict === undefined ? null : r.verdict;
    out.complete = r.complete === undefined ? null : r.complete;
    out.partial = r.partial === undefined ? null : r.partial;
    out.brainFiles = r.brainFiles || null;
    out.refused = r.refused || null;
  } catch (e) {
    out.threw = { code: e.code || null, message: e.message };
  }
  const disk = {};
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { disk[full] = '<dir>'; walk(full); }
      else disk[full] = fs.readFileSync(full, 'utf8');
    }
  };
  walk('models');
  out.disk = disk;
  console.log('__R41__' + JSON.stringify(out));
})();
`;

function payload(brains, mode) {
    return {
        type: 'vant-horcrux',
        timestamp: Date.now(),
        version: '0.8.6',
        payload: {
            timestamp: Date.now(),
            version: '0.8.6',
            mode: mode || { loaded: true, mode: 'default' },
            brainStorage: { loaded: true, brains }
        }
    };
}

let seq = 0;
async function runRestore(p, scopes) {
    const cwd = path.join(TMPROOT, 'run-' + (++seq));
    fs.mkdirSync(path.join(cwd, 'models', 'private'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'models', 'public'), { recursive: true });
    const stdout = await runNode(CHILD, {
        cwd,
        timeoutMs: 90000,
        env: {
            R41_ROOT: ROOT,
            R41_SCOPES: scopes || '',
            R41_PAYLOAD: JSON.stringify(p),
            VANT_BRAIN: '',
            VANT_GATE_STRICT: '0'
        }
    });
    const line = String(stdout).split('\n').find((l) => l.startsWith('__R41__'));
    if (!line) throw new Error('child produced no result line: ' + String(stdout).slice(-400));
    const out = JSON.parse(line.slice('__R41__'.length));
    out.cwd = cwd;
    return out;
}

const filesUnder = (out, suffix) => Object.keys(out.disk)
    .filter((p) => p.endsWith(suffix))
    .map((p) => ({ path: p, body: out.disk[p] }));

// ── S1: read-only scopes must never claim a restored brain ──────────────────
define('read-only scopes: brainStorage is not claimed and nothing lands', async () => {
    const out = await runRestore(payload({
        'r41-readonly-probe': { type: 'private', files: [{ path: 'note.md', content: 'hello restore', size: 13 }] }
    }), 'read');

    if (out.threw) return { success: false, error: 'restore threw: ' + out.threw.message };
    if (out.restored.includes('brainStorage')) {
        return { success: false, error: 'claimed brainStorage with 0 files landed (restored: ' + out.restored.join(',') + ')' };
    }
    if (out.complete === true) return { success: false, error: 'complete:true over a refused restore' };
    if (!out.brainFiles || out.brainFiles.landed !== 0) {
        return { success: false, error: 'brainFiles.landed not 0: ' + JSON.stringify(out.brainFiles) };
    }
    if (out.brainFiles.refused !== 1) return { success: false, error: 'refused count: ' + JSON.stringify(out.brainFiles) };
    if (!Array.isArray(out.refused) || !out.refused.length) return { success: false, error: 'refused files not named' };
    const landed = filesUnder(out, 'note.md');
    if (landed.length) return { success: false, error: 'file landed despite denial: ' + landed[0].body };
    if (!out.errors.some((e) => /permission|denied/i.test(e))) {
        return { success: false, error: 'refusal not reported in errors: ' + JSON.stringify(out.errors) };
    }
    return { success: true };
});

// ── S2: a partial landing says partial and names the refused file ───────────
define('partial landing: partial:true, landed/refused named, no currentBrain claim', async () => {
    const out = await runRestore(payload({
        'r41-partial-probe': {
            type: 'private',
            files: [
                { path: 'a.md', content: 'alpha', size: 5 },
                { path: 'b.md', content: 'beta', size: 99 }
            ]
        }
    }));

    if (out.threw) return { success: false, error: 'restore threw: ' + out.threw.message };
    if (out.partial !== true) return { success: false, error: 'partial !== true (' + JSON.stringify(out.partial) + ', verdict ' + out.verdict + ')' };
    if (out.complete === true) return { success: false, error: 'complete:true over a partial set' };
    if (!out.restored.includes('brainStorage')) return { success: false, error: 'one file landed but brainStorage missing' };
    if (!out.brainFiles || out.brainFiles.landed !== 1 || out.brainFiles.refused !== 1 || out.brainFiles.declared !== 2) {
        return { success: false, error: 'counts: ' + JSON.stringify(out.brainFiles) };
    }
    if (!Array.isArray(out.refused) || !out.refused.some((r) => r.path === 'b.md')) {
        return { success: false, error: 'refused list does not name b.md: ' + JSON.stringify(out.refused) };
    }
    const a = filesUnder(out, '/a.md');
    if (a.length !== 1 || a[0].body !== 'alpha') return { success: false, error: 'a.md not landed byte-identical: ' + JSON.stringify(a) };
    if (filesUnder(out, '/b.md').length) return { success: false, error: 'truncated b.md was written anyway' };
    // The payload set no currentBrain: claiming it would be a claim about nothing.
    if (out.restored.includes('currentBrain')) return { success: false, error: 'claimed currentBrain the payload never carried' };
    return { success: true };
});

// ── S3: the normal path still restores, verified byte-for-byte ──────────────
define('control: a clean restore lands every file and is complete', async () => {
    const out = await runRestore(payload({
        'r41-full-probe': {
            type: 'private',
            files: [
                { path: 'x/y.md', content: 'why', size: 3 },
                { path: 'z.md', content: 'zed', size: 3 }
            ]
        }
    }));

    if (out.threw) return { success: false, error: 'restore threw: ' + out.threw.message };
    if (out.verdict !== 'complete' || out.complete !== true) {
        return { success: false, error: 'verdict ' + out.verdict + ' / complete ' + out.complete + ' errors ' + JSON.stringify(out.errors) };
    }
    if (!out.restored.includes('brainStorage')) return { success: false, error: 'brainStorage label missing on a clean restore' };
    if (!out.brainFiles || out.brainFiles.landed !== 2 || out.brainFiles.refused !== 0) {
        return { success: false, error: 'counts: ' + JSON.stringify(out.brainFiles) };
    }
    const y = filesUnder(out, '/x/y.md');
    const z = filesUnder(out, '/z.md');
    if (!y.length || y[0].body !== 'why') return { success: false, error: 'nested file not landed: ' + JSON.stringify(y) };
    if (!z.length || z[0].body !== 'zed') return { success: false, error: 'z.md not landed: ' + JSON.stringify(z) };
    return { success: true };
});

// ── S4: the legacy format still refuses before any write ────────────────────
define('control: legacy privateBrains payload still refuses (E_LEGACY_FORMAT)', async () => {
    const out = await runRestore({
        timestamp: Date.now(),
        version: '0.8.6',
        privateBrains: { loaded: true, brains: { 'r41-legacy-probe': { files: [] } } }
    });

    if (!out.threw) return { success: false, error: 'legacy payload did not throw' };
    if (out.threw.code !== 'E_LEGACY_FORMAT') return { success: false, error: 'code ' + out.threw.code };
    const wrote = Object.keys(out.disk).filter((p) => p.includes('r41-legacy-probe') && out.disk[p] !== '<dir>');
    if (wrote.length) return { success: false, error: 'legacy refusal wrote files: ' + wrote.join(',') };
    return { success: true };
});

runSuite();
