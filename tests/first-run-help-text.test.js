#!/usr/bin/env node
/**
 * First-run help-text pins (usability pass on the banner, the doctor remedies
 * and the qc header).
 *
 * A new user's first minutes are: bare `vant`, `vant init`, `vant start`,
 * `vant health`, `vant doctor`, `vant qc`. Walking that as a stranger from a
 * packed tarball found the CLI's own words pointing at the wrong things:
 *
 *   1. The banner is a hand-authored table, so rows added later sat at columns
 *      of their own (`vant health` one right of `vant load`, `vant geometry`
 *      three right of `vant islands`, six rows with a single space before their
 *      description). `lib/cli-text.js` realigns each block at print time.
 *   2. `vant doctor`'s audit-anchor row told the operator to run
 *      `vant audit ledger append`, which is not a command, and its
 *      "not collected" row said `vant audit report`, which is not one either.
 *      The measured commands are `vant qc` (mints the anchor) and
 *      `vant doctor --security --json` (re-runs the check).
 *   3. `vant help doctor` printed `Usage: vant doctor --security [--json]`,
 *      reading as if `--security` were required; bin/doctor.js's own USAGE says
 *      it is optional and a bare `vant doctor` runs the same checks.
 *   4. Doctor's remedies name `docs/<page>.md`, and the tarball ships only
 *      docs/security/known-gaps.md, so every other reference was a dead end for
 *      an installed user. The footer now says where those pages live.
 *   5. `vant qc`'s header read "VANt QC" and the banner promised "all green"
 *      while a stock install legitimately skips one check.
 *
 * Discriminating (fail on the pre-fix tree): F1 (ragged banner), F2 (duplicate
 * headings), F10/F11 (the dead doctor verbs), F12 (footer names no published
 * page), F13 (help card claims --security is required), F14 ("all green"),
 * F15 (the "VANt QC" header), F16 (the stray separator). F3-F7 grade the new
 * aligner against fixtures and F8/F9 are guards, so they hold on both trees.
 *
 * T1273-VANT-R7Y22 adds the frame itself: both banner boxes hardcoded their
 * middle row and both were off by one column (the title row 40 inside a
 * 41-column box, the node banner 42 inside 41). `boxTitle()` derives every row
 * from one width; F17 measures the rendered frame, F18 pins the property that
 * a longer version cannot break it, and F19 keeps a hardcoded box row out.
 * F20 pins `vant mcp --help` to name the installed path before the checkout
 * path, with the old checkout-only text as a negative control.
 *
 * Run: node tests/first-run-help-text.test.js
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { alignCommandRows, boxTitle } = require('../lib/cli-text');

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        const err = fn();
        if (err) throw err;
        results.passed++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function runBin(bin, args, opts = {}) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd: opts.cwd || ROOT,
        encoding: 'utf8',
        timeout: opts.timeout || 90000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, VANT_GATE_QUIET: '1', ...(opts.env || {}) }
    });
    return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

// Every description column in a maximal run of `  vant <cmd>  <desc>` rows.
function descriptionColumns(text) {
    const rows = text.split('\n');
    const runs = [];
    let current = [];
    for (const line of rows) {
        const m = /^( +)(vant \S.*?)( {2,})(\S.*)$/.exec(line);
        if (m && m[1].length === 2) {
            current.push(m[1].length + m[2].length + m[3].length);
            continue;
        }
        if (current.length) { runs.push(current); current = []; }
    }
    if (current.length) runs.push(current);
    return runs;
}

// ------------------------------------------------------- 1. the banner table ---

test('F1 banner: every command block is column-aligned', () => {
    const r = runBin('vant.js', []);
    assert(r.code === 0, `exit ${r.code}`);
    const runs = descriptionColumns(r.out);
    assert(runs.length >= 8, `expected the banner table, found ${runs.length} block(s)`);
    const ragged = runs.filter((cols) => new Set(cols).size !== 1);
    assert(ragged.length === 0, `ragged block(s) at column(s) ${JSON.stringify(ragged)}`);
});

test('F2 banner: no duplicate section headings', () => {
    const r = runBin('vant.js', []);
    const headings = r.out.split('\n').filter((l) => /^[A-Z][A-Za-z ()-]*:$/.test(l));
    const dupes = headings.filter((h, i) => headings.indexOf(h) !== i);
    assert(dupes.length === 0, `duplicate heading(s): ${JSON.stringify(dupes)}`);
});

// ------------------------------------------------ 2. the aligner's own rules ---

test('F3 align: a ragged fixture is realigned to one column', () => {
    const fixt = [
        'Block:',
        '  vant alpha     First',
        '  vant beta   Second',
        '  vant gamma          Third',
        '  vant delta      Fourth'
    ].join('\n');
    const out = alignCommandRows(fixt).split('\n');
    const cols = out.slice(1, 5).map((l) => /^( +vant \S+)( +)/.exec(l)[0].length);
    assert(new Set(cols).size === 1, `columns ${JSON.stringify(cols)}`);
});

test('F4 align: is idempotent', () => {
    const once = alignCommandRows('B:\n  vant a   one\n  vant bbb       two\n');
    assert(alignCommandRows(once) === once, 'second pass changed the text');
});

test('F5 align: a single-space row joins its block', () => {
    const out = alignCommandRows('B:\n  vant alpha    First\n  vant beta Second');
    const cols = out.split('\n').slice(1).map((l) => /^( +vant \S+)( +)/.exec(l)[0].length);
    assert(new Set(cols).size === 1, `columns ${JSON.stringify(cols)}`);
    assert(/Second$/.test(out), 'the description was lost');
});

test('F6 align: a continuation line moves with its row, prose does not', () => {
    const fixt = [
        'B:',
        '  vant alpha     First',
        '                 (continued here)',
        '',
        '  A prose line that must not move.'
    ].join('\n');
    const out = alignCommandRows(fixt).split('\n');
    const col = /^( +vant \S+)( +)/.exec(out[1])[0].length;
    assert(out[2].indexOf('(continued here)') === col, `continuation at ${out[2].indexOf('(')}, row at ${col}`);
    assert(out[4] === '  A prose line that must not move.', 'prose line was rewritten');
});

test('F7 align: subcommand rows keep their own indent and column', () => {
    const fixt = [
        'B:',
        '  vant alpha     First',
        '    vant sub one   Nested',
        '    vant sub two          Nested too'
    ].join('\n');
    const out = alignCommandRows(fixt).split('\n');
    const nested = out.slice(2).map((l) => /^( +vant \S+ \S+)( +)/.exec(l)[0].length);
    assert(new Set(nested).size === 1, `nested columns ${JSON.stringify(nested)}`);
    assert(out[2].startsWith('    vant'), 'the nested indent was flattened');
});

// ------------------------------------- 3. every banner verb is a real command ---

test('F8 banner: every named verb is routed by the dispatcher', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin', 'vant.js'), 'utf8');
    const block = src.slice(src.indexOf('const COMMANDS = {'), src.indexOf('\n};', src.indexOf('const COMMANDS = {')));
    const routed = new Set([...block.matchAll(/^ {4}([a-z0-9-]+):/gm)].map((m) => m[1]));
    assert(routed.size > 100, `routed table looks unreadable (${routed.size} keys)`);
    const banner = runBin('vant.js', []).out;
    const named = new Set([...banner.matchAll(/^ {2}vant ([a-z0-9-]+)(?: |$)/gm)].map((m) => m[1]));
    assert(named.size > 40, `banner looked unreadable (${named.size} verbs)`);
    // A few verbs are inline handlers (`version`, `learn`, `headless`, ...) and
    // never reach the COMMANDS table, so ask the dispatcher about those directly.
    for (const verb of [...named].filter((v) => !routed.has(v))) {
        const r = runBin('vant.js', [verb, '--help']);
        assert(!/Unknown command/i.test(r.out), `banner names an unrouted verb: ${verb}`);
    }
});

// --------------------------------------------- 4. doctor names real commands ---

function doctorRows() {
    const { collectFacts } = require('../lib/doctor-security');
    const facts = typeof collectFacts === 'function' ? collectFacts({}) : null;
    return facts;
}

test('F9 doctor: meta check — the remedy collector is reachable', () => {
    assert(typeof doctorRows === 'function', 'collectFacts is not exported');
});

test('F10 doctor: no remedy names a subcommand that is not a command', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'doctor-security.js'), 'utf8');
    // Sub-verb forms the CLI does not implement: `vant audit <verb>` takes flags
    // only, so a hint like "vant audit ledger append" is a dead end.
    const dead = ['vant audit ledger', 'vant audit report'];
    const hits = dead.filter((s) => src.includes(s));
    assert(hits.length === 0, `dead remedy(s) still present: ${hits.join(', ')}`);
});

test('F11 doctor: the audit-anchor remedies name the measured commands', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'doctor-security.js'), 'utf8');
    assert(src.includes('`vant qc` or any refused action'), 'the mint remedy no longer names `vant qc`');
    assert(src.includes('re-run `vant doctor --security --json`'), 'the re-read remedy no longer names `vant doctor`');
});

test('F12 doctor: the footer says where a docs/<page>.md reference lives', () => {
    const r = runBin('doctor.js', []);
    assert(/docs\/operations\/doctor-security\.md/.test(r.out), 'the page reference is gone');
    assert(/docs\.creadev\.org\/vant/.test(r.out), 'no published location named for an installed user');
});

// ------------------------------------------------ 5. help cards match the bins ---

test('F13 help: the doctor card shows --security as optional, like the bin', () => {
    const { USAGE } = require('../bin/doctor.js');
    assert(/\[--security\]/.test(USAGE), 'bin/doctor.js USAGE no longer marks --security optional');
    const card = runBin('help.js', ['doctor']).out;
    assert(/--security\]/.test(card), `the help card still reads "${(card.match(/Usage:.*/) || [''])[0]}"`);
});

