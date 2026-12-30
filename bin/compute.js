#!/usr/bin/env node
/**
 * Vant Compute CLI
 * Multi-language code runner
 * 
 * Usage:
 *   vant compute run <lang> <code>   # Run code in language
 *   vant compute eval <lang> <code>  # Eval and return result
 *   vant compute list                 # List available connectors
 *   vant compute status              # Show compute status
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'help';
const USAGE = 'Usage: vant compute <run <lang> <code>|eval <lang> <code>|list|status>';
const HINT = 'Run `vant compute --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Compute CLI - Multi-language runner

Usage:
  vant compute run <lang> <code>   Run code in language (python, node, go, etc.)
  vant compute eval <lang> <code>  Eval and return result
  vant compute list                 List available connectors
  vant compute status              Show compute status

Examples:
  vant compute run python "print('hello')"
  vant compute run node "console.log('hello')"
`);
    process.exit(0);
}

const compute = require('../lib/compute');

async function run() {
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (subcmd === 'list' || subcmd === 'ls') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant compute list', HINT);
        const connectors = compute.list();
        console.log('Available connectors:', connectors.join(', '));
    } else if (subcmd === 'status') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant compute status', HINT);
        const status = compute.status();
        console.log('Compute status:', JSON.stringify(status, null, 2));
    } else if (subcmd === 'run' || subcmd === 'eval') {
        const lang = args[1];
        const code = args.slice(2).join(' ');
        if (!lang || !code) refuseUsage('Missing language or code.', 'Usage: vant compute <run|eval> <lang> <code>', HINT);
        const result = await compute.evaluate(code, { lang });
        console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    } else {
        refuseUsage('Unknown subcommand: ' + subcmd + ' (try: run, eval, list, status)', USAGE, HINT);
    }
}

run();
