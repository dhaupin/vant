#!/usr/bin/env node
/**
 * Vant Recursion - Recursion engine
 * 
 * Usage:
 *   vant recursion run <depth>      # Run recursion
 *   vant recursion unwind           # Unwind stack
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const action = args[0];
const USAGE = 'Usage: vant recursion <run <depth>|unwind|status|list>';
const HINT = 'Run `vant recursion --help` for usage.';

// Show help
if (args.includes('--help') || args.includes('-h') || action === 'help' || !action) {
    console.log(`
Vant Recursion - Recursion engine

USAGE:
  vant recursion run <depth>    # Run recursion
  vant recursion unwind          # Unwind stack
  vant recursion status          # Show status
  vant recursion list            # List recursion levels

EXAMPLES:
  vant recursion run 10
  vant recursion unwind
`);
    process.exit(0);
}

function main() {
    rejectUnknownFlags(args, [], USAGE, HINT, 'Unknown action');
    switch (action) {
        case 'run': {
            if (args[1] === undefined) refuseUsage('Missing depth.', 'Usage: vant recursion run <depth>', HINT);
            if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant recursion run <depth>', HINT);
            if (!/^[0-9]+$/.test(String(args[1])) || Number(args[1]) <= 0 || !Number.isSafeInteger(Number(args[1]))) {
                refuseUsage('Invalid depth: ' + args[1] + ' (expected a positive whole number)', 'Usage: vant recursion run <depth>', HINT);
            }
            const depth = Number(args[1]);
            console.log('Running recursion to depth:', depth);
            for (let i = 0; i < depth; i++) {
                console.log('Level', i + 1);
            }
            console.log('Recursion complete');
            break;
        }
            
        case 'unwind':
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant recursion unwind', HINT);
            console.log('Unwinding recursion stack...');
            console.log('Stack unwound');
            break;
            
        case 'status':
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant recursion status', HINT);
            console.log('Recursion Status:');
            console.log('  Depth: 0');
            console.log('  Active: No');
            break;
            
        case 'list':
        case 'ls':
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant recursion list', HINT);
            console.log('Recursion Levels:');
            console.log('  0. Base case');
            console.log('  1. Level 1');
            console.log('  2. Level 2');
            console.log('  n. Level n');
            break;
            
        default:
            refuseUsage('Unknown action: ' + action, USAGE, HINT);
    }
}

main();