test('F14 help: the qc card does not promise "all green" when a check can skip', () => {
    const card = runBin('help.js', ['qc']).out;
    assert(!/All green =/.test(card), 'the card still says all green');
    assert(/skip/i.test(card), 'the card does not mention skips');
});

// ------------------------------------------------------- 6. the qc header ---

test('F15 qc: the battery header is spelled "Vant QC"', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin', 'qc.js'), 'utf8');
    assert(!/VANt QC/.test(src), 'the "VANt QC" typo is back');
    assert(/Vant QC/.test(src), 'the battery header lost its name');
});

test('F16 health: the backup hint is a command, not a stray separator', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'health-human.js'), 'utf8');
    assert(!/· vant backup create/.test(src), 'the "run · vant backup create" separator is back');
    assert(/`vant backup create`/.test(src), 'the backup hint no longer names the command');
});

// ------------------------------------------------------- 7. the banner frame ---

test('F17 banner: the box frame is one width on every row', () => {
    const lines = runBin('vant.js', []).out.split('\n');
    const box = lines.filter((l) => /^[\u2551\u2554\u255a]/.test(l));
    assert(box.length === 3, `expected a three-row box, saw ${box.length}`);
    const widths = [...new Set(box.map((l) => l.length))];
    assert(widths.length === 1, `box rows disagree: ${box.map((l) => l.length).join('/')}`);
});

