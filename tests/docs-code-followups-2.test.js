#!/usr/bin/env node
/**
 * Pins for the remaining docs accuracy follow-ups.
 *
 *   C1  cache.configure() keeps explicit zero values
 *   R1  rerank help uses real verbs and no file argument
 *   B1  bump commits package.json before it creates the tag
 *   H1  help/rate advertise the local QoS limiter, not GitHub quota
 *   S1  sync help and docs agree that --force aliases --reset
 *   K1  brain-checksums prose says five answers, not six
 *   W1  chain-witness header and docs include sandbox in the chain
 *   Y1  relay comments/docs no longer say the channel key is never held
 *   D1  Docker compose/docs keep GITHUB_REPO in config.ini, not the env
 *
 * Run: node tests/docs-code-followups-2.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const YAML = require('yaml');

require('./scratch-brain').scratchBrain('docs-followups-2-' + process.pid);

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;

function pin(name, fn) {
    try {
        fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function runBin(bin, args, opts = {}) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', bin), ...args], {
        cwd: opts.cwd || ROOT,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, VANT_GATE_QUIET: '1', ...(opts.env || {}) }
    });
    return { code: r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-followups2-'));

pin('C1 cache.configure() keeps explicit zero values and enforces maxBytes 0', () => {
    const { Cache } = require(path.join(ROOT, 'lib', 'cache'));
    const c = new Cache({ maxSize: 20, maxBytes: 1000, maxPools: 2, defaultTTL: 1000 });
    const cfg = c.configure({ maxSize: 0, maxBytes: 0, maxPools: 0, defaultTTL: 0 });
    assert.deepStrictEqual(
        { maxSize: cfg.maxSize, maxBytes: cfg.maxBytes, maxPools: cfg.maxPools, defaultTTL: cfg.defaultTTL },
        { maxSize: 0, maxBytes: 0, maxPools: 0, defaultTTL: 0 });
    assert.throws(() => c.set('k', 'v'), /maxBytes/);
});

pin('R1 rerank help has no dotted verbs or file argument, and points at refine', () => {
    const own = runBin('rerank.js', ['--help']);
    assert.strictEqual(own.code, 0, own.out);
    assert.ok(!/rerank\.compress|rerank\.refine|<file>|lessons\.md/.test(own.out), own.out);
    assert.match(own.out, /vant rerank compress \[options\]/);
    assert.match(own.out, /vant rerank refine <query>/);
    const hub = runBin('help.js', ['rerank']);
    assert.ok(!/compress <file>|pipeline/.test(hub.out), hub.out);
    assert.match(hub.out, /compress \| refine/);
    assert.ok(!/compress <file>|pipeline/.test(read('bin/vant.js')));
});

pin('B1 bump commits package.json before creating the annotated tag', () => {
    const dir = path.join(TMP, 'bump-repo');
    fs.mkdirSync(dir, { recursive: true });
    const git = (args) => execFileSync('git', args, {
        cwd: dir, encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' }
    });
    git(['init', '-q']);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bump-test', version: '1.2.3' }, null, 2) + '\n');
    git(['add', 'package.json']);
    git(['commit', '-q', '-m', 'initial']);
    const r = runBin('bump.js', ['patch', '--yes'], {
        cwd: dir,
        env: { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' }
    });
    assert.strictEqual(r.code, 0, r.out);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.version, '1.2.4');
    assert.strictEqual(git(['log', '-1', '--format=%s']).trim(), 'release: v1.2.4');
    assert.deepStrictEqual(git(['tag', '--list']).trim().split('\n'), ['v1.2.4']);
    assert.strictEqual(git(['rev-parse', 'v1.2.4^{commit}']).trim(), git(['rev-parse', 'HEAD']).trim());
    assert.strictEqual(git(['show', 'HEAD:package.json']), fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.strictEqual(git(['status', '--porcelain']).trim(), '');
});

pin('H1 help and hub describe vant rate as the local QoS limiter, not GitHub quota', () => {
    const h = runBin('help.js', ['rate']);
    assert.ok(!/GitHub/i.test(h.out), h.out);
    assert.match(h.out, /local QoS rate limiter/i);
    const vant = read('bin/vant.js');
    assert.ok(!/Show GitHub API rate limit|Show GitHub rate limit/.test(vant));
});

pin('S1 sync help and docs list --force as the --reset alias', () => {
    const h = runBin('sync.js', ['--help']);
    assert.strictEqual(h.code, 0, h.out);
    assert.match(h.out, /--force\s+Alias for --reset/);
    const githubDoc = read('docs/integrations/github.md');
    assert.ok(!/There is no `--force` alias/.test(githubDoc));
    assert.match(githubDoc, /--reset` \(alias `--force`\)/);
});

pin('K1 brain-checksums code, tests, and docs say five answers', () => {
    for (const rel of ['lib/brain-checksums.js', 'tests/brain-checksums.test.js',
        'docs/operations/brain-integrity.md', 'docs/operations/runbook-brain-corruption.md']) {
        const text = read(rel);
        assert.ok(!/six answers/i.test(text), rel + ' still says six answers');
        assert.match(text, /five answers/i, rel + ' does not say five answers');
    }
});

pin('W1 chain-witness header and docs include sandbox in the chain', () => {
    const header = read('lib/chain-witness.js').split('\n').slice(0, 12).join('\n');
    assert.match(header, /pipeline\.run -> sandbox -> vaf -> qos -> escrow/);
    const doc = read('docs/operations/chain-witness.md');
    assert.ok(!/then VAF, QoS and escrow/.test(doc));
    assert.ok(!/no capability, VAF, QoS or escrow gate/.test(doc));
    assert.match(doc, /sandbox, VAF, QoS and escrow/);
    assert.match(doc, /no sandbox capability, VAF, QoS or escrow gate/);
});

pin('Y1 relay comments and docs do not claim the channel key is never held', () => {
    for (const rel of ['bin/relay.js', 'lib/api.js', 'docs/operations/relay.md']) {
        const text = read(rel);
        assert.ok(!/never held/i.test(text), rel + ' still claims a key is never held');
        assert.match(text, /channel key/i, rel + ' no longer describes the endpoint channel key');
    }
});

pin('D1 Docker compose and docs keep GITHUB_REPO in config.ini, not the environment', () => {
    const compose = YAML.parse(read('docker-compose.yml'));
    for (const name of ['app', 'bot']) {
        const env = (compose.services[name].environment || []).map(String);
        assert.ok(!env.some((line) => /^GITHUB_REPO=/.test(line)), name + ' still sets GITHUB_REPO');
    }
    const dockerDoc = read('docs/integrations/docker.md');
    assert.ok(!/-e GITHUB_REPO|name: GITHUB_REPO|\| `GITHUB_REPO` \| For GitHub sync/.test(dockerDoc));
    assert.match(dockerDoc, /`vant sync` reads `GITHUB_REPO` from `config\.ini`, not from the environment/);
    const telegramDoc = read('docs/integrations/telegram-bot.md');
    assert.ok(!/-e GITHUB_REPO/.test(telegramDoc));
    const githubDoc = read('docs/integrations/github.md');
    assert.ok(!/export GITHUB_REPO/.test(githubDoc));
    assert.ok(!/#\s+GITHUB_REPO\s+- Required/.test(read('Dockerfile')));
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* best effort */ }

console.log('\n=== docs code follow-ups 2: ' + passed + ' passed, ' + failed + ' failed ===');
process.exitCode = failed ? 1 : 0;
