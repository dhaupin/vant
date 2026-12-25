#!/usr/bin/env node
/**
 * Vant Shell CLI
 * Shell command execution (through the pod's own gate)
 *
 * Usage:
 *   vant shell exec <command>       Run ONE command through lib/shell.js
 *   vant shell script <file>        Not supported: script files (see below)
 *   vant shell interactive          Not supported: no PTY door (see below)
 *
 * (usability pass, 2026-12-04) This file used to PRINT its verbs without
 * running anything: `exec` printed "Executing: <cmd>", `script` printed
 * "Running script: <file>", `interactive` printed "Starting interactive
 * shell...". Three verbs, zero effect, and the required `lib/shell` was
 * loaded and then never called. `exec` now goes through lib/shell.js — the
 * same gate every other exec in the pod uses (sudo `exec` scope, sandbox
 * canExec, QoS rate limit, escrow budget, brain lock, command whitelist,
 * audit log) — and the two verbs with no backing implementation refuse
 * with the reason instead of a confirmation for a change nothing made.
 */

const args = process.argv.slice(2);
const subcmd = args[0] || '';

const EXEC_DENIED = [
    '  Why: the exec scope is denied by default (`vant start` boots the',
    "  'default' task with ['read']), and a one-shot CLI holds no sudo task",
    '  at all - so it cannot be granted from here and this verb refuses',
    '  instead of pretending.',
    '  Where it can run: a booted pod whose task was escalated to exec',
    '  (vant headless / vant start), then the MCP tool vant_shell_exec - or',
    '  lib/shell.exec in code running in that same process.',
    '  This CLI does not self-grant exec: a scope is a policy decision, not',
    '  something a flag manufactures.'
].join('\n');

// (ci parity, 2026-12-04) No arguments is a help request, not a bad verb:
// `node bin/shell.js` now prints this text and exits 0, the contract every
// other bin in bin/ keeps and the one tests/ci.js smoke-tests them against
// (smoke:shell went red at rc 2 on the one-line usage). An unknown VERB is
// still an error below - that is a real misinvocation.
if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help' || subcmd === '') {
    console.log(`
Vant Shell CLI - commands through the pod's own gate

Usage:
  vant shell exec <command>       Run ONE command (whitelisted, audited, timed)

Not supported (and refused, not simulated):
  vant shell script <file>        A script file is many commands; the gate
                                  validates ONE command against the whitelist.
  vant shell interactive          There is no PTY door.

The gate (lib/shell.js): sudo \`exec\` scope -> sandbox canExec -> QoS rate
limit -> escrow budget -> brain lock -> command whitelist -> audit.
Whitelist: config key \`shell.allowed\` (defaults cover git/node/npm/python,
ls/cat/grep/find/wc, curl/wget, docker/kubectl/helm and friends).

\`vant shell exec\` needs an exec scope in THIS process. A one-shot CLI has
none by default, so it refuses with the doors that do have one - the MCP
tool vant_shell_exec inside a booted pod (vant start / vant headless).
`);
    process.exit(0);
}

function runExec(cmd) {
    const shell = require('../lib/shell');
    shell.exec(cmd, { timeout: 60000 }).then((r) => {
        if (r.stdout) process.stdout.write(r.stdout);
        if (r.stderr) process.stderr.write(r.stderr);
        process.exit(r.code === null || r.code === undefined ? 0 : r.code);
    }).catch((e) => {
        console.error('vant shell exec refused: ' + ((e && e.message) || e));
        if (e && (e.code === 'SUDO_DENIED' || /EPERM/.test(String(e.message)))) {
            console.error(EXEC_DENIED);
        }
        process.exit(1);
    });
}

if (subcmd === 'exec' || subcmd === 'run' || subcmd === 'execute') {
    const cmd = args.slice(1).join(' ');
    if (!cmd) {
        console.error('Usage: vant shell exec <command>');
        process.exit(2);
    }
    runExec(cmd);
} else if (subcmd === 'script' || subcmd === 'file') {
    // (usability pass) This printed "Running script: <file>" and ran nothing.
    // A script is many commands; lib/shell.js validates ONE. Refusing is the
    // honest answer until a batched, validated path exists.
    console.error('vant shell script: not supported - a script file is many commands, and the gate validates one.');
    console.error('  Run them one at a time:  vant shell exec "<command>"');
    console.error('  From a booted pod:       lib/shell.exec in-process, or the vant_shell_exec tool');
    process.exit(2);
} else if (subcmd === 'interactive' || subcmd === 'i') {
    // (usability pass) This printed "Starting interactive shell..." and
    // started nothing: there is no PTY door anywhere in the pod.
    console.error('vant shell interactive: not supported - vant has no PTY door.');
    console.error('  Use your own terminal, or `vant shell exec "<command>"` for one gated command.');
    process.exit(2);
} else {
    console.error('Usage: vant shell exec <command>   (see: vant shell --help)');
    process.exit(2);
}
