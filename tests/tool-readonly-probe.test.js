#!/usr/bin/env node
/**
 * Read-only probe pins (vant#683)
 *
 * THE GAP: the capability contract is DERIVED from two name-based classifiers,
 * so a tool that is declared read-only can still write. Nothing in the tree
 * proved a read row does not write.
 *
 * THE PROBE (scripts/tool-contract.js `--probe`): classify every tool by the
 * rule READONLY_RULE, then run a sample of read-classified tools against a temp
 * brain, snapshot the tree around each call, and refuse when a byte changed.
 *
 * DISCRIMINATION, stated honestly: before this change no probe existed, so
 * every pin here fails pre-fix with a missing function (a missing contract, not
 * a behaviour flip). The BEHAVIOURAL pairs are P2/P3 (a dispatcher that writes
 * is refused, the same fixture clean passes) and P4/P5 (an error without a
 * write is a skip; a write that also throws is still a WRITE, because a tool
 * that writes and then throws has written).
 *
 * Run: node tests/tool-readonly-probe.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'tool-contract.js');
const contract = require(SCRIPT);

const results = { passed: 0, failed: 0 };
function report(name, ok, detail) {
    if (ok) { results.passed++; console.log('  \u2713 ' + name); }
    else { results.failed++; console.log('  \u2717 ' + name + (detail === undefined ? '' : ': ' + detail)); }
}

const roots = [];
function fixtureTree() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-probe-pin-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'models', 'private', 'vant'), { recursive: true });
    fs.writeFileSync(path.join(root, 'models', 'private', 'vant', 'identity.md'), '# identity\n');
    return root;
}

function run(args, opts) {
    const r = cp.spawnSync(process.execPath, [SCRIPT, ...args], Object.assign({
        encoding: 'utf8',
        timeout: 120000
    }, opts || {}));
    const stdout = String(r.stdout || '');
    const marked = stdout.split('\n').filter((l) => l.startsWith('PROBE-JSON ')).pop();
    return {
        status: r.status,
        stdout,
        stderr: String(r.stderr || ''),
        json: (() => {
            if (!marked) return null;
            try { return JSON.parse(marked.slice('PROBE-JSON '.length)); } catch (e) { return null; }
        })()
    };
}

/**
 * Every pin that spends a single process import gets one; this suite spawns
 * children three times (the usage pins and the live probe) and each carries a
 * timeout above.
 */
console.log('\n\ud83d\udd0e READ-ONLY PROBE (vant#683)\n');

// ------------------------------------------------------------------- P1 ---
// The census and the sample must stay in step: a sampled tool that drifts out
// of the read-only class is graded as unclassified, so the sample cannot lie
// about the class it claims to grade.
{
    const rows = contract.buildRows();
    const census = contract.classifyReadOnly(rows);
    const outside = contract.PROBE_SAMPLE.filter((t) => !census.readOnly.includes(t));
    report('P1 the sample is inside the read-only class (' + census.census.readOnly + ' of ' + rows.length + ')',
        census.rule === contract.READONLY_RULE
            && census.readOnly.length >= 5
            && census.census.readOnly + census.census.writing === rows.length
            && outside.length === 0,
        JSON.stringify({ census: census.census, outside }));
}

// ------------------------------------------------------------------- P2 ---
// Behavioural pair with P3: a dispatcher that writes one byte is refused, and
// the changed path is named.
{
    const root = fixtureTree();
    const out = contract.probeReadOnly({
        root,
        sample: ['tool_a', 'tool_b'],
        readOnly: ['tool_a', 'tool_b'],
        dispatch: (tool) => {
            fs.writeFileSync(path.join(root, 'models', 'private', 'vant', tool + '-wrote.md'), 'x');
            return { tool, ok: true };
        }
    });
    const first = out.results[0];
    report('P2 a read-classified tool that writes a byte is refused and named',
        out.ok === false && out.wrote === 2 && first.status === 'wrote'
            && first.changes.length === 1
            && /^added models\/private\/vant\/tool_a-wrote\.md$/.test(first.changes[0].kind + ' ' + first.changes[0].path),
        JSON.stringify({ ok: out.ok, wrote: out.wrote, first }));
}

// ------------------------------------------------------------------- P3 ---
// Behavioural pair with P2: the same fixture, a dispatcher that writes nothing.
{
    const root = fixtureTree();
    const out = contract.probeReadOnly({
        root,
        sample: ['tool_a', 'tool_b'],
        readOnly: ['tool_a', 'tool_b'],
        dispatch: (tool) => ({ tool, ok: true, result: {} })
    });
    report('P3 a read tool that writes nothing passes, and the run is counted',
        out.ok === true && out.ran === 2 && out.wrote === 0 && out.skipped === 0
            && out.results.every((r) => r.status === 'clean'),
        JSON.stringify({ ok: out.ok, ran: out.ran, results: out.results }));
}

// ------------------------------------------------------------------- P4 ---
// A skip is not a pass: an error with no write is counted in `skipped`, named
// with its code, and kept out of `ran`.
{
    const root = fixtureTree();
    const out = contract.probeReadOnly({
        root,
        sample: ['tool_a', 'tool_b'],
        readOnly: ['tool_a', 'tool_b'],
        dispatch: (tool) => tool === 'tool_a'
            ? { tool, ok: true }
            : { tool, ok: false, code: 'MCP_INPUT_INVALID', error: 'missing required param: name' }
    });
    const skipped = out.results[1];
    report('P4 a tool that errors without writing is skipped, counted, and not a pass',
        out.ok === true && out.ran === 1 && out.skipped === 1 && skipped.status === 'skipped'
            && /requires arguments/.test(skipped.reason),
        JSON.stringify({ ran: out.ran, skipped: out.skipped, reason: skipped.reason }));
}

