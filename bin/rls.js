#!/usr/bin/env node
/**
 * Vant RLS CLI
 * Row-level security context manager
 * 
 * Usage:
 *   vant rls init                    # Initialize RLS
 *   vant rls workspace <name>       # Set workspace context
 *   vant rls get-workspace          # Get current workspace
 *   vant rls context                # Show full security context
 *   vant rls allow <op> <resource> # Check if operation allowed
 */

const rls = require('../lib/rls');
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');

const args = process.argv.slice(2);
const subcmd = args[0] || 'context';
const USAGE = 'Usage: vant rls <init|workspace <name>|get-workspace|context|allow <op> <resource>|habitats>';
const HINT = 'Run `vant rls --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant RLS CLI - Row-level security context

Usage:
  vant rls init                    Initialize RLS
  vant rls workspace <name>       Set workspace context
  vant rls get-workspace          Get current workspace
  vant rls context                Show full security context
  vant rls allow <op> <resource> Check if operation allowed
  vant rls habitats              List available habitats
`);
    process.exit(0);
}

function run() {
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (subcmd === 'init') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant rls init', HINT);
        rls.init();
        console.log('RLS initialized');
    } else if (subcmd === 'workspace') {
        const name = args[1];
        if (!name) refuseUsage('Missing workspace name.', 'Usage: vant rls workspace <name>', HINT);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant rls workspace <name>', HINT);
        // (round 68) Read the verdict. lib/rls.js answers `false` for an
        // unknown or forbidden workspace (round 67); this bin printed
        // "Workspace set: <name>" and exited 0 for every answer, so a typo
        // looked like a tenant switch. The success line now names the
        // workspace the process is ACTUALLY in.
        const switched = rls.setWorkspace(name);
        if (switched === false) {
            console.error('[rls] refused (RLS_WORKSPACE_UNKNOWN): unknown or forbidden workspace: ' + name);
            process.exit(1);
        }
        console.log('Workspace set:', rls.getWorkspace());
    } else if (subcmd === 'get-workspace') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant rls get-workspace', HINT);
        const ws = rls.getWorkspace();
        console.log('Current workspace:', ws);
    } else if (subcmd === 'context') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant rls context', HINT);
        // (pass 82) context() is async (token verify path) — print the
        // resolved context, not a Promise object.
        rls.context(null).then(ctx => {
            console.log(JSON.stringify(ctx, null, 2));
        }).catch(e => { console.error('Error:', e.message); process.exit(1); });
        return;
    } else if (subcmd === 'allow') {
        const op = args[1];
        const resource = args[2];
        if (!op || !resource) refuseUsage('Missing op or resource.', 'Usage: vant rls allow <op> <resource>', HINT);
        if (args.length > 3) refuseUsage('Unexpected argument: ' + args[3], 'Usage: vant rls allow <op> <resource>', HINT);
        // (pass 82) isOperationAllowed is async now (real habitat check) —
        // awaiting it instead of truthy-printing a Promise object.
        rls.isOperationAllowed(op, resource, {}).then(allowed => {
            console.log(allowed ? 'ALLOWED' : 'DENIED');
            process.exit(allowed ? 0 : 1);
        }).catch(e => { console.error('Error:', e.message); process.exit(1); });
        return;
    } else if (subcmd === 'habitats' || subcmd === 'habitat') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant rls habitats', HINT);
        const habitat = rls.getHabitat();
        console.log(JSON.stringify(habitat, null, 2));
    } else {
        refuseUsage('Unknown rls command: ' + subcmd + ' (available: init, workspace, get-workspace, context, allow, habitats)', USAGE, HINT);
    }
}

run();
