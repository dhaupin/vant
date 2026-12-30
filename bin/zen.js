#!/usr/bin/env node
/**
 * Vant Zen - Zen utilities
 * 
 * Usage:
 *   vant zen quote              # Show zen quote
 *   vant zen breathe            # Breathing exercise
 *   vant zen clear              # Clear mind
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const action = args[0];
const USAGE = 'Usage: vant zen <quote|breathe [seconds]|clear|list>';
const HINT = 'Run `vant zen --help` for usage.';

// Show help
if (args.includes('--help') || args.includes('-h') || action === 'help' || !action) {
    console.log(`
Vant Zen - Zen utilities

USAGE:
  vant zen quote              # Show zen quote
  vant zen breathe [seconds]  # Breathing exercise
  vant zen clear              # Clear mind
  vant zen list               # List all quotes

EXAMPLES:
  vant zen quote
  vant zen breathe 4
  vant zen clear
  vant zen list
`);
    process.exit(0);
}

const quotes = [
    "The journey of a thousand miles begins with a single step.",
    "Be here now.",
    "What you are is what you have been. What you'll be is what you do now.",
    "The mind is everything. What you think you become.",
    "Silence is a source of great strength.",
    "In the midst of movement and chaos, keep stillness inside of you.",
    "Everything that has a beginning has an ending.",
    "Don't seek, don't search, don't ask, don't knock, don't demand.",
    "When you realize nothing is lacking, the whole world belongs to you.",
    "To understand everything is to forgive everything."
];

function main() {
    rejectUnknownFlags(args, [], USAGE, HINT, 'Unknown action');
    switch (action) {
        case 'quote':
        case 'q':
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant zen quote', HINT);
            const quote = quotes[Math.floor(Math.random() * quotes.length)];
            console.log('\n' + quote + '\n');
            break;
            
        case 'breathe':
        case 'b':
            if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant zen breathe [seconds]', HINT);
            let seconds = 4;
            if (args[1] !== undefined) {
                if (!/^[0-9]+$/.test(String(args[1])) || Number(args[1]) <= 0 || !Number.isSafeInteger(Number(args[1]))) {
                    refuseUsage('Invalid seconds: ' + args[1] + ' (expected a positive whole number)', 'Usage: vant zen breathe [seconds]', HINT);
                }
                seconds = Number(args[1]);
            }
            console.log('\nBreathing exercise:');
            console.log('Inhale...', seconds);
            console.log('Hold...', seconds);
            console.log('Exhale...', seconds);
            console.log('\n');
            break;
            
        case 'clear':
        case 'c':
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant zen clear', HINT);
            console.log('\nClearing mind...');
            console.log('🧘\n');
            break;
            
        case 'list':
        case 'ls':
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant zen list', HINT);
            console.log('Zen quotes:');
            quotes.forEach((q, i) => console.log(' ' + (i+1) + '.', q.substring(0, 50) + '...'));
            break;
            
        default:
            refuseUsage('Unknown action: ' + action, USAGE, HINT);
    }
}

main();
