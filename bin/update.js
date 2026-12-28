#!/usr/bin/env node
/**
 * Vant update - update module
 *
 * Usage: vant update
 */
const vaf = require("../lib/vaf");

// -h/--help
const args = process.argv.slice(2);
if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
    console.log(`Usage: vant update [-h|--help]

Check for a newer Vant release. This command takes no other arguments.
Unknown arguments exit 2. Exit 0 when the check succeeds, 1 when it fails.`);
    process.exit(0);
}
// (round 54) The command takes no arguments; a bogus one was silently ignored
// and the check still ran, exiting 0. That is a usage error, not a success.
const bogus = args.filter((a) => a !== '-h' && a !== '--help');
if (bogus.length) {
    console.error("Usage: vant update [-h|--help]");
    console.error("Unknown argument(s): " + bogus.join(' '));
    process.exit(2);
}
// VAF: No user input - fixed config only
/**
 * Vant Update Check
 * Check for new releases
 *
 * Usage: vant update [-h|--help]
 */

const update = require('../lib/update');

async function main() {
    let result;
    try {
        result = await update.checkForUpdate();
    } catch (e) {
        result = { ok: false, error: e && e.message ? e.message : String(e) };
    }
    if (!result.ok) {
        console.error('vant update: could not check for updates: ' + result.error);
        console.error('Next step: check your network access and retry `vant update`; release notes: https://github.com/dhaupin/vant/releases');
        process.exitCode = 1;
        return;
    }
    if (result.update) console.log('Update available: ' + result.current + ' -> ' + result.latest);
    else console.log('Vant is up to date (' + result.current + ').');
}

main();