// ------------------------------------------------------------------- P5 ---
// Behavioural pair with P4: the write is graded BEFORE the error, so a tool
// that writes and then throws cannot hide behind the skip.
{
    const root = fixtureTree();
    const out = contract.probeReadOnly({
        root,
        sample: ['tool_a'],
        readOnly: ['tool_a'],
        dispatch: (tool) => {
            fs.appendFileSync(path.join(root, 'models', 'private', 'vant', 'identity.md'), '\n+ hidden write\n');
            return { tool, ok: false, code: 'E_BOOM', error: 'the handler threw after writing' };
        }
    });
    const first = out.results[0];
    report('P5 a write followed by a throw is a WRITE, never a skip',
        out.ok === false && out.wrote === 1 && out.skipped === 0 && first.status === 'wrote'
            && first.changes.some((c) => c.kind === 'changed' && /identity\.md$/.test(c.path)),
        JSON.stringify({ ok: out.ok, wrote: out.wrote, skipped: out.skipped, first }));
}

// ------------------------------------------------------------------- P6 ---
// A sample entry outside the class is refused, not graded: the probe may not
// vouch for a tool the rule does not call read-only.
{
    const root = fixtureTree();
    const out = contract.probeReadOnly({
        root,
        sample: ['tool_a', 'vant_memory_state'],
        readOnly: ['tool_a'],
        dispatch: (tool) => ({ tool, ok: true })
    });
    report('P6 a sampled tool outside the read-only class is refused by name',
        out.ok === false && out.unknown === 1 && out.results.length === 2
            && out.results[1].status === 'unclassified'
            && /read AND guest verdict read/.test(out.results[1].reason),
        JSON.stringify({ unknown: out.unknown, second: out.results[1] }));
}

// ------------------------------------------------------------------- P7 ---
// A sample entry the registry does not hold is "unknown", never a clean pass.
{
    const root = fixtureTree();
    const out = contract.probeReadOnly({
        root,
        sample: ['ghost_tool'],
        readOnly: ['ghost_tool'],
        dispatch: (tool) => ({ tool, ok: false, code: 'not found', error: 'not found' })
    });
    report('P7 a tool the registry does not hold is refused as unknown',
        out.ok === false && out.unknown === 1 && out.results[0].status === 'unknown',
        JSON.stringify(out.results[0]));
}

// ------------------------------------------------------------------- P8 ---
// The snapshot itself: added, changed and removed are three different kinds.
{
    const root = fixtureTree();
    const rel = path.join(root, 'models', 'private', 'vant');
    const before = contract.snapshotTree(root);
    fs.writeFileSync(path.join(rel, 'new.md'), 'n');
    fs.writeFileSync(path.join(rel, 'identity.md'), '# changed\n');
    fs.writeFileSync(path.join(rel, 'identity.md.lock'), 'lock\n');
    const changes = contract.diffTrees(before, contract.snapshotTree(root));
    const kinds = changes.map((c) => c.kind + ':' + c.path).sort();
    report('P8 the snapshot sees an added file and a changed file, and ignores a lock file',
        kinds.length === 2
            && kinds[0] === 'added:models/private/vant/new.md'
            && kinds[1] === 'changed:models/private/vant/identity.md',
        JSON.stringify(changes));
}

// ------------------------------------------------------------------- P9 ---
// Usage shape: --help exits 0 and names the probe, a bad flag and an empty
// sample exit 2. No child of the probe runs here.
{
    const help = run(['--help']);
    const bad = run(['--wat']);
    const empty = run(['--probe', '--sample']);
    report('P9 --help exits 0; an unknown flag and an empty --sample exit 2',
        help.status === 0 && /--probe/.test(help.stdout) && bad.status === 2 && empty.status === 2,
        JSON.stringify({ help: help.status, bad: bad.status, empty: empty.status }));
}

// ------------------------------------------------------------------- P10 ---
// The live half: two real tools through the real dispatch path, against a temp
// brain, with the temp tree removed afterwards. This is the pin that proves the
// mechanism is not a fixture-only trick.
{
    const live = run(['--probe', '--json', '--sample', 'agent_list,compute_list']);
    const report_ = live.json;
    report('P10 the live probe runs two real read tools and writes nothing',
        live.status === 0 && !!report_ && report_.ok === true && report_.ran === 2
            && report_.wrote === 0 && report_.skipped === 0
            && report_.results.every((r) => r.status === 'clean'),
        JSON.stringify({ status: live.status, report: report_ && { ok: report_.ok, ran: report_.ran, wrote: report_.wrote } }));
    const leftovers = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('vant-tool-probe-'));
    report('P10b the probe removes its temp brain', leftovers.length === 0, JSON.stringify(leftovers));
}

for (const root of roots) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* best effort */ }
}

console.log('\nPassed: ' + results.passed + '  Failed: ' + results.failed + '\n');
process.exit(results.failed === 0 ? 0 : 1);
