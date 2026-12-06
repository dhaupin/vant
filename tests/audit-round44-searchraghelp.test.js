'use strict';

/**
 * Round 44 — the CLI help told users that `--mode rag` was "Semantic LTC".
 *
 * Round 39/41 made the library honest (`hybrid()` is keyword BM25, `fusion:'none'`)
 * and round 43 fixed the docs, but `bin/search.js` — the one place a user actually
 * reads the claim — still said `--mode rag # Semantic LTC`. Reading the dispatch:
 * `--mode rag` and `--mode basic` both call `searchLib.query()` (= `queryBrain`,
 * LTC text match + rehydrate, zero embedding calls), so NEITHER is semantic.
 * The same help also promised `--compact` "Summaries only (skip full
 * rehydration)" while `lib/search.js` never reads a `compact` key (grep: no
 * match), and quoted `-l` default 5 when the code uses `rag.limitMax` (20).
 *
 * And an unknown mode was silent: `--mode semantic` fell through the
 * basic/rag/hybrid branches into the DEFAULT keyword search and exited 0, so
 * the help's mode list was not the list the CLI accepted.
 *
 * Pins: R44-1 rag line is not a semantic claim (discriminating), R44-2 every
 * help mode is accepted and an unlisted one is refused (discriminating),
 * R44-3 --compact is not claimed as a working feature (discriminating),
 * R44-4 defaults quoted in help match getSettings() (discriminating on the 5),
 * R44-5 control: --help exits 0 and the real flags are still documented.
 *
 * Run: node tests/audit-round44-searchraghelp.test.js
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

const help = run(['--help']);
const helpText = String(help.stdout || '');

// ---- R44-1: `--mode rag` is not a semantic claim -------------------------
{
    const ragLine = helpText.split('\n').find(l => /--mode rag/.test(l)) || '';
    // The negative clause "(no embeddings)" is the honest part; a POSITIVE claim
    // would be "semantic", "vector", or an embeddings promise.
    const claimsSemantic = /\bsemantic\b|\bvector\b|\bembeddings?\b(?!\))/i.test(
        ragLine.replace(/\(no embeddings\)/i, ''));
    const saysText = /\bLTC\b/i.test(ragLine) && /text match/i.test(ragLine);
    check('R44-1a --mode rag help line makes no semantic/embedding claim',
        ragLine.length > 0 && !claimsSemantic, `line=${JSON.stringify(ragLine)}`);
    check('R44-1b --mode rag help line names what it really is (LTC text match)',
        saysText, `line=${JSON.stringify(ragLine)}`);
    check('R44-1c the rag line says embeddings are not involved',
        /no embeddings/i.test(ragLine), `line=${JSON.stringify(ragLine)}`);
}

// ---- R44-2: help mode list == accepted mode list -------------------------
{
    // The Options line, not the Usage example (`--mode basic # …`).
    const m = helpText.match(/--mode\s+([a-z|]+)\s+Search mode/i);
    const listed = m ? m[1].split('|').filter(Boolean) : [];
    check('R44-2a help lists the modes', listed.length >= 3,
        `listed=${JSON.stringify(listed)}`);

    for (const mode of listed) {
        const r = run(['zzzround44nomatchzzz', '--mode', mode, '-l', '1']);
        check(`R44-2b --mode ${mode} is accepted (help promise)`,
            r.status !== 2 && !/Unknown --mode/.test(String(r.stderr || '')),
            `status=${r.status} stderr=${String(r.stderr || '').slice(0, 160)}`);
    }

    const bogus = run(['zzzround44nomatchzzz', '--mode', 'semantic']);
    check('R44-2c an UNLISTED --mode is refused (usage 2), not silently defaulted',
        bogus.status === 2 && /Unknown --mode/.test(String(bogus.stderr || '')),
        `status=${bogus.status} stderr=${String(bogus.stderr || '').slice(0, 160)}`);

    const flagFirst = run(['--mode', 'rag', 'zzzround44nomatchzzz']);
    check('R44-2d a flag-first --mode is refused with the usage hint, not searched as "--mode"',
        flagFirst.status === 2 && /takes the query first/.test(String(flagFirst.stderr || '')),
        `status=${flagFirst.status} stdout=${String(flagFirst.stdout || '').slice(0, 120)}`);
}

// ---- R44-3: --compact is not claimed as a working feature ----------------
{
    const compactLine = helpText.split('\n').find(l => /--compact/.test(l)) || '';
    check('R44-3a --compact is not claimed to skip rehydration',
        !/summaries only/i.test(compactLine),
        `line=${JSON.stringify(compactLine)}`);
    check('R44-3b --compact line says it is not wired',
        /not wired/i.test(compactLine), `line=${JSON.stringify(compactLine)}`);
}

// ---- R44-4: quoted defaults match getSettings() --------------------------
{
    const settings = require(path.join(REPO, 'lib', 'search')).getSettings();
    const limitLine = helpText.split('\n').find(l => /-l, --limit/.test(l)) || '';
    check('R44-4a --limit default matches rag.limitMax',
        limitLine.includes(String(settings.ragLimitMax)) && !/default: 5\b/.test(limitLine),
        `line=${JSON.stringify(limitLine)} limitMax=${settings.ragLimitMax}`);

    const tokenLine = helpText.split('\n').find(l => /-t, --max-tokens/.test(l)) || '';
    check('R44-4b --max-tokens default matches rag.tokenLimit',
        tokenLine.includes(String(settings.ragTokenLimit)) && !/default: 2000\b/.test(tokenLine),
        `line=${JSON.stringify(tokenLine)} tokenLimit=${settings.ragTokenLimit}`);
}

// ---- R44-5: control — help itself is intact ------------------------------
{
    check('R44-5a --help exits 0', help.status === 0, `status=${help.status}`);
    for (const token of ['Usage:', '--hybrid', '--hyde', '--stats', '--rerank', '--mode basic|rag|hybrid']) {
        check(`R44-5b help still documents ${token}`, helpText.includes(token),
            'missing from help');
    }
    const r = run(['--stats']);
    check('R44-5c --stats still exits 0 (documented command works)',
        r.status === 0, `status=${r.status} stderr=${String(r.stderr || '').slice(0, 160)}`);
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'}: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
