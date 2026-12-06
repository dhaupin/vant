#!/usr/bin/env node
/**
 * Audit round 45 pins — the remote/connector require order cannot poison the
 * provider classes any more.
 *
 * `lib/remote.js` used to destructure every connector AT MODULE LOAD
 * (`const { GitHubProvider } = require('./connectors/github')`), while each
 * connector declares `class X extends require('../remote').GitProvider` at ITS
 * load. Requiring a connector first therefore ran remote -> connector(loading)
 * and cached `{}` for that connector, so `remote.GitHubProvider` was
 * `undefined` for the rest of the process. Measured pre-fix, in a fresh child:
 *
 *     require('lib/connectors/github'); require('lib/remote').getAllProviders()
 *     -> Error: GitHubProvider is not a constructor
 *
 * Round 44's connector lane hit this while testing verifyProvider and worked
 * around it by requiring lib/remote first; that is a landmine for any embedder
 * that loads a connector directly (lib/adapters/github-fragmenter.js does).
 *
 *   R45-1  github required FIRST, then remote: getAllProviders() works
 *          (pre-fix: "GitHubProvider is not a constructor")   DISCRIMINATING
 *   R45-2  gitea required FIRST: same                     DISCRIMINATING
 *   R45-3  gitlab / bitbucket / selfhosted first: same    DISCRIMINATING
 *   R45-4  CONTROL: remote first still yields all five providers
 *   R45-5  the provider NAMES are identical in both orders  CONTROL
 *   R45-6  remote.GitHubProvider is a constructor whose instances are
 *          instances of remote.GitProvider in both orders    CONTROL
 *
 * Every pin runs in a FRESH child (a require order is a per-process fact), so
 * the file cannot pass by having loaded remote earlier through some other test.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const NODE_TIMEOUT_MS = 30000;

/**
 * Run `body` in a fresh node process with `require`/`ROOT` in scope.
 * Returns { code, stdout, stderr } — never throws on a non-zero child, so the
 * pins can assert on the failure text itself.
 */
function freshNode(body) {
    const script = `const ROOT = ${JSON.stringify(ROOT)};\n${body}`;
    const out = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: NODE_TIMEOUT_MS,
        env: { ...process.env, VANT_BRAIN: 'vant', CI: '1' }
    });
    return {
        code: out.status,
        signal: out.signal,
        stdout: String(out.stdout || ''),
        stderr: String(out.stderr || '')
    };
}

/** The provider key set, asked after a chosen require order. */
function providerKeysAfter(connectorFile) {
    const body = `
${connectorFile ? `require(ROOT + '/lib/connectors/${connectorFile}');` : ''}
const remote = require(ROOT + '/lib/remote');
const all = remote.getAllProviders({});
const proto = remote.GitProvider;
const gh = remote.GitHubProvider;
console.log(JSON.stringify({
  keys: Object.keys(all).sort(),
  ghType: typeof gh,
  ghInstance: all.github instanceof gh,
  extendsBase: all.github instanceof proto
}));
`;
    const r = freshNode(body);
    assert.strictEqual(r.code, 0,
        `child failed (exit ${r.code}${r.signal ? ', signal ' + r.signal : ''}): ${r.stderr.trim() || r.stdout.trim()}`);
    return JSON.parse(r.stdout.trim().split('\n').pop());
}

const ALL_KEYS = ['bitbucket', 'gitea', 'github', 'gitlab', 'selfhosted'];

const results = [];
function test(name, fn) {
    try {
        const detail = fn();
        results.push({ name, ok: true, detail });
        console.log(`  ✓ ${name}`);
    } catch (e) {
        results.push({ name, ok: false, detail: e.message });
        console.log(`  ✗ ${name}\n      ${e.message}`);
    }
}

console.log('\nAudit round 45 — remote/connector load order\n');

test('R45-1 github required first: getAllProviders() builds every provider', () => {
    const r = providerKeysAfter('github');
    assert.deepStrictEqual(r.keys, ALL_KEYS);
    assert.strictEqual(r.ghType, 'function');
    return r;
});

test('R45-2 gitea required first: same', () => {
    const r = providerKeysAfter('gitea');
    assert.deepStrictEqual(r.keys, ALL_KEYS);
    assert.strictEqual(r.ghType, 'function');
    return r;
});

test('R45-3 gitlab / bitbucket / selfhosted first: same', () => {
    for (const file of ['gitlab', 'bitbucket', 'selfhosted']) {
        const r = providerKeysAfter(file);
        assert.deepStrictEqual(r.keys, ALL_KEYS, `${file}-first lost a provider`);
        assert.strictEqual(r.ghType, 'function', `${file}-first left GitHubProvider undefined`);
    }
    return 'three orders';
});

test('R45-4 CONTROL: remote required first still yields all five', () => {
    const r = providerKeysAfter(null);
    assert.deepStrictEqual(r.keys, ALL_KEYS);
    return r;
});

test('R45-5 the provider name set is identical whatever loaded first', () => {
    const remoteFirst = providerKeysAfter(null).keys;
    const connectorFirst = providerKeysAfter('github').keys;
    assert.deepStrictEqual(connectorFirst, remoteFirst);
    return connectorFirst;
});

test('R45-6 remote.GitHubProvider is a constructor of remote.GitProvider instances', () => {
    for (const file of [null, 'github', 'gitea']) {
        const r = providerKeysAfter(file);
        assert.strictEqual(r.ghInstance, true, `${file || 'remote'}-first: instance check failed`);
        assert.strictEqual(r.extendsBase, true, `${file || 'remote'}-first: not a GitProvider`);
    }
    return 'instance + base in 3 orders';
});

const failed = results.filter((r) => !r.ok);
console.log(`\n  ${results.length - failed.length} passed, ${failed.length} failed\n`);
if (failed.length) process.exit(1);
