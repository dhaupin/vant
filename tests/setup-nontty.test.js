#!/usr/bin/env node
/**
 * `vant setup` without a terminal refuses instead of succeeding silently
 * (vant#902).
 *
 * MEASURED on a packed 0.8.6 install, `vant setup < /dev/null`:
 *
 *   GitHub repo (username/repo): exit=0        <- no answer, no file, "success"
 *
 * The wizard opened readline, printed its first prompt, and readline emitted
 * 'close' on EOF without ever calling the pending question's callback. The
 * promise never settled, the event loop drained, and the process exited 0 -
 * so a pipe or a CI step read success from a run that wrote nothing. A
 * half-answered run (Ctrl-D, a short pipe) ended the same way: the remaining
 * questions were dropped and the exit code was still 0.
 *
 * WHAT THIS SUITE GRADES:
 *   S1  piped stdin refuses: exit 2, one screen of text naming the
 *       non-interactive path, and NOT the prompt it cannot read
 *   S2  closed stdin (a CI step with no stdin at all) refuses the same way
 *   S3  --help still exits 0 with a piped stdin and names the same path
 *   S4  the flag and positional refusals still win, before the TTY check
 *   S5  the interactive path still works: a TTY, answers per prompt, and
 *       config.ini carries the repo that was typed
 *   S6  a TTY whose input ends mid-wizard aborts with exit 1 and names what
 *       happened (the second silent-success shape this pass closes)
 *   S7  every refusal wrote nothing
 *
 * S1/S2/S6 fail against the pre-fix `bin/setup.js`; S3/S4/S5/S7 are the
 * controls (a fix that broke --help, the flag path or the wizard itself would
 * fail them).
 *
 * Run: node tests/setup-nontty.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'setup.js');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-setup-nontty-'));
const PRELOAD = path.join(SCRATCH, 'tty-preload.cjs');
const KILL_MS = 20000;

fs.writeFileSync(PRELOAD, "Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });\n");

const ENV = Object.assign({}, process.env, {
    VANT_GATE_STRICT: '0',
    VANT_GATE_QUIET: '1',
    VANT_BRAIN_QUIET: '1',
    VANT_NODE_PARITY: 'off'
});
delete ENV.VANT_BRAIN;

const PROMPTS = {
    repo: 'GitHub repo (username/repo): ',
    room: 'Room ID (or press Enter to skip): ',
    passphrase: 'Passphrase (or press Enter to skip): '
};

const results = { passed: 0, failed: 0 };
const failures = [];

async function pin(name, fn) {
    try {
        await fn();
        results.passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        results.failed++;
        failures.push(name);
        console.log('  \u2717 ' + name + ': ' + String((e && e.message) || e).split('\n')[0]);
    }
}

let seq = 0;
function fixture() {
    const dir = path.join(SCRATCH, 'run-' + (++seq));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** Non-interactive: `input: ''` is a pipe that closes at once (like </dev/null). */
function runPiped(args, opts = {}) {
    const cwd = opts.cwd || fixture();
    const r = spawnSync(process.execPath, [BIN, ...(args || [])], {
        cwd,
        encoding: 'utf8',
        timeout: KILL_MS,
        killSignal: 'SIGKILL',
        input: opts.input === undefined ? '' : opts.input,
        env: ENV
    });
    return { code: r.status, signal: r.signal, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), cwd };
}

/** A CI step with no stdin at all (fd 0 closed). */
function runNoStdin(args) {
    const cwd = fixture();
    const r = spawnSync(process.execPath, [BIN, ...(args || [])], {
        cwd,
        encoding: 'utf8',
        timeout: KILL_MS,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: ENV
    });
    return { code: r.status, signal: r.signal, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), cwd };
}

/**
 * Interactive: a TTY (the preload) and one answer per prompt, in order. The
 * driver waits for the PROMPT TEXT, never for a clock (round 510's law).
 */
