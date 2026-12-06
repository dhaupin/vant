'use strict';

/**
 * Round 49 — `vant test-all` reported 15/17 on a healthy install.
 *
 * The fresh-directory routing suite expects "Passed: 17/17" from a brainless
 * cwd. Two of test-all's own smoke checks invoked the search CLI flag-first:
 * `search --mode basic github`. Round 44/45 made `bin/search.js` refuse a VALUE
 * flag in the action slot with usage 2 ("takes the query first"), because the
 * old parser searched for the literal `--mode`. So the checklist contradicted
 * the CLI it was checking — a user-facing false failure, not a routing bug.
 *
 * The fix is in `bin/test-all.js` (the one product file at fault): use the
 * documented order, `search github --mode basic`.
 *
 * Pins: R49-1 no flag-first value-flag search in the checklist (discriminating),
 * R49-2 the checklist reports 17/17 and exits 0 from a fresh cwd
 * (discriminating), R49-3 the documented order works (control), R49-4 the
 * round-45 refusal of a flag-first value flag still stands (control).
 *
 * Run: node tests/audit-round49-freshdir.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const TEST_ALL = path.join(REPO, 'bin', 'test-all.js');
const SEARCH = path.join(REPO, 'bin', 'search.js');

let failures = 0;
function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `: ${detail}`}`);
}

function run(bin, args, cwd) {
    return spawnSync(process.execPath, [bin].concat(args), {
        cwd: cwd || REPO,
        encoding: 'utf8',
        timeout: 180000,
        env: Object.assign({}, process.env, { VANT_BRAIN: process.env.VANT_BRAIN || 'vant' }),
    });
}

// ---- R49-1: the checklist never passes a value flag in the query slot -----
{
    const src = fs.readFileSync(TEST_ALL, 'utf8');
    const hits = src.match(/'search\s+--(?:mode|limit|max-tokens)\b[^']*'/g) || [];
    check('R49-1 test-all uses query-first search syntax', hits.length === 0,
        `flag-first invocation(s) still present: ${hits.join(', ')}`);
}

// ---- R49-2: 17/17 from a cwd that is not the repo ------------------------
{
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-r49-'));
    try {
        const r = run(TEST_ALL, [], fresh);
        const out = String(r.stdout || '') + String(r.stderr || '');
        const pass = /Passed: 17\/17/.test(out);
        const failedRows = (out.match(/^ {2}✗.*$/gm) || []).join('; ');
        check('R49-2 test-all reports 17/17 from a fresh cwd', pass && r.status === 0,
            `exit ${r.status}; ${failedRows || out.split('\n').filter(l => /Passed|Failed/.test(l)).join(' | ')}`);
    } finally {
        try { fs.rmSync(fresh, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
}

// ---- R49-3: the documented order works (control) -------------------------
{
    const r = run(SEARCH, ['github', '--mode', 'basic']);
    const out = String(r.stdout || '');
    check('R49-3 `search <query> --mode basic` works', r.status === 0 && /Results/.test(out),
        `exit ${r.status}; out: ${out.split('\n').slice(0, 3).join(' | ')}`);
}

// ---- R49-4: round 45's refusal still stands (control) --------------------
{
    const r = run(SEARCH, ['--mode', 'basic', 'github']);
    check('R49-4 flag-first value flag is still usage 2', r.status === 2,
        `exit ${r.status}; err: ${String(r.stderr || '').trim().slice(0, 120)}`);
}

console.log(failures === 0 ? '\nAll round-49 fresh-dir pins passed.' : `\n${failures} round-49 pin(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
