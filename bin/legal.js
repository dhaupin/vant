#!/usr/bin/env node
/**
 * Vant Legal CLI
 * Legal/compliance status wrappers over lib/legal
 *
 * Usage:
 *   vant legal status                 Show legal module status
 *   vant legal check <gate>           Check one gate: use, distribute, commercial, compliant
 *   vant legal license                Show license quick reference
 *   vant legal audit                  Show compliance audit
 *   vant legal report                 Show full legal status
 *   vant legal text                   Print LEGAL.md
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'help';
const USAGE = 'Usage: vant legal <status|check <gate>|license|audit|report|text [name]>';
const HINT = 'Run `vant legal --help` for usage.';

function usage(code = 2) {
    const out = code === 0 ? console.log : console.error;
    out(`
Vant Legal CLI - legal/compliance status wrappers

Usage:
  vant legal status                 Show legal module status
  vant legal check <gate>           Check one gate: use, distribute, commercial, compliant
  vant legal license                Show license quick reference
  vant legal audit                  Show compliance audit
  vant legal report                 Show full legal status
  vant legal text                   Print LEGAL.md

The legal module is dormant by default; gate checks answer allowed: true while dormant.
Run: vant legal --help for usage.
`);
    process.exit(code);
}

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') usage(0);

function print(value) {
    console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function run() {
    rejectUnknownFlags(args, [], USAGE, HINT);
    const legal = require('../lib/legal');

    if (subcmd === 'status') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant legal status', HINT);
        print(legal.getStatus());
    } else if (subcmd === 'check' || subcmd === 'verify' || subcmd === 'validate') {
        const gate = args[1];
        const gates = new Set(['use', 'distribute', 'commercial', 'compliant']);
        if (!gate || !gates.has(gate)) refuseUsage('Invalid or missing gate: ' + (gate || '(none)'), 'Usage: vant legal check <use|distribute|commercial|compliant>', HINT);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant legal check <gate>', HINT);
        print({ gate, allowed: legal.checkGate(gate, {}) });
    } else if (subcmd === 'license' || subcmd === 'lic') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant legal license', HINT);
        print(legal.getQuickRef());
    } else if (subcmd === 'audit' || subcmd === 'compliance') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant legal audit', HINT);
        print(legal.isCompliant());
    } else if (subcmd === 'report' || subcmd === 'summary') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant legal report', HINT);
        print(legal.getStatus());
    } else if (subcmd === 'text') {
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant legal text [name]', HINT);
        const text = legal.getLegalText(args[1] || null);
        if (text && text.error) {
            console.error(text.error);
            process.exit(1);
        }
        print(text.data);
    } else {
        usage(2);
    }
}

run();