function runInteractive(answers, opts = {}) {
    const prompts = opts.prompts || [PROMPTS.repo, PROMPTS.room, PROMPTS.passphrase];
    return new Promise((resolve) => {
        const cwd = opts.cwd || fixture();
        const child = spawn(process.execPath, ['-r', PRELOAD, BIN], {
            cwd,
            env: ENV,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        let next = 0;
        let killed = false;
        const killer = setTimeout(() => {
            killed = true;
            try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
        }, KILL_MS);
        const answerIfPrompted = () => {
            while (next < answers.length && stdout.includes(prompts[next])) {
                child.stdin.write(answers[next] + '\n');
                next++;
                if (next === answers.length) {
                    // A real terminal stays open; close it only after the last
                    // answer so the wizard is never handed an EOF it did not
                    // ask for.
                    setImmediate(() => { try { child.stdin.end(); } catch (e) { /* closed */ } });
                }
            }
            if (opts.endAfter && next >= opts.endAfter && !child.stdin.writableEnded) {
                try { child.stdin.end(); } catch (e) { /* closed */ }
            }
        };
        child.stdout.on('data', (d) => { stdout += d; answerIfPrompted(); });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (code, signal) => {
            clearTimeout(killer);
            resolve({ code, signal, killed, stdout, stderr, cwd });
        });
    });
}

const wroteNothing = (cwd) => {
    const left = fs.readdirSync(cwd).filter((f) => f !== path.basename(PRELOAD));
    assert.deepStrictEqual(left, [], 'a refusal wrote ' + left.join(', ') + ' into ' + cwd);
};

(async function main() {
    console.log('vant setup without a terminal (vant#902)');

    await pin('S1 piped stdin refuses with exit 2 and names vant init --yes', () => {
        const r = runPiped([]);
        assert.strictEqual(r.code, 2, 'piped setup exited ' + r.code + ' (stderr: ' + r.stderr.trim() + ')');
        assert.ok(/stdin is not a TTY/.test(r.stderr), 'the refusal did not name the cause: ' + r.stderr.trim());
        assert.ok(/vant init --yes/.test(r.stderr), 'the refusal did not name the non-interactive path: ' + r.stderr.trim());
        assert.ok(!/GitHub repo \(username\/repo\)/.test(r.stdout), 'the refusal still printed a prompt it cannot read');
        assert.ok(!/GitHub repo/.test(r.stderr), 'the refusal printed the prompt on stderr');
        wroteNothing(r.cwd);
    });

    await pin('S2 closed stdin (no fd 0 at all) refuses the same way', () => {
        const r = runNoStdin([]);
        assert.strictEqual(r.code, 2, 'setup with no stdin exited ' + r.code);
        assert.ok(/vant init --yes/.test(r.stderr), 'no non-interactive path named: ' + r.stderr.trim());
        assert.ok(!/GitHub repo/.test(r.stdout + r.stderr), 'a prompt was printed with no stdin');
        wroteNothing(r.cwd);
    });

    await pin('S3 --help wins on a piped stdin and names the same path', () => {
        const r = runPiped(['--help']);
        assert.strictEqual(r.code, 0, 'setup --help exited ' + r.code);
        assert.ok(/Usage: vant setup/.test(r.stdout), 'help printed no usage');
        assert.ok(/Needs a terminal/.test(r.stdout), 'help does not say the wizard needs a terminal');
        assert.ok(/vant init --yes/.test(r.stdout), 'help does not name the non-interactive path');
        wroteNothing(r.cwd);
    });

    await pin('S4 the flag and positional refusals still come first', () => {
        const flag = runPiped(['--bogus']);
        assert.strictEqual(flag.code, 2, 'setup --bogus exited ' + flag.code);
        assert.ok(/Unknown option/.test(flag.stderr), 'the unknown flag was not named: ' + flag.stderr.trim());
        const extra = runPiped(['extra']);
        assert.strictEqual(extra.code, 2, 'setup extra exited ' + extra.code);
        assert.ok(/Unexpected argument/.test(extra.stderr), 'the extra argument was not named');
        wroteNothing(flag.cwd);
        wroteNothing(extra.cwd);
    });

    await pin('S5 the interactive wizard still writes config.ini with the typed repo', async () => {
        const r = await runInteractive(['me/my-brain', '', '']);
        assert.strictEqual(r.code, 0, 'interactive setup exited ' + r.code + ' (stderr: ' + r.stderr.trim() + ')');
        assert.ok(/GitHub repo \(username\/repo\)/.test(r.stdout), 'the wizard never asked for the repo');
        assert.ok(!/input ended/.test(r.stderr), 'the wizard aborted on a complete answer set');
        const cfg = path.join(r.cwd, 'config.ini');
        assert.ok(fs.existsSync(cfg), 'the wizard wrote no config.ini');
        const body = fs.readFileSync(cfg, 'utf8');
        assert.ok(/^GITHUB_REPO=me\/my-brain$/m.test(body), 'config.ini did not record the typed repo');
        assert.ok(/STEGOFRAME_ROOM=REPLACE_ME/.test(body), 'an empty answer should have left the slot unfilled');
    });

    await pin('S6 a TTY whose input ends mid-wizard aborts with exit 1, not 0', async () => {
        const r = await runInteractive(['me/my-brain'], { endAfter: 1 });
        assert.notStrictEqual(r.code, 0, 'a half-answered wizard exited 0 (the silent-success shape)');
        assert.strictEqual(r.code, 1, 'a half-answered wizard exited ' + r.code + ', expected 1');
        assert.ok(/input ended before every question was answered/.test(r.stderr), 'the abort was not named: ' + r.stderr.trim());
        assert.ok(/vant init --yes/.test(r.stderr), 'the abort did not name the non-interactive path');
        assert.ok(!fs.existsSync(path.join(r.cwd, 'config.ini')), 'the aborted wizard still wrote config.ini');
    });

    await pin('S7 a rerun against an existing config.ini still asks before overwriting', async () => {
        const cwd = fixture();
        fs.writeFileSync(path.join(cwd, 'config.ini'), 'GITHUB_REPO=keep/me\n');
        const r = await runInteractive(['n'], { cwd, endAfter: 1, prompts: ['Overwrite? (y/N): '] });
        assert.strictEqual(r.code, 0, 'answering "n" exited ' + r.code + ' (stderr: ' + r.stderr.trim() + ')');
        assert.ok(/Overwrite\?/.test(r.stdout), 'the overwrite question was never asked');
        assert.strictEqual(fs.readFileSync(path.join(cwd, 'config.ini'), 'utf8'), 'GITHUB_REPO=keep/me\n',
            'setup overwrote config.ini after a "n"');
    });

    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + results.passed);
    console.log('  Failed:  ' + results.failed);
    if (failures.length) console.log('  Failed pins: ' + failures.join(', '));
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    process.exitCode = results.failed ? 1 : 0;
})();
