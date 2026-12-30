#!/usr/bin/env node
/**
 * Vant Canvas CLI
 * Visualization tools for brain data
 *
 * Usage:
 *   vant canvas spiral [arms]     # Paint a spiral, save it, print its SVG
 *   vant canvas svg [name]        # Print a saved canvas (or the painted one)
 *   vant canvas markdown [title]  # Export the painted canvas as markdown
 *   vant canvas share [name]      # Save + report the share verdict
 */
// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const { positionals: _pos, rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'help';
const USAGE = 'Usage: vant canvas <spiral [arms]|svg [name]|markdown [title]|share [name]>';
const HINT = 'Run `vant canvas --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Canvas CLI - Visualization tools

Usage:
  vant canvas spiral [arms]     Paint a spiral (default 5 arms), save it, print its SVG
  vant canvas svg [name]        Print a saved canvas by name (default: the painted one)
  vant canvas markdown [title]  Export the painted canvas as markdown
  vant canvas share [name]      Save the painted canvas and report the share verdict
`);
    process.exit(0);
}

// Validate the whole argv BEFORE loading lib/canvas (which hydrates storage and
// can touch the WAL); a refusal must not change anything.
rejectUnknownFlags(args, ['-h', '--help'], USAGE, HINT);
if (!['spiral', 'svg', 'markdown', 'md', 'share'].includes(subcmd)) {
    refuseUsage('Unknown canvas command: ' + subcmd + ' (available: spiral, svg, markdown, share)', USAGE, HINT);
}
if (subcmd === 'spiral') {
    if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant canvas spiral [arms]', HINT);
    if (_pos(args)[1] !== undefined && (!/^[0-9]+$/.test(String(_pos(args)[1])) || Number(_pos(args)[1]) <= 0)) {
        refuseUsage('Invalid arms: ' + _pos(args)[1] + ' (expected a positive whole number)', 'Usage: vant canvas spiral [arms]', HINT);
    }
} else if (args.length > 2) {
    refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant canvas ' + subcmd + ' [name]', HINT);
}
const canvas = require('../lib/canvas');
// (#604) canvas art is generated from brain data: sanitise at print.
const term = require('../lib/term');

async function run() {
    rejectUnknownFlags(args, ['-h', '--help'], USAGE, HINT);
    if (subcmd === 'spiral') {
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant canvas spiral [arms]', HINT);
        if (_pos(args)[1] !== undefined && (!/^[0-9]+$/.test(String(_pos(args)[1])) || Number(_pos(args)[1]) <= 0)) {
            refuseUsage('Invalid arms: ' + _pos(args)[1] + ' (expected a positive whole number)', 'Usage: vant canvas spiral [arms]', HINT);
        }
        // paintSpiral is ASYNC and takes an options object. The old call passed
        // a bare count, printed the pending Promise, and let the process exit
        // before the paint landed.
        const arms = parseInt(_pos(args)[1], 10) || 5;
        await canvas.paintSpiral({ arms });
        const svg = canvas.toSVG();
        console.log(svg);
        const saved = await canvas.save('spiral');
        if (saved && saved.filePath) console.error(`[canvas] saved ${saved.filePath}`);
    } else if (subcmd === 'svg') {
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant canvas svg [name]', HINT);
        const name = _pos(args)[1];
        if (name) {
            // The documented positional used to be dropped: toSVG() takes
            // options, so a name never reached anything. Read the artifact.
            const art = await canvas.load(name);
            if (!art) {
                console.error(`[canvas] not found: ${name}`);
                process.exitCode = 1;
                return;
            }
            console.log(term.output(art.content));
            return;
        }
        console.log(canvas.toSVG());
    } else if (subcmd === 'markdown' || subcmd === 'md') {
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant canvas markdown [title]', HINT);
        console.log(canvas.toMarkdown(_pos(args)[1] || 'Vant Canvas'));
    } else if (subcmd === 'share') {
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant canvas share [name]', HINT);
        const name = _pos(args)[1] || 'brain';
        const out = await canvas.share(name);
        if (out.synced) console.log(`Shared and pushed: ${out.filePath || name}`);
        else console.log(`Saved ${out.filePath || name} locally (${out.reason || 'not pushed'})`);
    } else {
        refuseUsage('Unknown canvas command: ' + subcmd + ' (available: spiral, svg, markdown, share)', USAGE, HINT);
    }
}

run().catch(e => {
    console.error('[canvas]', e.message);
    process.exitCode = 1;
});
