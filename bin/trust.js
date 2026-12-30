#!/usr/bin/env node
/**
 * Vant Trust CLI
 *
 * (audit round 20) Every verb here sent parameters the MCP registry does not
 * accept - `entity` where the schema says `entityId`, `permission` where it
 * says `action`, and `type`/`delta` where trust_record says
 * `type`/`positive`/`value`. `_executeTool` enforces the schema, so
 * `vant trust score <id>` answered an MCP_INPUT_INVALID body and still exited
 * 0: a failed call reported as a successful command. Worse, `can` rendered
 * that error object as a confident denial (`allowed` was undefined) and a
 * GENUINE denial also exited 0 - the R9-2 verdict-surface class. The names
 * below are the registry's own (lib/mcp.js TRUST block); lib/api.js is the
 * reference for the record vocabulary, where a signed delta maps onto
 * `positive` + `|value|`.
 *
 * Usage:
 *   vant trust score <entity>
 *   vant trust record <entity> <type> <delta>
 *   vant trust leaderboard [limit]
 *   vant trust can <entity> <permission>
 *   vant trust required <permission> <minTrust>
 *
 * Exit codes: 0 ok/allowed · 1 denial or tool error · 2 usage error.
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const { positionals: _pos, rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');

const args = process.argv.slice(2);
const HINT = 'Run `vant trust --help` for usage.';
const action = args[0];

const USAGE = `Vant Trust CLI

Usage:
  vant trust score <entity>              Get trust score
  vant trust record <entity> <type> <delta>
                                         Record an interaction (delta is signed)
  vant trust leaderboard [limit]         Show top entities
  vant trust can <entity> <permission>   Check a permission (rc 1 when denied)
  vant trust required <permission> <minTrust>
                                         Set a threshold (0..1)

Exit codes: 0 ok/allowed · 1 denied or failed · 2 usage error`;

function usage(msg) {
    if (msg) console.error(msg);
    console.error(USAGE);
    process.exit(2);
}

function fail(msg) {
    console.error('\u2717 ' + msg);
    process.exit(1);
}

// mcp.execute answers a tool/schema failure AS A VALUE ({error, code,
// problems}), it does not throw. (round 115) The shape rules live in
// lib/status-result.js - the one helper for a RETURNED refusal (which keeps
// HTTP 200 by decision) - so this CLI prints the mapped class, not just
// `result.error`.
async function call(tool, params) {
    const mcp = require('../lib/mcp');
    const { statusForResult, formatRefusal } = require('../lib/status-result');
    const r = await mcp.execute(tool, params);
    const verdict = statusForResult(r);
    if (verdict.refusal) {
        const problems = r && Array.isArray(r.problems) && r.problems.length
            ? ' (' + r.problems.join('; ') + ')'
            : '';
        const detail = verdict.detail || verdict.message || 'refused';
        fail(tool + ': ' + detail + ' ' + formatRefusal(verdict) + problems);
    }
    return r;
}

(async () => {
    if (!action || action === '-h' || action === '--help' || action === 'help') {
        console.log(USAGE);
        process.exit(action ? 0 : 2);
    }
    rejectUnknownFlags(args, ['-h', '--help'], 'Usage: vant trust <score|record|leaderboard|can|required>', HINT);

    switch (action) {
        case 'score': {
            const entity = _pos(args)[1];
            if (!entity) usage('Usage: vant trust score <entity>\n' + HINT);
            if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant trust score <entity>', HINT);
            const r = await call('trust_getScore', { entityId: entity });
            console.log(JSON.stringify(r, null, 2));
            process.exit(0);
            break;
        }

        case 'record': {
            const entity = _pos(args)[1];
            const type = _pos(args)[2];
            const raw = args[3];
            if (!entity || !type || raw === undefined) {
                usage('Usage: vant trust record <entity> <type> <delta>\n' + HINT);
            }
            if (args.length > 4) refuseUsage('Unexpected argument: ' + args[4], 'Usage: vant trust record <entity> <type> <delta>', HINT);
            const delta = Number(raw);
            if (!Number.isFinite(delta)) usage('delta must be a number, got: ' + raw);
            const r = await call('trust_record', {
                entityId: entity,
                type,
                positive: delta >= 0,
                value: Math.abs(delta)
            });
            console.log(JSON.stringify(r, null, 2));
            process.exit(0);
            break;
        }

        case 'leaderboard':
        case 'lb': {
            if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant trust leaderboard [limit]', HINT);
            const raw = _pos(args)[1];
            if (raw === undefined) {
                const r = await call('trust_leaderboard', {});
                console.log(JSON.stringify(r, null, 2));
                process.exit(0);
                break;
            }
            const limit = Number(raw);
            if (!Number.isFinite(limit)) usage('limit must be a number, got: ' + raw);
            const r = await call('trust_leaderboard', { limit });
            console.log(JSON.stringify(r, null, 2));
            process.exit(0);
            break;
        }

        case 'can': {
            const entity = _pos(args)[1];
            const permission = args[2];
            if (!entity || !permission) usage('Usage: vant trust can <entity> <permission>\n' + HINT);
            if (args.length > 3) refuseUsage('Unexpected argument: ' + args[3], 'Usage: vant trust can <entity> <permission>', HINT);
            const r = await call('trust_can', { entityId: entity, action: permission });
            // A verdict, not a truthy object: read the field and set the code.
            const allowed = !!(r && r.allowed === true);
            console.log(allowed ? 'ALLOWED' : 'DENIED');
            process.exit(allowed ? 0 : 1);
            break;
        }

        case 'required': {
            const permission = args[1];
            const raw = args[2];
            if (!permission || raw === undefined) {
                usage('Usage: vant trust required <permission> <minTrust>\n' +
                      '  (lib/trust.js exposes setRequired only - there is no read-back accessor,\n' +
                      '   so this verb writes a threshold; it cannot list current ones)\n' + HINT);
            }
            if (args.length > 3) refuseUsage('Unexpected argument: ' + args[3], 'Usage: vant trust required <permission> <minTrust>', HINT);
            const minTrust = Number(raw);
            if (!Number.isFinite(minTrust) || minTrust < 0 || minTrust > 1) {
                usage('minTrust must be a number in 0..1, got: ' + raw);
            }
            const r = await call('trust_setRequired', { permission, minTrust });
            console.log(JSON.stringify(r, null, 2));
            process.exit(0);
            break;
        }

        default:
            usage('Unknown trust command: ' + action);
    }
})().catch(err => {
    // (round 122) a THROWN refusal carries its own mapped class too.
    const errors = require('../lib/error');
    const { formatRefusal } = require('../lib/status-result');
    const code = err && typeof err.code === 'string' && err.code ? err.code : null;
    const status = errors.httpStatusFor(err);
    const retryAfterSeconds = status === 429 ? errors.retryAfterFor(err, {}) : null;
    fail('trust: ' + (err && err.message ? err.message : String(err)) + ' ' +
        formatRefusal({ code, status, retryAfterSeconds }));
});
