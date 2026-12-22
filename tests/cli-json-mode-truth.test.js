#!/usr/bin/env node
/**
 * A machine-output request answered with prose and success (T1060).
 *
 * `vant export --json`, `vant universe --json` and `vant scenario --json` each
 * printed their usage banner on STDOUT and exited 0 when no verb was given. A
 * script doing `vant universe --json | jq` therefore parsed prose, and the exit
 * status told it the request had succeeded - the round-186h class (a documented
 * machine-readable mode that is not machine-readable) wearing a success code.
 * Each bin's own banner even documents the contract it broke: "Exit codes: 0 ok
 * · 1 typed lib error · 2 usage error".
 *
 * The rule these pins grade: a `--json` request that cannot be honoured is a
 * USAGE ERROR (stderr, exit 2), while `-h`/`--help` and a bare invocation stay
 * the help door (stdout, exit 0).
 *
 * J1-J3 are the three behavioural pins (they fail against the pre-fix bins).
 * J4 is the control: the help door did not move. J5 is a structural guard so a
 * new `--json` bin cannot reintroduce the shape.
 */
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERBS = ['export', 'universe', 'scenario'];

let passed = 0, failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  ✓ ' + name); }
    else { failed++; console.log('  ✗ ' + name + (detail ? ': ' + detail : '')); }
}

function run(argv) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'vant.js'), ...argv], {
        cwd: ROOT,
        timeout: 60000,
        encoding: 'utf8',
        env: { ...process.env, VANT_BRAIN: 'vant', VANT_GATE_QUIET: '1' }
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function main() {
    // ---------------------------------------------------------------- J1 ---
    // Every one of the three refuses a --json request it cannot honour: exit 2,
    // nothing on stdout (a parser sees an empty stream, never prose), and the
    // usage text on stderr so a human still sees what to type.
    for (const verb of VERBS) {
        const r = run([verb, '--json']);
        ok('J1 ' + verb + ' --json refuses with exit 2, empty stdout and usage on stderr',
            r.status === 2 && r.stdout.trim() === '' && /Usage/i.test(r.stderr),
            JSON.stringify({ status: r.status, stdout: r.stdout.slice(0, 40), stderr: r.stderr.slice(0, 60) }));
    }

    // ---------------------------------------------------------------- J2 ---
    // A JSON request WITH a verb still answers JSON (the refusal above must not
    // have swallowed the real mode). `universe status` needs no arguments.
    const status = run(['universe', 'status', '--json']);
    let parsed = null;
    try { parsed = JSON.parse(status.stdout); } catch (e) { parsed = null; }
    ok('J2 universe status --json still answers parseable JSON with exit 0',
        status.status === 0 && parsed !== null && typeof parsed === 'object',
        JSON.stringify({ status: status.status, head: status.stdout.slice(0, 60) }));

    // ---------------------------------------------------------------- J3 ---
    // The class, measured on the other two: every `--json`-capable bin that has
    // a usage door must, for a verbless --json call, either print JSON or exit
    // non-zero. Prose with exit 0 is the finding. (The sweep runs the three
    // bins only; a wider sweep belongs in CI, not in a suite.)
    const offenders = [];
    for (const verb of VERBS) {
        const r = run([verb, '--json']);
        const looksJson = (() => { try { JSON.parse(r.stdout); return true; } catch (e) { return false; } })();
        if (r.status === 0 && !looksJson) offenders.push(verb + '(prose+0)');
    }
    ok('J3 no verbless --json call answers prose with a success code', offenders.length === 0, offenders.join(','));

    // ---------------------------------------------------------------- J4 ---
    // Control: the help door did not move. `--help` and a bare invocation still
    // print the usage on stdout and exit 0, because that is a successful request
    // for help and the smoke suite pins it for every CLI.
    const helpMoves = [];
    for (const verb of VERBS) {
        for (const argv of [[verb, '--help'], [verb]]) {
            const r = run(argv);
            if (!(r.status === 0 && /Usage/i.test(r.stdout))) helpMoves.push(argv.join(' '));
        }
    }
    ok('J4 the help door still answers on stdout with exit 0', helpMoves.length === 0, helpMoves.join(', '));

    // ---------------------------------------------------------------- J5 ---
    // Structural guard: any bin whose usage door is a `console.log(...)` guarded
    // by `positionals.length === 0` must ALSO consult jsonOut, or a new bin
    // reintroduces the shape the moment it advertises --json.
    const offendersShape = [];
    for (const file of fs.readdirSync(path.join(ROOT, 'bin'))) {
        if (!file.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(ROOT, 'bin', file), 'utf8');
        if (!/--json/.test(src)) continue;
        const hasDoor = /positionals\.length === 0/.test(src);
        if (!hasDoor) continue;
        if (!/jsonOut\s*&&\s*!_wantsHelp/.test(src)) offendersShape.push(file);
    }
    ok('J5 every --json bin with a usage door refuses a verbless --json call',
        offendersShape.length === 0, offendersShape.join(', '));

    console.log('\n=== cli json-mode truth pins: ' + passed + ' passed, ' + failed + ' failed ===');
    process.exit(failed ? 1 : 0);
}

main();
