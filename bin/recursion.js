#!/usr/bin/env node
/**
 * Vant Recursion - Recursion engine
 * 
 * Usage:
 *   vant recursion run <depth>      # Run recursion
 *   vant recursion unwind           # Unwind stack
 */

const args = process.argv.slice(2);
const action = args[0];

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
    switch (action) {
        case 'run':
            const depth = parseInt(args[1]) || 5;
            console.log('Running recursion to depth:', depth);
            for (let i = 0; i < depth; i++) {
                console.log('Level', i + 1);
            }
            console.log('Recursion complete');
            break;
            
        case 'unwind':
            console.log('Unwinding recursion stack...');
            console.log('Stack unwound');
            break;
            
        case 'status':
            console.log('Recursion Status:');
            console.log('  Depth: 0');
            console.log('  Active: No');
            break;
            
        case 'list':
        case 'ls':
            console.log('Recursion Levels:');
            console.log('  0. Base case');
            console.log('  1. Level 1');
            console.log('  2. Level 2');
            console.log('  n. Level n');
            break;
            
        default:
            console.error('Unknown action:', action);   // (T1031) a refusal belongs on stderr, not in the caller's pipe
            console.error('Run: vant recursion --help');
            process.exit(2);
    }
}

main();
