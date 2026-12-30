#!/usr/bin/env node
/**
 * Vant System CLI
 * System diagnostics and layer status
 * 
 * Usage:
 *   vant system status              # Show system status
 *   vant system healthy             # Check if system is healthy
 *   vant system layers              # Show layer status
 *   vant system allow <op>          # Check if operation allowed
 */

const system = require('../lib/system');

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'status';
const USAGE = 'Usage: vant system <status|healthy|layers|allow <operation>>';
const HINT = 'Run `vant system --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant System CLI - System diagnostics

Usage:
  vant system status              Show system status
  vant system healthy            Check if system is healthy
  vant system layers              Show layer status
  vant system allow <op>         Check if operation allowed
`);
    process.exit(0);
}

function run() {
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (subcmd === 'status' || subcmd === 'stats') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant system status', HINT);
        const status = system.status();
        console.log(JSON.stringify(status, null, 2));
    } else if (subcmd === 'healthy' || subcmd === 'health') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant system healthy', HINT);
        const healthy = system.healthy();
        console.log(healthy ? '✓ System healthy' : '✗ System unhealthy');
        // An unhealthy verdict is a failing gate for scripts and CI.
        if (!healthy) process.exitCode = 1;
    } else if (subcmd === 'layers') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant system layers', HINT);
        const layers = system.getLayerStatus();
        console.log(JSON.stringify(layers, null, 2));
    } else if (subcmd === 'allow' || subcmd === 'allowed') {
        const op = args[1];
        if (!op) refuseUsage('Missing operation.', 'Usage: vant system allow <operation>', HINT);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant system allow <operation>', HINT);
        // (round-9 audit, R9-2) isOperationAllowed returns a VERDICT OBJECT
        // ({ allowed, ... }), never a boolean. The old `allowed ? 'ALLOWED'`
        // truthy-tested the object — always true — so every word, including
        // a typo, printed ALLOWED. Read the field and set the exit code the
        // way bin/rls.js already does.
        const verdict = system.isOperationAllowed(op);
        const allowed = !!(verdict && verdict.allowed === true);
        console.log(allowed ? 'ALLOWED' : 'DENIED');
        if (!allowed) process.exit(1);
    } else {
        refuseUsage('Unknown system command: ' + subcmd + ' (available: status, healthy, layers, allow)', USAGE, HINT);
    }
}

run();
