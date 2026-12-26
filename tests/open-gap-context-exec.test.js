#!/usr/bin/env node
/**
 * T1119-VANT-BYHKN - lib/context.js dynamic git diff without a shell.
 *
 * The runtime audit named lib/context.js as its one known gap: `_gatherDynamic`
 * ran the fixed shell string `git diff --stat HEAD 2>/dev/null || echo ""` via
 * execSync. The fix runs `git diff --stat HEAD` with execFileSync and a fixed
 * argv array: no shell, stderr ignored, 5000ms timeout, silent on git failure.
 *
 * This suite runs hermetic child processes in temp roots:
 *   1. a real git repo with a modified tracked file yields the git diff dynamic
 *      layer (and the stat text names the modified file)
 *   2. a non-repo directory yields an empty dynamic layer silently (exit 0)
 *   3. a stub execFileSync proves the call shape: `git` + the fixed argv array,
 *      no shell option, 5000ms timeout, stderr ignored; a huge diff is clipped
 *      to MAX_DYNAMIC_DIFF_CHARS with truncated/bytes/keptChars metadata
 *   4. source pin: lib/context.js has no execSync call and the git read is the
 *      argv-only execFileSync call
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CONTEXT = path.join(ROOT, 'lib', 'context.js');

let passed = 0, failed = 0;
const failures = [];

function check(name, cond, detail) {
    if (cond) {
        passed++;
        console.log('  \u2713 ' + name);
    } else {
        failed++;
        failures.push(name + (detail ? ': ' + detail : ''));
        console.log('  \u2717 ' + name + (detail ? ': ' + detail : ''));
    }
}

function lastJson(text) {
    const lines = String(text || '').split('\n').filter((l) => l.trim().startsWith('{'));
    try { return JSON.parse(lines[lines.length - 1]); } catch (_e) { return null; }
}

function makeRoot(label) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-ctx-exec-' + label + '-'));
    const brain = path.join(root, 'models', 'private', 'alpha');
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(brain, 'identity.md'), 'I am ALPHA\n');
    fs.writeFileSync(path.join(root, 'models', 'state.json'),
        JSON.stringify({ stack: ['alpha'], currentBrain: 'alpha', currentBrainType: 'private' }));
    return root;
}

function runChild(cwd, body) {
    return spawnSync(process.execPath, ['-e', body], {
        cwd,
        encoding: 'utf8',
        timeout: 60000,
        env: Object.assign({}, process.env, { VANT_BRAIN: '' }),
    });
}

function buildDynamicBody(extra) {
    return `
        const context = require(${JSON.stringify(CONTEXT)});
        (async () => {
            ${extra || ''}
            const ctx = await context.build({
                brain: 'alpha',
                includeTools: false,
                includeHistory: false,
                includeDynamic: true
            });
            console.log(JSON.stringify({
                brain: ctx.brain,
                dynamic: ctx.layers && ctx.layers.dynamic
            }));
        })().catch((e) => {
            console.log(JSON.stringify({ error: (e && (e.code || e.message)) || String(e) }));
        });
    `;
}

function git(cwd, args) {
    return spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30000 });
}

// ---- 1. real repo: modified tracked file appears in the git dynamic layer ----
{
    const root = makeRoot('repo');
    try {
        fs.writeFileSync(path.join(root, 'tracked.txt'), 'before\n');
        git(root, ['init', '-q']);
        git(root, ['config', 'user.email', 'test@example.invalid']);
        git(root, ['config', 'user.name', 'Test']);
        git(root, ['add', '-A']);
        git(root, ['commit', '-qm', 'init']);
        fs.writeFileSync(path.join(root, 'tracked.txt'), 'after-change\n');

        const r = runChild(root, buildDynamicBody(''));
        const out = lastJson(r.stdout);
        const items = out && out.dynamic && out.dynamic.items;
        check('1a. modified git repo yields the dynamic layer with one git item',
            r.status === 0 && out && out.dynamic && out.dynamic.type === 'dynamic'
            && Array.isArray(items) && items.length === 1 && items[0].type === 'git',
            JSON.stringify({ status: r.status, out, stderr: String(r.stderr || '').slice(-160) }));
        check('1b. the git item content is the stat line naming the modified file',
            !!(items && items[0] && /tracked\.txt/.test(items[0].content) && /1 file changed/.test(items[0].content)),
            JSON.stringify(items && items[0]));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// ---- 2. non-repo directory: silent empty dynamic layer ----------------------
{
    const root = makeRoot('norepo');
    try {
        const r = runChild(root, buildDynamicBody(''));
        const out = lastJson(r.stdout);
        check('2a. non-repo directory yields an empty dynamic layer without failing the build',
            r.status === 0 && out && out.dynamic && out.dynamic.type === 'dynamic'
            && Array.isArray(out.dynamic.items) && out.dynamic.items.length === 0
            && !out.error,
            JSON.stringify({ status: r.status, out, stderr: String(r.stderr || '').slice(-160) }));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// ---- 3. stub execFileSync: call shape + clipping metadata -------------------
{
    const root = makeRoot('stub');
    try {
        const body = `
            const context = require(${JSON.stringify(CONTEXT)});
            (async () => {
                const childProcess = require('child_process');
                const calls = [];
                childProcess.execFileSync = function (cmd, args, opts) {
                    calls.push({ cmd, args, opts });
                    return 'stub diff line\\n'.repeat(1500);
                };
                const ctx = await context.build({
                    brain: 'alpha',
                    includeTools: false,
                    includeHistory: false,
                    includeDynamic: true
                });
                const dyn = ctx.layers && ctx.layers.dynamic;
                const item = dyn && dyn.items && dyn.items[0];
                console.log(JSON.stringify({
                    calls: calls.map((c) => ({
                        cmd: c.cmd,
                        args: c.args,
                        encoding: c.opts && c.opts.encoding,
                        timeout: c.opts && c.opts.timeout,
                        stdio: c.opts && c.opts.stdio,
                        hasShell: !!(c.opts && c.opts.shell),
                        hasShellKey: !!(c.opts && Object.prototype.hasOwnProperty.call(c.opts, 'shell'))
                    })),
                    dynamic: dyn,
                    item: item ? {
                        type: item.type,
                        truncated: item.truncated,
                        bytes: item.bytes,
                        keptChars: item.keptChars,
                        contentLength: item.content.length
                    } : null,
                    max: context.MAX_DYNAMIC_DIFF_CHARS
                }));
            })().catch((e) => {
                console.log(JSON.stringify({ error: (e && (e.code || e.message)) || String(e) }));
            });
        `;
        const r = runChild(root, body);
        const out = lastJson(r.stdout);
        const call = out && out.calls && out.calls[0];
        check('3a. _gatherDynamic calls execFileSync("git", ["diff","--stat","HEAD"])',
            r.status === 0 && out && out.calls && out.calls.length === 1
            && call.cmd === 'git'
            && JSON.stringify(call.args) === JSON.stringify(['diff', '--stat', 'HEAD']),
            JSON.stringify({ out, stderr: String(r.stderr || '').slice(-160) }));
        check('3b. the call has no shell option, stderr is ignored and the timeout is 5000ms',
            !!call && call.hasShell === false && call.hasShellKey === false
            && call.timeout === 5000 && call.encoding === 'utf8'
            && Array.isArray(call.stdio) && call.stdio[0] === 'ignore' && call.stdio[2] === 'ignore',
            JSON.stringify(call));
        check('3c. a huge diff is clipped to MAX_DYNAMIC_DIFF_CHARS with truncation metadata',
            !!(out && out.item && out.item.truncated === true
                && out.item.keptChars === out.max
                && out.item.contentLength === out.max
                && out.item.bytes > out.max),
            JSON.stringify(out && { item: out.item, max: out.max }));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// ---- 4. source pin: no execSync, fixed argv execFileSync -------------------
{
    const src = fs.readFileSync(CONTEXT, 'utf8');
    check('4a. lib/context.js contains no execSync call or shell redirect',
        !/\bexecSync\s*\(/.test(src) && !/2>\/dev\/null/.test(src),
        'execSync or shell redirect still present');
    check('4b. lib/context.js reads git diff with execFileSync and a fixed argv array',
        /execFileSync\(\s*['"]git['"]\s*,\s*\[\s*['"]diff['"]\s*,\s*['"]--stat['"]\s*,\s*['"]HEAD['"]\s*\]/.test(src),
        'fixed argv git diff call not found');
}

console.log(`\nopen-gap context exec: ${passed} passed, ${failed} failed`);
if (failed) {
    for (const f of failures) console.log('  FAIL ' + f);
    process.exit(1);
}
