#!/usr/bin/env node
/**
 * Vant Sandbox CLI
 * Sandbox management
 * 
 * Usage:
 *   vant sandbox status             # Show sandbox status
 *   vant sandbox create            # Create sandbox
 *   vant sandbox destroy <id>      # Destroy sandbox
 *   vant sandbox list              # List sandboxes
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const { positionals: _pos, rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'status';
const USAGE = 'Usage: vant sandbox <status|list|create|destroy <id>|info <id>>';
const HINT = 'Run `vant sandbox --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Sandbox CLI - Sandbox management

Usage:
  vant sandbox status               Show sandbox status
  vant sandbox list                 Show sandbox counters and capabilities
  vant sandbox create               Placeholder: prints intent, creates nothing
  vant sandbox destroy <id>         Placeholder: prints intent, destroys nothing
  vant sandbox info <id>            Placeholder: prints intent, shows no stored info
`);
    process.exit(0);
}

function run() {
    rejectUnknownFlags(args, [], USAGE, HINT);
    const sandbox = require('../lib/sandbox');
    
    if (subcmd === 'status' || subcmd === 'stat') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant sandbox status', HINT);
        const caps = sandbox.generateCaps();
        console.log('Sandbox status:');
        console.log('  Enabled: true');
        // pass 80: generateCaps() returns an OBJECT of capability flags, not
        // an array — caps.length printed 'undefined' forever.
        console.log('  Capabilities:', Object.keys(caps || {}).length);
        console.log('  canRead:', sandbox.canRead({ path: '/test' }) ? 'allowed' : 'denied');
        console.log('  canWrite:', sandbox.canWrite({ path: '/test' }) ? 'allowed' : 'denied');
    } else if (subcmd === 'create' || subcmd === 'new' || subcmd === 'init') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant sandbox create', HINT);
        console.log('Creating sandbox...');
    } else if (subcmd === 'destroy' || subcmd === 'remove' || subcmd === 'delete') {
        const id = _pos(args)[1];
        if (!id) refuseUsage('Missing id.', 'Usage: vant sandbox destroy <id>', HINT);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant sandbox destroy <id>', HINT);
        console.log('Destroying sandbox:', id);
    } else if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'all') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant sandbox list', HINT);
        const status = sandbox.getStatus();
        const caps = sandbox.getCapabilities();
        // pass 80: status.enabled never existed on Sandbox.getStatus()
        // ({active, reads, writes, uptime}) — hardcoded-zeros genre, now
        // blocked by the bin-truthfulness gate. Truthful counters only.
        console.log('Sandbox status:');
        console.log('  Active ops:', status.active ?? 'N/A');
        console.log('  Reads:', status.reads ?? 'N/A');
        console.log('  Writes:', status.writes ?? 'N/A');
        // pass 80: getCapabilities() returns an OBJECT ({canRead, ...}),
        // not an array — caps.length printed 'undefined' forever. Count the
        // capability flags instead (same genre, one step outside the
        // status-method list the gate tracks).
        console.log('  Capabilities:', Object.keys(caps || {}).length);
    } else if (subcmd === 'info' || subcmd === 'show') {
        const id = _pos(args)[1];
        if (!id) refuseUsage('Missing id.', 'Usage: vant sandbox info <id>', HINT);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant sandbox info <id>', HINT);
        console.log('Sandbox info:', id);
    } else {
        refuseUsage('Unknown sandbox command: ' + subcmd, USAGE, HINT);
    }
}

run();
