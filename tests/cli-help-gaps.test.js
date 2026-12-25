#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-cli-help-gaps');

/**
 * CLI help and behavior pins from the help-truth pass.
 *
 * Help screens used to lie in ways the generic smoke gate cannot see:
 * `vant keys --help` listed keys, `resolution` and `succession` printed a
 * one-line usage instead of their command list, and `vant docs` claimed to
 * build the site. The kept behavior fixes below also match documented help:
 * `sandbox info <id>` reaches its placeholder branch, `rerank` accepts the
 * long option forms its help advertises, and `changelog --limit` renders
 * commits instead of "No changes found".
 *
 * Run: node tests/cli-help-gaps.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-cli-help-gaps-'));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + (e && e.message ? e.message : e));
    }
}

function cli(bin, args, opts = {}) {
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    const result = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd: opts.cwd || CWD,
        env,
        encoding: 'utf8',
        timeout: 30000
    });
    if (result.error) throw result.error;
    return result;
}

console.log('\n▶ CLI HELP + BEHAVIOR PINS\n');

test('keys --help shows its help screen, not the key listing', () => {
    const r = cli('keys.js', ['--help']);
    assert.strictEqual(r.status, 0, 'exit: ' + r.stderr);
    assert.ok(/Usage:/.test(r.stdout), 'help lost its usage block');
    assert.ok(/vant keys list/.test(r.stdout), 'help does not show list');
    assert.ok(!/No keys yet|vote-signing identity/.test(r.stdout.replace(/vote-signing identity.*lib\/agent-keys\)/, '')),
        'help fell through to the key listing');
});

test('resolution --help and succession --help show their full command lists', () => {
    const res = cli('resolution.js', ['--help']);
    assert.strictEqual(res.status, 0, 'resolution exit: ' + res.stderr);
    assert.ok(/vant resolution resolve/.test(res.stdout), 'resolution help lost resolve');
    assert.ok(/vant resolution status/.test(res.stdout), 'resolution help lost status');

    const suc = cli('succession.js', ['--help']);
    assert.strictEqual(suc.status, 0, 'succession exit: ' + suc.stderr);
    assert.ok(/vant succession trust <level>/.test(suc.stdout), 'succession help lost trust level');
    assert.ok(/vant succession log/.test(suc.stdout), 'succession help lost log');
});

test('docs --help and docs-build --help describe version stamping, not a site build', () => {
    for (const bin of ['docs.js', 'docs-build.js']) {
        const r = cli(bin, ['--help']);
        assert.strictEqual(r.status, 0, bin + ' exit: ' + r.stderr);
        assert.ok(/frontmatter/i.test(r.stdout), bin + ' help does not mention frontmatter');
        assert.ok(!/Build docs for release/.test(r.stdout), bin + ' help still claims a release build');
    }
});

test('auth --help says most verbs are placeholders', () => {
    const r = cli('auth.js', ['--help']);
    assert.strictEqual(r.status, 0, 'exit: ' + r.stderr);
    assert.ok(/placeholder/i.test(r.stdout), 'auth help does not name placeholder verbs');
    assert.ok(/session/i.test(r.stdout) && /GitHub session/.test(r.stdout), 'auth help lost the real session read');
});

test('shared help rows for docs and auth match the real commands', () => {
    const docs = cli('vant.js', ['help', 'docs']);
    assert.strictEqual(docs.status, 0, 'help docs exit: ' + docs.stderr);
    assert.ok(/Stamp docs version/.test(docs.stdout), 'help docs still says build');
    assert.ok(/frontmatter/.test(docs.stdout), 'help docs lost the stamping explanation');

    const auth = cli('vant.js', ['help', 'auth']);
    assert.strictEqual(auth.status, 0, 'help auth exit: ' + auth.stderr);
    assert.ok(/placeholder/i.test(auth.stdout), 'help auth still describes real account actions');
});

test('representative bins accept the help word with exit 0', () => {
    for (const bin of ['keys.js', 'resolution.js', 'succession.js', 'docs.js', 'docs-build.js', 'sandbox.js', 'rerank.js', 'auth.js']) {
        const r = cli(bin, ['help']);
        assert.strictEqual(r.status, 0, bin + ' help exit: ' + r.stderr);
        assert.ok(/Usage|USAGE|Commands:/i.test(r.stdout), bin + ' help printed no usage or commands');
    }
});

test('sandbox info <id> reaches its placeholder branch and missing id is usage 2', () => {
    const ok = cli('sandbox.js', ['info', 'demo-id']);
    assert.strictEqual(ok.status, 0, 'exit: ' + ok.stderr);
    assert.ok(/Sandbox info: demo-id/.test(ok.stdout), 'info did not print its placeholder answer');

    const bad = cli('sandbox.js', ['info']);
    assert.strictEqual(bad.status, 2, 'missing id should exit 2, got ' + bad.status);
    assert.ok(/Usage: vant sandbox info <id>/.test(bad.stderr), 'missing id lost usage');
});

test('rerank accepts --top-k N and --max-tokens N in space form', () => {
    const topk = cli('rerank.js', ['-s', '--top-k', '10']);
    assert.strictEqual(topk.status, 0, 'top-k exit: ' + topk.stderr);
    assert.ok(/Default Top-K: 10/.test(topk.stdout), 'long --top-k space form was not parsed');

    const tokens = cli('rerank.js', ['-s', '--max-tokens', '4000']);
    assert.strictEqual(tokens.status, 0, 'max-tokens exit: ' + tokens.stderr);
    assert.ok(/Default Max-Tokens: 4000/.test(tokens.stdout), 'long --max-tokens space form was not parsed');
});

test('changelog --limit 2 --format short renders commit rows', () => {
    const r = cli('changelog.js', ['--limit', '2', '--format', 'short'], { cwd: ROOT });
    assert.strictEqual(r.status, 0, 'exit: ' + r.stderr);
    assert.ok(!/No changes found/.test(r.stdout), 'changelog reported no changes in a git checkout');
    const rows = r.stdout.trim().split('\n').filter((line) => /^[0-9a-f]{40} /.test(line));
    assert.ok(rows.length >= 1 && rows.length <= 2, 'expected 1-2 commit rows, got ' + rows.length);
});

test('events help shows tail before flags and flags without tail refuse', () => {
    const help = cli('events.js', ['--help']);
    assert.strictEqual(help.status, 0, 'exit: ' + help.stderr);
    assert.ok(/vant events tail \[--name/.test(help.stdout), 'help still makes tail look optional before flags');
    assert.ok(/put 'tail' before any flags/.test(help.stdout), 'help lost the flags need tail note');

    const bad = cli('events.js', ['--max', '5']);
    assert.strictEqual(bad.status, 2, 'flags without tail should exit 2, got ' + bad.status);
    assert.ok(/Unknown subcommand: --max/.test(bad.stderr), 'flag-first invocation lost its refusal');
});

test('load refuses an unknown option with exit 2 instead of reading it as a name', () => {
    const r = cli('load.js', ['--definitely-not-a-flag-xyz']);
    assert.strictEqual(r.status, 2, 'expected exit 2, got ' + r.status);
    assert.ok(/Unknown option: --definitely-not-a-flag-xyz/.test(r.stderr), 'stderr lost the refused option');
    assert.strictEqual(r.stdout.trim(), '', 'refusal wrote to stdout');
});

test('format and framework refuse unknown subcommands with exit 2', () => {
    for (const bin of ['format.js', 'framework.js']) {
        const r = cli(bin, ['bogus']);
        assert.strictEqual(r.status, 2, bin + ': expected exit 2, got ' + r.status);
        assert.ok(/Unknown subcommand: bogus/.test(r.stderr), bin + ': stderr lost the refusal');
    }
});

console.log('\n=== cli help + behavior pins: ' + passed + ' passed, ' + failed + ' failed ===\n');
try { fs.rmSync(CWD, { recursive: true, force: true }); } catch (e) { /* best effort */ }
process.exit(failed ? 1 : 0);