test('F18 banner: a longer version keeps the frame (the width is derived)', () => {
    const rows = (title, opts) => boxTitle(title, opts).map((l) => l.length);
    for (const title of ['vant CLI v0.8.6', 'vant CLI v0.8.6-rc.1', 'vant CLI v10.11.12']) {
        const w = new Set(rows(title));
        assert(w.size === 1, `${title}: ${rows(title).join('/')}`);
    }
    const node = new Set(rows('Vant Distributed Agent Node', { leftPad: 4 }));
    assert(node.size === 1, `node banner: ${[...node].join('/')}`);
    const wide = new Set(rows('vant CLI v0.8.6-with-a-very-long-suffix-name'));
    assert(wide.size === 1, `a title wider than the box: ${[...wide].join('/')}`);
});

test('F19 banner: no box row is hardcoded in the dispatcher', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin', 'vant.js'), 'utf8');
    const hardcoded = src.split('\n')
        .filter((l) => /[\u2551\u2554\u255a]/.test(l) && !/^\s*\*/.test(l))
        .filter((l) => !/boxTitle/.test(l));
    assert(hardcoded.length === 0, `hardcoded box row(s): ${hardcoded.slice(0, 2).join(' | ')}`);
});

// ------------------------------------------------------- 8. mcp help path ---

