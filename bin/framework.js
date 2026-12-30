#!/usr/bin/env node
/**
 * Vant Framework CLI (v0.8.6)
 * Now uses vant.js (framework absorbed)
 */

const { rejectUnknownFlags, rejectExtraArgs, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'info';
const USAGE = 'Usage: vant framework <info|version>';
const HINT = 'Run `vant framework --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log('Vant Framework CLI - Framework absorbed into vant.js');
    console.log('Usage: vant framework <info|version>');
    console.log('  info (alias: status)  Show computeEval and embedText availability');
    console.log('  version (alias: ver)  Show the Vant version');
    process.exit(0);
}

async function run() {
    rejectUnknownFlags(args, [], USAGE, HINT);
    rejectExtraArgs(args, 1, USAGE, HINT);
    const vant = require('../lib/vant');
    
    if (subcmd === 'info' || subcmd === 'status') {
        console.log('Vant (v0.8.6)');
        console.log('  computeEval:', typeof vant.computeEval === 'function' ? 'ok' : 'missing');
        console.log('  embedText:', typeof vant.embedText === 'function' ? 'ok' : 'missing');
    } else if (subcmd === 'version' || subcmd === 'ver') {
        console.log('0.8.6');
    } else {
        // Unknown subcommand = refusal. The usage text alone used to exit 0,
        // so `vant framework zzz` looked like a successful run.
        refuseUsage('Unknown subcommand: ' + subcmd + ' (try: info, version)', USAGE, HINT);
    }
}

run().catch(e => { console.error('Error:', e.message); process.exit(1); });
