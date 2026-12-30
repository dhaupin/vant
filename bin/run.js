#!/usr/bin/env node
const vaf = require("../lib/vaf");
// VAF: No user input - fixed config only

/**
 * Vant Run
 * CLI-based runtime entry point
 * 
 * All args should have both long (--arg) and short (-a) forms.
 * 
 * Usage: vant run
 *
 * Quickstart stub: prints the runtime banner and exits 0. It takes no task or
 * server flags; use `vant start` or `vant node` for those.
 */

// -h/--help / help: show help and exit
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log('Usage: vant run [-h|--help]');
    console.log('');
    console.log('Quickstart stub: prints the runtime banner and exits 0.');
    console.log('Use `vant start` for full startup or `vant node` for a persistent node.');
    process.exit(0);
}
// The stub has no flags; an unknown flag is usage 2, not a silent banner.
const badFlags = args.filter((a) => typeof a === 'string' && a.startsWith('-'));
if (badFlags.length) {
    console.error('Unknown option(s): ' + badFlags.join(' '));
    console.error('Usage: vant run [-h|--help]');
    console.error('Run `vant run --help` for usage.');
    process.exit(2);
}
const extraArg = args.find((a) => !String(a).startsWith('-'));
if (extraArg !== undefined) {
    console.error('Unexpected argument: ' + extraArg);
    console.error('Usage: vant run [-h|--help]');
    console.error('Run `vant run --help` for usage.');
    process.exit(2);
}

console.log(`
╔═══════════════════════════════════════╗
║       Vant Runtime                     ║
╚═══════════════════════════════════════╝

Run with: vant start

Or use these commands:
1. vant health    - Check system health
2. vant load      - Load brain files
3. vant test     - Run tests
4. vant sync     - Sync with GitHub
`);

process.exit(0);