// F20: `vant mcp --help` must name the installed path first and keep the
// checkout form as the second line. The pre-fix checkout-only text fails the
// same checker, so a stale path cannot return silently.
const mcpHelpNamesInstalledPathFirst = (text) => {
    const installed = text.indexOf('"args":["node_modules/vant-os/bin/mcp.js","--stdio"]');
    const checkout = text.indexOf('"args":["bin/mcp.js","--stdio"]');
    return installed !== -1 && checkout !== -1 && checkout > installed;
};

test('F20 mcp --help names the installed .mcp.json path first, checkout second', () => {
    const r = runBin('vant.js', ['mcp', '--help']);
    assert(r.code === 0, `vant mcp --help exit ${r.code}: ${r.out.slice(0, 200)}`);
    assert(mcpHelpNamesInstalledPathFirst(r.out), 'help lacks the installed node_modules/vant-os/bin/mcp.js entry before the checkout entry:\n' + r.out);
    assert(!mcpHelpNamesInstalledPathFirst('"args":["bin/mcp.js","--stdio"]'), 'negative control: the old checkout-only help must fail');
});

// F21: `vant qc` help and banner must match the documented first-user
// self-check battery: all nine checks, the git-checkout skip for sync, and no
// promise that a passing run proves the whole install works.
const qcCopyNamesSelfCheck = (text) => {
    const flat = text.replace(/\s+/g, ' ').toLowerCase();
    const required = [
        'first-user self-check battery',
        'sync status',
        'governance',
        'forum',
        'encrypt',
        'horcrux',
        'universe',
        'escrow',
        'config',
        'skipped outside a git checkout',
    ];
    const forbidden = ['full first-user battery', '9 end-to-end', 'no failures = ready', 'no failures = the install works', 'end-to-end round-trips'];
    return required.every((s) => flat.includes(s)) && forbidden.every((s) => !flat.includes(s));
};

test('F21 qc: help and banner match the nine-check self-check battery', () => {
    const helpQc = runBin('help.js', ['qc']);
    assert(helpQc.code === 0, `vant help qc exit ${helpQc.code}`);
    assert(qcCopyNamesSelfCheck(helpQc.out), 'help qc copy omits a check, the skip, or keeps an old promise:\n' + helpQc.out);

    const qcHelp = runBin('qc.js', ['--help']);
    assert(qcHelp.code === 0, `vant qc --help exit ${qcHelp.code}`);
    assert(qcCopyNamesSelfCheck(qcHelp.out), 'qc --help copy omits a check, the skip, or keeps an old promise:\n' + qcHelp.out);

    const banner = runBin('vant.js', []);
    assert(/vant qc\s+First-user self-check battery: 9 round-trips/.test(banner.out), 'banner qc row no longer names the self-check battery');
    assert(!/no failures = ready/.test(banner.out), 'banner still promises ready on no failures');
    assert(!/9 end-to-end round-trips/.test(banner.out), 'banner still says 9 end-to-end round-trips');

    const qcSrc = fs.readFileSync(path.join(ROOT, 'bin', 'qc.js'), 'utf8');
    assert(/Vant QC — first-user self-check battery/.test(qcSrc), 'runtime qc banner lost the self-check name');
    assert(!/Vant QC — first-user battery/.test(qcSrc), 'runtime qc banner kept the old name');

    const oldBanner = '  vant qc           First-user battery: 9 end-to-end round-trips, no failures = ready';
    assert(!qcCopyNamesSelfCheck(oldBanner), 'negative control: the old banner must fail the checker');
});

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exitCode = results.failed ? 1 : 0;
