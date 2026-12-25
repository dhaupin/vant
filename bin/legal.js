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

const args = process.argv.slice(2);
const subcmd = args[0] || 'help';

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
`);
    process.exit(code);
}

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') usage(0);

function print(value) {
    console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function run() {
    const legal = require('../lib/legal');

    if (subcmd === 'status') {
        print(legal.getStatus());
    } else if (subcmd === 'check' || subcmd === 'verify' || subcmd === 'validate') {
        const gate = args[1];
        const gates = new Set(['use', 'distribute', 'commercial', 'compliant']);
        if (!gate || !gates.has(gate)) {
            console.error('Usage: vant legal check <use|distribute|commercial|compliant>');
            process.exit(2);
        }
        print({ gate, allowed: legal.checkGate(gate, {}) });
    } else if (subcmd === 'license' || subcmd === 'lic') {
        print(legal.getQuickRef());
    } else if (subcmd === 'audit' || subcmd === 'compliance') {
        print(legal.isCompliant());
    } else if (subcmd === 'report' || subcmd === 'summary') {
        print(legal.getStatus());
    } else if (subcmd === 'text') {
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
