'use strict';

/**
 * Round 45 — `vant search -r "auth"` searched for the literal `-r`.
 *
 * The CLI took `args[0]` as the action AND as the query. Round 44 refused the
 * VALUE flags (`--mode`, `-l`, `-t`) in that slot, but a BOOLEAN flag was still
 * accepted as the query: `-r`, `--rerank`, `--compact` in position 0 produced
 * `=== Hybrid Search: -r ===` with a result count, saying nothing about the
 * mistake — and an unknown flag (`--bogus`) was searched for just as literally.
 * A value flag with no value (`auth -l`) was skipped silently and the default
 * limit was used, and nothing honoured `--` as "the rest is the query".
 *
 * The parser now reads flags from the request (so a leading boolean flag is an
 * option, not text), refuses an unknown flag and a missing value with usage 2,
 * handles `--`, and never searches when no query word is left.
 *
 * Pins: R45-1 boolean flag first does not become the query (discriminating),
 * R45-2 each boolean flag follows the same rule (discriminating per flag),
 * R45-3 unknown flag / missing value / empty query are usage 2 (pin of the
 * contract), R45-4 `--` terminator (pin), R45-5 control: normal calls work.
 *
 * Run: node tests/audit-round45-searchflagfirst.test.js
 */

const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const BIN = path.join(REPO, 'bin', 'search.js');

let failures = 0;
function check(name, ok, detail) {
    if (!ok) failures++;
    console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `: ${detail}`}`);
}

function run(args) {
    return spawnSync(process.execPath, [BIN].concat(args), {
        cwd: REPO,
        encoding: 'utf8',
        timeout: 120000,
        env: Object.assign({}, process.env, { VANT_BRAIN: process.env.VANT_BRAIN || 'vant' }),
    });
}

function out(r) { return String(r.stdout || ''); }
function err(r) { return String(r.stderr || ''); }
// The query is echoed in every search header: "=== Hybrid Search: <q> ===" etc.
function searchedFor(r) {
    const m = out(r).match(/===\s*[A-Za-z ]*Search:\s*(.*?)\s*===/);
    if (m) return m[1];
    const m2 = out(r).match(/Query:\s*(.*)$/m);
    if (m2) return m2[1].trim();
    return null;
}

// ---- R45-1: a leading boolean flag is an option, not the query -----------
{
    const r = run(['-r', 'auth']);
    const q = searchedFor(r);
    check('R45-1a `vant search -r "auth"` does not search for the literal "-r"',
        q !== '-r' && !/Search:\s*-r\b/.test(out(r)),
        `query=${JSON.stringify(q)} status=${r.status} out=${out(r).slice(0, 200)}`);
    check('R45-1b it actually searches the word after the flag',
        q === 'auth' || (r.status === 2 && /query/i.test(err(r))),
        `query=${JSON.stringify(q)} status=${r.status} stderr=${err(r).slice(0, 200)}`);
    check('R45-1c `-r` in action position still enables rerank',
        /Rerank/.test(out(r)) || r.status === 2,
        'no rerank section and no refusal');
}

// ---- R45-2: every boolean flag obeys the same rule -----------------------
for (const flag of ['--rerank', '--compact']) {
    const r = run([flag, 'auth']);
    const q = searchedFor(r);
    check(`R45-2 ${flag} first is not searched for`,
        q !== flag && !new RegExp(`Search:\\s*${flag}\\b`).test(out(r)),
        `query=${JSON.stringify(q)} status=${r.status} out=${out(r).slice(0, 200)}`);
    check(`R45-2 ${flag} first still finds the query`,
        q === 'auth' || (r.status === 2 && /query/i.test(err(r))),
        `query=${JSON.stringify(q)} status=${r.status}`);
}

// ---- R45-3: the refusal contract ----------------------------------------
{
    const unknown = run(['--bogus', 'x']);
    check('R45-3a an unknown flag is usage 2, never a query',
        unknown.status === 2 && /Unknown flag/.test(err(unknown)) && !/Search:/.test(out(unknown)),
        `status=${unknown.status} stderr=${err(unknown).slice(0, 200)}`);

    const missing = run(['auth', '-l']);
    check('R45-3b a value flag with no value is usage 2 (not silently defaulted)',
        missing.status === 2 && /requires a value/.test(err(missing)),
        `status=${missing.status} stderr=${err(missing).slice(0, 200)}`);

    const noQuery = run(['-r']);
    check('R45-3c a boolean flag with no query is usage 2',
        noQuery.status === 2 && /needs a query/.test(err(noQuery)),
        `status=${noQuery.status} stderr=${err(noQuery).slice(0, 200)}`);

    const noQueryCompact = run(['--compact']);
    check('R45-3d --compact alone is usage 2',
        noQueryCompact.status === 2,
        `status=${noQueryCompact.status} out=${out(noQueryCompact).slice(0, 160)}`);
}

// ---- R45-4: `--` terminates flags ---------------------------------------
{
    const r = run(['--', 'auth']);
    check('R45-4 `--` treats the rest as the query',
        searchedFor(r) === 'auth', `query=${JSON.stringify(searchedFor(r))} status=${r.status}`);
    const dashed = run(['--', '-r']);
    check('R45-4b after `--` a leading dash is literal text',
        searchedFor(dashed) === '-r', `query=${JSON.stringify(searchedFor(dashed))} status=${dashed.status}`);
}

// ---- R45-5: controls ----------------------------------------------------
{
    const normal = run(['auth', '-l', '3']);
    check('R45-5a normal `search "<q>" -l 3` exits 0 and searches the query',
        normal.status === 0 && searchedFor(normal) === 'auth',
        `status=${normal.status} query=${JSON.stringify(searchedFor(normal))}`);

    const hybrid = run(['--hybrid', 'auth', '-l', '3']);
    check('R45-5b `--hybrid <q>` still searches the query',
        hybrid.status === 0 && searchedFor(hybrid) === 'auth',
        `status=${hybrid.status} query=${JSON.stringify(searchedFor(hybrid))}`);

    const help = run(['--help']);
    check('R45-5c --help exits 0', help.status === 0, `status=${help.status}`);
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
