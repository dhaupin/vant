#!/usr/bin/env node
'use strict';

/**
 * `vant play` — drive one world through the gamestruct lane (L1).
 *
 * One turn is one act: observe -> decide -> act -> drain the ring. The choice
 * of act is gamestruct's (its `pursueOne`); the loop, the cursor and the
 * sign-off guard are vant's. A gated verb (trade/drop/destroy/spend/purchase/
 * sell) is refused locally until the world's gate moves onto its act path (L2)
 * — the brain never spends blind.
 *
 * Usage:
 *   vant play --door http://127.0.0.1:8080 [--token T] [--steps 5]
 *             [--want "look around"] [--verb Attack] [--role button]
 *             [--principal agent-1] [--log path.jsonl] [--json]
 */

const world = require('../lib/world');

function parseArgs(argv) {
    const out = { steps: 5 };
    const valueFlags = new Set(['--door', '--token', '--steps', '--want', '--verb', '--role', '--principal', '--log']);
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--json') { out.json = true; continue; }
        if (valueFlags.has(a)) {
            const v = argv[i + 1];
            if (v === undefined || String(v).startsWith('-')) {
                out.missing = out.missing || a;
                continue;
            }
            if (a === '--steps') out.steps = Number(v);
            else out[a.slice(2)] = v;
            i += 1;
            continue;
        }
        if (a === '--help' || a === '-h' || a === 'help') { out.help = true; continue; }
        out.unknown = (out.unknown || []).concat(a);
    }
    return out;
}

function usage() {
    console.log('usage: vant play --door <url> [--token T] [--steps N] [--want "..." | --verb V]');
    console.log('                 [--role R] [--principal P] [--log path.jsonl] [--json]');
    console.log('');
    console.log('  --door       the world door URL (http/https)');
    console.log('  --token      bearer token (else SYN_AGENT_TOKEN)');
    console.log('  --steps      turns to run (default 5)');
    console.log('  --want       what to pursue (default: the want-list head)');
    console.log('  --verb       restrict the act to one verb');
    console.log('  --role       UI control role to pursue (for example button)');
    console.log('  --principal  which body this session drives (default: the local seat)');
    console.log('  --log        session log path (default: .vant/world/<host>-<ts>.jsonl)');
    console.log('  --json       print the whole result as JSON');
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        usage();
        process.exit(0);
    }
    if (args.missing) {
        console.error('play: ' + args.missing + ' needs a value');
        console.error('Usage: vant play --door <url> [--token T] [--steps N] [--want "..." | --verb V] [--json]');
        console.error('Run `vant play --help` for usage.');
        process.exit(2);
    }
    if (args.unknown && args.unknown.length) {
        console.error('play: unknown option(s): ' + args.unknown.join(', '));
        console.error('Usage: vant play --door <url> [--token T] [--steps N] [--want "..." | --verb V] [--json]');
        console.error('Run `vant play --help` for usage.');
        process.exit(2);
    }
    if (!args.door) {
        usage();
        process.exit(2);
    }
    if (!Number.isInteger(args.steps) || args.steps <= 0) {
        console.error('play: --steps must be a positive whole number');
        process.exit(2);
    }

    const opened = world.open({
        door: args.door,
        token: args.token,
        principal: args.principal,
        log: args.log,
    });
    if (!opened.ok) {
        console.error('play: ' + opened.reason);
        process.exit(1);
    }

    const sess = opened.session;
    // (round 59) `--json` is a machine surface: library progress lines (the
    // circuit breaker's [INFO] open notice, world warnings) must not land in
    // the JSON body. Route console.log to stderr for the run and restore it to
    // emit the one payload.
    const _stdoutLog = console.log;
    const audit = require('../lib/audit');
    if (args.json) {
        console.log = (...a) => console.error(...a);
        // lib/audit writes straight to a stream, not through console, so the
        // library's [INFO]/[WARN] lines have to be re-pointed as well.
        if (typeof audit.setOutput === 'function') audit.setOutput(process.stderr);
    }
    if (!args.json) {
        console.log('→ door: ' + sess.door + (sess.principal ? ' (as ' + sess.principal + ')' : ''));
        console.log('→ log:  ' + (sess.log || '(none)'));
    }

    const res = await world.run(sess, {
        steps: args.steps,
        want: args.want,
        verb: args.verb,
        role: args.role,
    });

    if (args.json) {
        console.log = _stdoutLog;
        if (typeof audit.setOutput === 'function') audit.setOutput(process.stdout);
        console.log(JSON.stringify(res, null, 2));
    } else {
        for (const t of res.turns) {
            if (t.kind === 'act' && t.ok) {
                console.log('  ✓ turn ' + t.turn + ': ' + t.verb + ' ' + t.handle + (t.detail ? ' — ' + t.detail : ''));
            } else if (t.gated) {
                console.log('  ⏸ turn ' + t.turn + ': refused ' + t.verb + ' — ' + t.reason);
            } else {
                console.log('  · turn ' + t.turn + ': ' + (t.kind || 'turn') + ' refused — ' + (t.reason || '?'));
            }
        }
        console.log('');
        if (res.status.reconnects > 0) {
            console.log('  \u21bb reconnected ' + res.status.reconnects +
                '\u00d7 after a dropped door (cursor kept)');
        }
        console.log('acts ' + res.status.acts + ', refusals ' + res.status.refusals +
            ', cursor ' + (res.status.cursor === null ? '-' : res.status.cursor));
    }

    // Exit-code honesty (#499): a door that dropped and came back is a
    // RECONNECT, not a failed session - exit 0 once the world was reached and
    // the run did not end on an unanswered observe. A session that never
    // reached the door (or ended on a world that never answered) still exits 1.
    const last = res.turns[res.turns.length - 1];
    const endedOnObserveFailure = !!last && last.kind === 'observe' && last.ok === false;
    process.exit((res.connected && !endedOnObserveFailure) ? 0 : 1);
}

main().catch((e) => {
    console.error('play: ' + ((e && e.message) || String(e)));
    process.exit(1);
});
