#!/usr/bin/env node
/**
 * Child-process helper — one bound, one error shape, one place to fix both.
 *
 * A suite that spawns a child needs three things and usually hand-rolls them:
 * a timeout (or a hung child hangs the suite until the harness kills it), a
 * message that names the exit CODE **and SIGNAL**, and the child's stderr
 * echoed back. The signal is the one that matters most: `child exit null`
 * says nothing, while `child exit null (signal SIGABRT)` names an abort —
 * that single word is how the `wal.enabled` constructor cycle was found
 * (see AGENTS.md, 2026-12-03).
 *
 * Usage:
 *   const { runNode, runBin } = require('./_child');
 *   const out = await runNode('console.log("hi")', { env: { VANT_BRAIN: 'x' } });
 *   const out2 = await runBin(path.join(ROOT, 'bin', 'vant.js'), ['health']);
 *
 * Both reject with an Error carrying .code, .signal, .stdout, .stderr.
 */

'use strict';

const { spawn } = require('child_process');

const DEFAULT_TIMEOUT_MS = 30000;

function describeFailure(label, code, signal, timedOut, stdout, stderr) {
    const parts = [`${label} exit ${code}`];
    if (signal) parts.push(`(signal ${signal})`);
    if (timedOut) parts.push('(killed: exceeded its timeout)');
    const body = String(stderr || '').trim() || String(stdout || '').trim() || 'no output';
    return new Error(parts.join(' ') + ': ' + body);
}

/**
 * Spawn and collect. Resolves `{ stdout, stderr, code, signal }` on exit 0.
 */
function spawnCollect(command, argv, options = {}) {
    const {
        cwd = process.cwd(),
        env = process.env,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        label = command,
        input = null,
    } = options;

    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(command, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (e) {
            return reject(e);
        }
        const outChunks = [];
        const errChunks = [];
        let timedOut = false;
        // Collect BYTES, decode ONCE. `out += chunk` decodes every pipe chunk on
        // its own, so a multi-byte character straddling a chunk boundary (a pipe
        // reads 64KiB at a time) turns into two U+FFFD: the capture is then
        // longer than the file it came from, and any byte-equality pin silently
        // depends on where the output happens to end.
        child.stdout.on('data', (d) => { outChunks.push(d); });
        child.stderr.on('data', (d) => { errChunks.push(d); });
        const killer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.on('error', (e) => {
            clearTimeout(killer);
            reject(e);
        });
        child.on('close', (code, signal) => {
            clearTimeout(killer);
            const stdout = Buffer.concat(outChunks).toString('utf8');
            const stderr = Buffer.concat(errChunks).toString('utf8');
            if (code === 0) return resolve({ stdout, stderr, code, signal });
            const err = describeFailure(label, code, signal, timedOut, stdout, stderr);
            err.code = code;
            err.signal = signal;
            err.timedOut = timedOut;
            err.stdout = stdout;
            err.stderr = stderr;
            reject(err);
        });
        if (input !== null) {
            child.stdin.end(input);
        } else {
            child.stdin.end();
        }
    });
}

/**
 * Run a `node -e` script. Resolves stdout (the common case: the child prints
 * a marker and the suite reads it).
 */
async function runNode(script, options = {}) {
    const r = await spawnCollect(process.execPath, ['-e', script], { label: 'child', ...options });
    return r.stdout;
}

/**
 * Run a node script file (a bin, a fixture) with argv.
 */
async function runBin(scriptPath, argv = [], options = {}) {
    const r = await spawnCollect(process.execPath, [scriptPath, ...argv], { label: scriptPath, ...options });
    return r.stdout;
}

module.exports = { spawnCollect, runNode, runBin, DEFAULT_TIMEOUT_MS, describeFailure };
