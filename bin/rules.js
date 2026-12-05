#!/usr/bin/env node
/**
 * Vant Rules CLI
 *
 * (audit round 20) `check`, `add`, `validate` and `export` printed intent and
 * exited 0 without touching lib/rules.js, so `vant rules check <op>` never
 * answered a verdict. `check` and `export` now call the lib and set the exit
 * code from the result; `add` and `validate` refuse with a named reason (the
 * lib takes a rule OBJECT, not the free-text the CLI accepted, and has no
 * validator beyond the decision engine itself).
 *
 * Usage:
 *   vant rules list                 List rule names
 *   vant rules check <item>         Evaluate an operation (rc 1 when denied)
 *   vant rules export               Print the rule map as JSON
 *
 * Exit codes: 0 ok/allowed · 1 denied or refusal · 2 usage error.
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'list';

const USAGE = `Vant Rules CLI - rule management

Usage:
  vant rules list                  List all rule names
  vant rules check <item>          Evaluate an operation (rc 1 when DENIED)
  vant rules export                Print the rule map as JSON
  vant rules add <rule>            Refused: the lib takes a rule object, not text
  vant rules validate              Refused: no shape validator in lib/rules.js

Exit codes: 0 ok/allowed · 1 denied or refusal · 2 usage error`;

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(USAGE);
    process.exit(0);
}

function refuse(verb, why) {
    console.error('Refused: ' + verb + ' is not implemented. ' + why);
    process.exit(1);
}

const rules = require('../lib/rules');

if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'all') {
    const names = rules.listRules();
    const list = Array.isArray(names) ? names : Object.keys(names || {});
    console.log('Rules: ' + list.length);
    for (const name of list) {
        const rule = rules.getRule(name);
        const detail = rule && typeof rule === 'object'
            ? (rule.description || rule.condition || '')
            : '';
        console.log(' - ' + name + (detail ? ': ' + String(detail).slice(0, 60) : ''));
    }
    process.exit(0);
}

if (subcmd === 'check' || subcmd === 'verify' || subcmd === 'test') {
    const item = args.slice(1).join(' ').trim();
    if (!item) {
        console.error('Usage: vant rules check <item>');
        process.exit(2);
    }
    const verdict = rules.check(item);
    // A verdict object, never a boolean: read the field (the R9-2 class).
    const allowed = !!(verdict && verdict.allowed === true);
    console.log(allowed ? 'ALLOWED' : 'DENIED');
    if (!allowed) {
        const why = (verdict && (verdict.reason || verdict.layer)) || 'denied';
        console.error('  ' + why);
        process.exit(1);
    }
    process.exit(0);
}

if (subcmd === 'export' || subcmd === 'dump') {
    console.log(JSON.stringify(rules.getRules(), null, 2));
    process.exit(0);
}

if (subcmd === 'add' || subcmd === 'create' || subcmd === 'new') {
    if (!args.slice(1).join(' ').trim()) {
        console.error('Usage: vant rules add <rule>');
        process.exit(2);
    }
    return refuse('rules add',
        'lib/rules.js setRule(name, rule) takes a structured rule object ' +
        '({description, condition, ...}); this CLI has no parser that can turn free ' +
        'text into one. Use the lib API directly.');
}

if (subcmd === 'validate' || subcmd === 'valid') {
    return refuse('rules validate',
        'lib/rules.js has no rule-shape validator; the decision engine itself ' +
        '(rules.check / rules.evaluate) is the only arbiter. Use `vant rules check <op>`.');
}

console.error('Unknown rules command: ' + subcmd);
console.error(USAGE);
process.exit(2);
