#!/usr/bin/env node
/**
 * Vant Registry - Agent registry
 *
 * (pass 189) REWIRED. The old verbs called the lib with wrong shapes:
 * `register(key, value)` vs the real `register(agent)` (an AGENT registry —
 * name/type/purpose/values, trust-gated), `get(key)` awaiting a key->value
 * store (real get(name) is sync on a Map). Verbs now match lib/registry.js:
 *
 *   vant registry list / get <name> / register <name> [type] / remove <name>
 *   vant registry count / summary
 *
 * Usage:
 *   vant registry list                   # List registered agents
 *   vant registry get <name>             # One agent
 *   vant registry register <name> [type] # Register an agent (trust-gated)
 *   vant registry remove <name>          # Remove an agent
 *   vant registry count                  # Count
 *   vant registry summary                # Totals by type
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const { positionals: _pos, rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const action = args[0];
const USAGE = 'Usage: vant registry <list|get <name>|register <name> [type]|remove <name>|count|summary>';
const HINT = 'Run `vant registry --help` for usage.';

// Show help
if (args.includes('--help') || args.includes('-h') || action === 'help' || !action) {
    console.log(`
Vant Registry - Agent registry (lib/registry.js)

USAGE:
  vant registry list                    # List registered agents
  vant registry get <name>              # One agent (JSON)
  vant registry register <name> [type]  # Register an agent (trust-gated)
  vant registry remove <name>           # Remove
  vant registry count                   # Total agents
  vant registry summary                 # Count by type

NOTE: this is the AGENT trust registry (quarantine-gated), not a key-value
store. For per-brain key-value settings use: vant config set/get.
`);
    process.exit(0);
}

async function main() {
    rejectUnknownFlags(args, ['-h', '--help'], USAGE, HINT, 'Unknown action');
    let mod;
    try {
        mod = require('../lib/registry');
    } catch (e) {
        console.error('Registry module not available: ' + e.message);
        process.exit(1);
    }

    switch (action) {
        case 'list':
        case 'ls': {
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant registry list', HINT);
            const agents = mod.list();
            console.log('Registered agents (' + agents.length + '):');
            if (agents.length === 0) console.log('  (none)');
            for (const a of agents) {
                console.log(`  ${a.name}  ${a.type || '?'}  ${(a.status === 'quarantined') ? 'QUARANTINED' : (a.trusted ? 'trusted' : 'unonly-trusted')}  ${a.purpose || ''}`);
            }
            break;
        }

        case 'get': {
            const name = _pos(args)[1];
            if (!name) refuseUsage('Missing name.', 'Usage: vant registry get <name>', HINT);
            if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant registry get <name>', HINT);
            const agent = mod.get(name);
            if (!agent) {
                console.error('✗ Not registered: ' + name);
                process.exit(1);
            }
            console.log(JSON.stringify(agent, null, 2));
            break;
        }

        case 'register':
        case 'add': {
            const name = _pos(args)[1];
            if (!name) refuseUsage('Missing name.', 'Usage: vant registry register <name> [type]', HINT);
            if (args.length > 3) refuseUsage('Unexpected argument: ' + args[3], 'Usage: vant registry register <name> [type]', HINT);
            const type = _pos(args)[2] || 'Assistant';
            const result = await mod.register({ name, type });
            if (result && result.registered === false) {
                console.error('✗ Registration refused: ' + (result.reason || 'unknown'));
                process.exit(1);
            }
            console.log('✅ Registered: ' + name + ' (' + type + ')');
            break;
        }

        case 'remove':
        case 'delete':
        case 'del': {
            const name = _pos(args)[1];
            if (!name) refuseUsage('Missing name.', 'Usage: vant registry remove <name>', HINT);
            if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant registry remove <name>', HINT);
            const removed = mod.remove(name);
            if (!removed) {
                console.error('✗ Not found: ' + name);
                process.exit(1);
            }
            console.log('✅ Removed: ' + name);
            break;
        }

        case 'count':
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant registry count', HINT);
            console.log('Total agents: ' + mod.count());
            break;

        case 'summary':
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant registry summary', HINT);
            console.log(JSON.stringify(mod.summary(), null, 2));
            break;

        default:
            refuseUsage('Unknown action: ' + action, USAGE, HINT);
    }
}

main().catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
});
