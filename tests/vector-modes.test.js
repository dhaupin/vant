'use strict';
/**
 * tests/vector-modes.test.js — the retrieval lane has THREE peers.
 *
 * The property under test is not "the default works". It is that 'git' and
 * 'vector' resolve through the SAME resolver, with the same shape, from the
 * same precedence chain, and that an unknown word REFUSES instead of reading
 * as the looser `local` path.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const modes = require('../lib/vector-modes');
const config = require('../lib/config');

const ROOT = path.resolve(__dirname, '..');
const ENV = 'VANT_VECTOR_MODE';

function withEnv(value, fn) {
    const before = process.env[ENV];
    if (value === undefined) delete process.env[ENV];
    else process.env[ENV] = value;
    try {
        return fn();
    } finally {
        if (before === undefined) delete process.env[ENV];
        else process.env[ENV] = before;
    }
}

test('the default is local: nothing changes until an operator asks', () => {
    withEnv(undefined, () => {
        const resolved = modes.resolve({ brain: undefined });
        assert.equal(resolved.mode, 'local');
        assert.equal(resolved.source, 'default');
        assert.equal(resolved.connector, null);
        assert.equal(resolved.adapter, null);
        assert.match(resolved.reason, /default local/);
    });
});

test('git and vector are equal modes with the same answer shape', () => {
    const git = modes.resolve({ mode: 'git' });
    const vector = modes.resolve({ mode: 'vector' });
    for (const resolved of [git, vector]) {
        assert.deepEqual(
            Object.keys(resolved).sort(),
            ['adapter', 'connector', 'detail', 'kind', 'mode', 'reason', 'source'].sort()
        );
        assert.equal(resolved.source, 'option');
    }
    assert.equal(git.connector, 'git-vector');
    assert.equal(git.adapter, 'git-vector');
    assert.equal(git.kind, 'files');
    assert.equal(vector.connector, 'mycelium');
    assert.equal(vector.adapter, 'mycelium');
    assert.equal(vector.kind, 'service');
});

test('case and whitespace do not invent a mode and do not refuse a known one', () => {
    assert.equal(modes.resolve({ mode: '  GIT ' }).mode, 'git');
    assert.equal(modes.resolve({ mode: 'Vector' }).mode, 'vector');
});

test('precedence: option > env > brain > default', () => {
    assert.equal(modes.resolve({ mode: 'local', env: { [ENV]: 'git' }, brain: 'vector' }).mode, 'local');
    assert.equal(modes.resolve({ env: { [ENV]: 'git' }, brain: 'vector' }).mode, 'git');
    assert.equal(modes.resolve({ env: {}, brain: 'vector' }).mode, 'vector');
    assert.equal(modes.resolve({ env: {}, brain: 'git' }).source, 'brain');
    assert.equal(modes.resolve({ env: {}, brain: undefined }).source, 'default');
});

test('env carries into the real process, and the reason names the var', () => {
    withEnv('git', () => {
        const resolved = modes.resolve();
        assert.equal(resolved.mode, 'git');
        assert.equal(resolved.source, 'env');
        assert.match(resolved.reason, /VANT_VECTOR_MODE=git/);
        assert.equal(config.vectorMode(), 'git');
        assert.equal(config.get('vector.mode'), 'git');
    });
});

test('a non-string or unknown mode refuses typed, never falls back', () => {
    // null/undefined mean "no explicit choice" (documented), not a mode.
    assert.equal(modes.resolve({ mode: null, env: {}, brain: undefined }).source, 'default');
    for (const bad of ['vendored', 'snapshots', 'auto', '', 7]) {
        assert.throws(
            () => modes.resolve({ mode: bad }),
            (error) => {
                assert.equal(error.code, 'CONFIG_INVALID');
                assert.match(error.message, /vector mode/);
                assert.match(error.message, /known: git, vector, local/);
                return true;
            },
            'expected a typed refusal for ' + JSON.stringify(bad)
        );
    }
});

test('create() for local answers nulls and does not need any module', () => {
    const built = modes.create({ mode: 'local' });
    assert.equal(built.connector, null);
    assert.equal(built.adapter, null);
    assert.equal(built.mode, 'local');
});

test('create() for a lane names the missing file instead of a bare MODULE_NOT_FOUND', () => {
    const connectorFile = path.join(ROOT, 'lib', 'connectors', 'git-vector.js');
    const adapterFile = path.join(ROOT, 'lib', 'adapters', 'git-vector.js');
    const installed = fs.existsSync(connectorFile) && fs.existsSync(adapterFile);
    if (installed) {
        const built = modes.create({ mode: 'git' });
        assert.equal(built.mode, 'git');
        assert.ok(built.connector, 'the installed git lane answers a connector instance');
        return;
    }
    assert.throws(
        () => modes.create({ mode: 'git' }),
        (error) => {
            assert.equal(error.code, 'CONFIG_INVALID');
            assert.match(error.message, /lib\/(connectors|adapters)\/git-vector\.js/);
            assert.match(error.message, /VANT_VECTOR_MODE=local/);
            return true;
        }
    );
    assert.equal(modes.available('git'), false);
    assert.equal(modes.available('local'), true);
});

test('healthRow reports the mode, its source, and whether the lane is installed', () => {
    const row = modes.healthRow({ mode: 'local' });
    assert.equal(row.id, 'vector-mode');
    assert.equal(row.status, 'ok');
    assert.match(row.detail, /^local \(option\) - /);
    // The row is a sentence an operator reads, not a dump of the resolver's
    // reason: mode, where the choice came from, then the lane or its miss.
    assert.ok(!row.detail.includes('option: explicit'), 'detail must not repeat the reason text');
    const git = modes.healthRow({ mode: 'git' });
    assert.ok(['ok', 'warn'].includes(git.status));
    assert.match(git.detail, /^git \(option\) - /);
});
