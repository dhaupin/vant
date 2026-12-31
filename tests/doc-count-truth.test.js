#!/usr/bin/env node
/**
 * Documented count drift pin.
 *
 * The product prints counts at runtime; documents repeat them. This suite is
 * deliberately narrow: it reads only counts that are cheap and stable to get
 * from a checkout - CLI help, the tools JSON, and the test-suite census - and
 * checks the few docs that restate them. It does not guess at prose, scan all
 * numbers, or run the full health/doctor/qc batteries.
 *
 *   C1  CLI help: qc 9 round-trips, doctor 17 checks, test-all 17 checks
 *   C2  doctor-security description/table and cli.md rows match the check count
 *   C3  quick-start and agent-onboarding state the qc round-trip count
 *   C4  tools list --json total/tier counts match the tier and capability docs
 *   C5  test census matches docs/reference/cli.md and the home stats feed
 *
 * Run: node tests/doc-count-truth.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];

let passed = 0;
let failed = 0;
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function countFrom(text, re, label) {
    const m = text.match(re);
    assert.ok(m, 'cannot parse ' + label + ' from runtime output');
    return Number(m[1]);
}

function lineWith(text, needle) {
    const line = text.split('\n').find((l) => l.includes(needle));
    assert.ok(line, 'missing documented line containing ' + JSON.stringify(needle));
    return line;
}

function countInLine(line, re, label) {
    const m = line.match(re);
    assert.ok(m, 'cannot parse ' + label + ' from: ' + line.trim().slice(0, 180));
    return Number(m[1]);
}

function wordPattern(n) {
    const word = WORDS[n];
    assert.ok(word !== undefined, 'count ' + n + ' is outside the narrow number-word table');
    return '\\b(?:' + n + '|' + word + ')\\b';
}

function runCli(script, args, cwd) {
    const res = spawnSync(process.execPath, [path.join(ROOT, script)].concat(args), {
        cwd,
        env: Object.assign({}, process.env, {
            VANT_GATE_STRICT: '0',
            VANT_GATE_QUIET: '1',
            VANT_BRAIN_QUIET: '1'
        }),
        encoding: 'utf8',
        timeout: 30000
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
        throw new Error(script + ' exited ' + res.status + ': ' + String(res.stderr || '').trim().slice(-300));
    }
    return String(res.stdout || '');
}

// The runtime readings are cheap: one help print and one static tool listing,
// both run from a scratch directory so the checkout is never touched.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-doc-count-'));
let help;
let tools;
try {
    help = runCli('bin/vant.js', ['--help'], TMP);
    tools = JSON.parse(runCli('bin/tools.js', ['list', '--json'], TMP));
} finally {
    fs.rmSync(TMP, { recursive: true, force: true });
}

const counts = {
    qc: countFrom(help, /vant qc\b[^\n]*?(\d+)\s+round-trips/, 'vant qc round-trips'),
    doctor: countFrom(help, /vant doctor\b[^\n]*?(\d+)\s+checks\b/, 'vant doctor checks'),
    testAll: countFrom(help, /vant test-all\b[^\n]*?(\d+)-check self-test\b/, 'vant test-all checks')
};
const cliDoc = read('docs/reference/cli.md');

console.log('\n\ud83d\udcd0 DOC COUNT TRUTH\n');

check('C1 CLI help prints the counts the pin reads', () => {
    assert.ok(counts.qc > 0 && counts.doctor > 0 && counts.testAll > 0,
        'unexpected zero count: ' + JSON.stringify(counts));
});

check('C2 doctor count matches doctor-security.md and cli.md', () => {
    const doctorDoc = read('docs/operations/doctor-security.md');
    const desc = lineWith(doctorDoc, 'description:');
    assert.ok(new RegExp(wordPattern(counts.doctor) + '\\s+checks\\b', 'i').test(desc),
        'doctor-security description does not state ' + counts.doctor + ' checks');

    const lines = doctorDoc.split('\n');
    const start = lines.findIndex((l) => l.startsWith('| Check | Severity |'));
    assert.ok(start >= 0, 'doctor-security checks table not found');
    let rows = 0;
    for (let i = start + 2; i < lines.length && lines[i].startsWith('|'); i++) rows++;
    assert.strictEqual(rows, counts.doctor,
        'doctor-security table has ' + rows + ' rows; runtime prints ' + counts.doctor);

    const doctorRow = lineWith(cliDoc, '| `vant doctor` |');
    assert.strictEqual(countInLine(doctorRow, /(\d+)\s+checks\b/, 'cli.md doctor'), counts.doctor,
        'docs/reference/cli.md doctor count drifted');
    const testAllRow = lineWith(cliDoc, '| `vant test-all` |');
    assert.strictEqual(countInLine(testAllRow, /(\d+)-check self-test\b/, 'cli.md test-all'), counts.testAll,
        'docs/reference/cli.md test-all count drifted');
});

check('C3 qc count matches quick-start.md and agent-onboarding.md', () => {
    const quick = read('docs/getting-started/quick-start.md');
    const onboarding = read('docs/getting-started/agent-onboarding.md');
    assert.ok(new RegExp(wordPattern(counts.qc) + '\\s+end-to-end round-trips', 'i').test(quick),
        'quick-start.md does not state ' + counts.qc + ' end-to-end round-trips');
    assert.ok(new RegExp(wordPattern(counts.qc) + '\\s+checks in fresh processes', 'i').test(onboarding),
        'agent-onboarding.md does not state ' + counts.qc + ' checks in fresh processes');
});

check('C4 tools counts match the tier and capability docs', () => {
    assert.ok(tools && tools.counts && Number.isInteger(tools.total),
        'tools list --json did not return the expected counts');
    assert.strictEqual(tools.counts.core + tools.counts.extended + tools.counts.admin, tools.total,
        'runtime tier counts do not sum to total');
    assert.strictEqual(tools.exposed, tools.counts.core, 'exposed count does not equal the core tier count');

    const runtime = read('docs/runtime/mcp.md');
    const tierSentence = 'The current tree has ' + tools.total + ' registered tools: '
        + tools.counts.core + ' core, ' + tools.counts.extended + ' extended, and '
        + tools.counts.admin + ' admin.';
    assert.ok(runtime.includes(tierSentence), 'docs/runtime/mcp.md tier counts drifted');

    const catalog = read('docs/reference/mcp-tools.md');
    assert.ok(catalog.includes('(' + tools.total + ' tools)'), 'mcp-tools.md total drifted');
    assert.ok(catalog.includes('| `core` | every install, always | the ' + tools.counts.core + ' tools listed below |'),
        'mcp-tools.md core tier count drifted');

    const capabilities = read('docs/reference/tool-capabilities.md');
    assert.ok(capabilities.includes('Tool count: ' + tools.total + ' (registry: ' + tools.total + ').'),
        'tool-capabilities.md tool count drifted');

    const mapLine = lineWith(read('docs/dashboard/tool-map.md'), 'Current totals:');
    const map = mapLine.match(/Current totals: (\d+) tools, with (\d+) guided, (\d+) explorer-only, and (\d+) cli-only\./);
    assert.ok(map, 'cannot parse dashboard/tool-map.md current totals');
    assert.strictEqual(Number(map[1]), tools.total, 'dashboard/tool-map.md total drifted');
    assert.strictEqual(Number(map[2]) + Number(map[3]) + Number(map[4]), tools.total,
        'dashboard/tool-map.md class counts do not sum to the runtime total');
});

check('C5 test-suite census matches cli.md and home stats.json', () => {
    const suites = fs.readdirSync(path.join(ROOT, 'tests'), { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js')).length;
    const m = cliDoc.match(/runs every `tests\/\*\.test\.js` suite \((\d+) today\)/);
    assert.ok(m, 'cannot find the suite-count sentence in docs/reference/cli.md');
    assert.strictEqual(Number(m[1]), suites,
        'docs/reference/cli.md suite count is ' + m[1] + '; census is ' + suites);

    const stats = JSON.parse(read('web/home/src/generated/stats.json'));
    const pkg = JSON.parse(read('package.json'));
    assert.strictEqual(stats.testSuites, suites,
        'home stats testSuites is ' + stats.testSuites + '; census is ' + suites);
    assert.strictEqual(stats.mcp, tools.total,
        'home stats mcp is ' + stats.mcp + '; runtime total is ' + tools.total);
    assert.strictEqual(stats.version, pkg.version,
        'home stats version is ' + stats.version + '; package.json is ' + pkg.version);
});

console.log('\n  ' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed > 0 ? 1 : 0);
