#!/usr/bin/env node
/**
 * The tool-tier door: a census that adds up, and a refusal that says so (T1052).
 *
 * `vant tools disable brain_read` printed `enabled=true exposed=true (core,
 * cannot hide)` on STDOUT and exited **0**, so a script that ran
 * `vant tools disable <core> && deploy` was told the tool was hidden when it
 * cannot be. The tier module answered a `core: true` verdict with no code; it
 * now answers `refused: true, code: 'CONFLICT'` and the CLI exits 1.
 *
 * T1/T2 are behavioural against the real CLI (T1 fails pre-fix: exit 0).
 * T3 grades the surface as a census: the three tier counts must sum to the
 * total, the total must equal the row count, no name may appear twice, and
 * every row must carry one of the three tiers. T4 is the shape guard that keeps
 * a live comment from hard-coding a catalog size again (`lib/mcp.js` and
 * `lib/server.js` both claimed "356 tools" while the surface measured 354).
 *
 * child-bounds: bounded - every spawn carries a numeric timeout.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
function pin(name, fn) {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.log('  ✗ ' + name + ': ' + e.message); }
}

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-tiertool-'));
    for (const link of ['bin', 'lib', 'index.js', 'package.json', 'config.example.ini', 'NOTICE.md']) {
        const src = path.join(ROOT, link);
        if (fs.existsSync(src)) fs.symlinkSync(src, path.join(dir, link));
    }
    return dir;
}

function run(dir, argv) {
    return spawnSync(process.execPath,
        ['--preserve-symlinks', '--preserve-symlinks-main', path.join(dir, 'bin', 'vant.js'), ...argv],
        { cwd: dir, timeout: 120000, encoding: 'utf8',
          env: { ...process.env, VANT_BRAIN: '', VANT_GATE_QUIET: '1', VANT_TOOL_TIER: '' } });
}

const CORE = 'brain_read';

pin('T1 disabling a core tool is a refusal with a non-zero exit', () => {
    const dir = fixture();
    try {
        const r = run(dir, ['tools', 'disable', CORE]);
        const out = String(r.stdout || '') + String(r.stderr || '');
        assert.notStrictEqual(r.status, 0, 'a refusal exited 0: ' + out.trim().split('\n').slice(-1)[0]);
        assert.ok(/always exposed|cannot hide/.test(out), 'the refusal did not say why: ' + out.slice(-200));
        // ... and the tool really is still exposed, so the verdict is honest.
        const list = run(dir, ['tools', 'list', '--json']);
        const surface = JSON.parse(String(list.stdout));
        const row = surface.tools.find((t) => t.name === CORE);
        assert.ok(row && row.exposed, 'the core tool left the surface');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('T2 an admin tool needs --grant and the surface agrees', () => {
    const dir = fixture();
    try {
        const enabled = run(dir, ['tools', 'enable', 'vant_sudo_grant']);
        assert.strictEqual(enabled.status, 0, 'enable of a known admin tool failed');
        let surface = JSON.parse(String(run(dir, ['tools', 'list', '--json']).stdout));
        assert.strictEqual(surface.tools.find((t) => t.name === 'vant_sudo_grant').exposed, false,
            'an admin tool was exposed without a grant');
        const granted = run(dir, ['tools', 'enable', '--grant', 'vant_sudo_grant']);
        assert.strictEqual(granted.status, 0);
        surface = JSON.parse(String(run(dir, ['tools', 'list', '--json']).stdout));
        assert.strictEqual(surface.tools.find((t) => t.name === 'vant_sudo_grant').exposed, true,
            '--grant did not expose the admin tool');
        const disabled = run(dir, ['tools', 'disable', 'vant_sudo_grant']);
        assert.strictEqual(disabled.status, 0, 'disabling an extended/admin tool is not a refusal');
        surface = JSON.parse(String(run(dir, ['tools', 'list', '--json']).stdout));
        assert.strictEqual(surface.tools.find((t) => t.name === 'vant_sudo_grant').exposed, false,
            'disable left the admin tool exposed');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

pin('T3 the surface is a census that adds up', () => {
    const surface = require('../lib/mcp').toolSurface();
    assert.strictEqual(surface.total, surface.tools.length, 'total disagrees with the row count');
    const sum = surface.counts.core + surface.counts.extended + surface.counts.admin;
    assert.strictEqual(sum, surface.total, 'the tier counts do not sum to the total: ' + JSON.stringify(surface.counts));
    const names = surface.tools.map((t) => t.name);
    assert.strictEqual(new Set(names).size, names.length, 'a tool appears twice in the surface');
    const stray = surface.tools.filter((t) => !['core', 'extended', 'admin'].includes(t.tier));
    assert.deepStrictEqual(stray.map((t) => t.name), [], 'rows without a known tier');
    assert.strictEqual(surface.exposed, surface.tools.filter((t) => t.exposed).length);
    // A fresh surface exposes the core tier and nothing else.
    const exposedNonCore = surface.tools.filter((t) => t.exposed && t.tier !== 'core');
    assert.deepStrictEqual(exposedNonCore.map((t) => t.name), [], 'a non-core tool is exposed by default');
});

pin('T4 no live source comment hard-codes the catalog size', () => {
    const offenders = [];
    for (const rel of ['lib/mcp.js', 'lib/server.js', 'bin/tools.js']) {
        const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        for (const line of text.split('\n')) {
            const isComment = /^\s*(\/\/|\*|\/\*)/.test(line);
            if (isComment && /\b\d{3,4}\s+tools\b/i.test(line)) offenders.push(rel + ': ' + line.trim().slice(0, 80));
        }
    }
    assert.deepStrictEqual(offenders, [], 'a comment pins the catalog size, which drifts:\n  ' + offenders.join('\n  '));
});

console.log('\n=== tool tier door pins: ' + passed + ' passed, ' + failed + ' failed ===');
process.exitCode = failed ? 1 : 0;
