#!/usr/bin/env node
/**
 * Vant Resolution - Thought resolution tracking
 * Tracks resolved/rejected thoughts
 *
 * Usage: vant resolution <status|list|deltas|resolve|deprecate|reject|is-active|evict|help>
 */

const vaf = require("../lib/vaf");

// -h/--help and `help` route to the full help screen below.
const args = process.argv.slice(2);
// resolution.js - CLI for thought resolution

const path = require('path');
const resolution = require('../lib/resolution');

const cmd = args[0];
if (cmd && String(cmd).startsWith('-') && cmd !== '-h' && cmd !== '--help') {
    console.error('Unknown option: ' + cmd);
    console.error('Usage: vant resolution help');
    console.error('Run `vant resolution --help` for usage.');
    process.exit(2);
}
if (cmd && cmd.length > 20) {
    console.error('Unknown command: ' + cmd + '. Use: vant resolution help');
    process.exit(2);
}
if (cmd) vaf.check(cmd, {type: "string", name: "cmd", maxLength: 20});

function usageError(message, usage) {
    console.error(message);
    if (usage) console.error(usage);
    process.exit(2);
}

function rejectFlags(tokens, usage) {
    const bad = tokens.find((a) => String(a).startsWith('-'));
    if (bad) usageError('Unknown option: ' + bad, usage);
}

function printStatus() {
    const ledger = resolution.getLedger();
    console.log('=== Thought Resolution ===\n');
    
    const active = ledger.resolutions.filter(r => r.status === 'active');
    const resolved = ledger.resolutions.filter(r => r.status === 'resolved');
    const deprecated = ledger.resolutions.filter(r => r.status === 'deprecated');
    const rejected = ledger.resolutions.filter(r => r.status === 'rejected');
    
    console.log('Active: ' + active.length);
    console.log('Resolved: ' + resolved.length);
    console.log('Deprecated: ' + deprecated.length);
    console.log('Rejected: ' + rejected.length);
    console.log('');
    
    console.log('Recent Deltas: ' + (ledger.deltas || []).length);
}

function printList(status, file) {
    const list = resolution.list(status, file);
    if (!list.length) {
        console.log('No resolutions found.');
        return;
    }
    
    console.log('Resolutions (' + list.length + '):\n');
    list.forEach(r => {
        console.log(r.status.toUpperCase() + ' ' + r.file + ':' + r.entry);
        console.log('  By: ' + r.resolved_by + ' | ' + r.resolved_at);
        console.log('  Reason: ' + r.reason + '\n');
    });
}

function printDeltas(file, limit) {
    const deltas = resolution.getDeltas(file, limit);
    if (!deltas.length) {
        console.log('No deltas found.');
        return;
    }
    
    console.log('Deltas for ' + file + ' (' + deltas.length + '):\n');
    deltas.forEach(d => {
        console.log(d.changed_at.slice(0, 10) + ' ' + d.change);
        console.log('  By: ' + d.changed_by + '\n');
    });
}

if (cmd === 'status' || !cmd) {
    if (args.length > 1) usageError('Unexpected argument: ' + args[1], 'Usage: vant resolution status');
    printStatus();
} else if (cmd === 'list') {
    const usage = 'Usage: vant resolution list [status] [file]';
    rejectFlags(args.slice(1), usage);
    if (args.length > 3) usageError('Unexpected argument: ' + args[3], usage);
    const status = args[1];
    const file = args[2];
    if (status && !['active', 'resolved', 'deprecated', 'rejected'].includes(status)) {
        usageError('Invalid status: ' + status + ' (expected active, resolved, deprecated or rejected)', usage);
    }
    printList(status, file);
} else if (cmd === 'deltas') {
    const usage = 'Usage: vant resolution deltas <file> [limit]';
    rejectFlags(args.slice(1), usage);
    if (!args[1]) usageError('Missing file.', usage);
    if (args.length > 3) usageError('Unexpected argument: ' + args[3], usage);
    const file = args[1];
    if (file === 'all') usageError('Specify a real file: ' + usage, usage);
    let limit = 10;
    if (args[2] !== undefined) {
        if (!/^[0-9]+$/.test(String(args[2])) || !Number.isSafeInteger(Number(args[2])) || Number(args[2]) <= 0) {
            usageError('Invalid limit: ' + args[2] + ' (expected a positive whole number)', usage);
        }
        limit = Number(args[2]);
    }
    printDeltas(file, limit);
} else if (cmd === 'resolve' || cmd === 'deprecate' || cmd === 'reject') {
    // Parse args: file, entry, reason, --ttl
    let file = null;
    let entry = null;
    let reason = '';
    let ttl = null;
    const usage = 'Usage: vant resolution ' + cmd + ' <file> <entry> <reason> [--ttl ms]';
    
    const rawArgs = args.slice(1);
    const finalArgs = [];
    
    for (let i = 0; i < rawArgs.length; i++) {
        const token = rawArgs[i];
        if (token === '--ttl' || String(token).startsWith('--ttl=')) {
            if (ttl !== null) usageError('--ttl was given more than once', usage);
            const value = token === '--ttl' ? rawArgs[++i] : String(token).slice('--ttl='.length);
            if (value === undefined || value === '' || String(value).startsWith('-')) {
                usageError('--ttl needs a positive whole number of milliseconds (got ' + (value === undefined ? 'no value' : JSON.stringify(value)) + ')', usage);
            }
            if (!/^[0-9]+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
                usageError('--ttl must be a positive whole number of milliseconds (got ' + JSON.stringify(value) + ')', usage);
            }
            ttl = Number(value);
        } else if (String(token).startsWith('-')) {
            usageError('Unknown option: ' + token, usage);
        } else {
            finalArgs.push(token);
        }
    }
    
    file = finalArgs[0];
    entry = finalArgs[1];
    reason = finalArgs.slice(2).join(' ') || 'No reason provided';
    
    if (!file || !entry) {
        usageError('Missing file or entry.', usage + '\nExample: vant resolution resolve fears "fear of failure" --ttl 86400000');
    }
    
    const options = {
        resolved_by: process.env.VANT_AGENT_ID || 'unknown',
        branch: process.env.VANT_BRANCH || 'main',
        ttl
    };
    
    let result;
    try {
        if (cmd === 'resolve') {
            result = resolution.resolve(file, entry, reason, options);
        } else if (cmd === 'deprecate') {
            result = resolution.deprecate(file, entry, reason, options);
        } else {
            result = resolution.reject(file, entry, reason, options);
        }
    } catch (e) {
        const message = e && e.message ? e.message : String(e);
        console.error('Error: ' + message);
        console.error('Next: run `vant resolution list` to see tracked files or `vant resolution help` for usage.');
        process.exit(1);
    }
    
    console.log('Marked ' + file + ':' + entry + ' as ' + cmd.toUpperCase());
    console.log('Reason: ' + reason);
    console.log('At: ' + result.resolved_at);
} else if (cmd === 'is-active') {
    const usage = 'Usage: vant resolution is-active <file> <entry>';
    rejectFlags(args.slice(1), usage);
    if (args.length > 3) usageError('Unexpected argument: ' + args[3], usage);
    const file = args[1];
    const entry = args[2];
    if (!file || !entry) usageError('Missing file or entry.', usage);
    const active = resolution.isActive(file, entry);
    console.log(file + ':' + entry + ' is ' + (active ? 'ACTIVE' : 'RESOLVED/DEPRECATED/REJECTED'));
} else if (cmd === 'evict') {
    const usage = 'Usage: vant resolution evict';
    rejectFlags(args.slice(1), usage);
    if (args.length > 1) usageError('Unexpected argument: ' + args[1], usage);
    const vant = require('../lib/vant');
    vant.init({ debug: false }).then(async () => {
        const evicted = resolution.evictExpired();
        console.log('Evicted ' + evicted + ' expired resolutions.');
    }).catch(e => {
        console.error('Error:', e.message);
        process.exit(1);
    });
} else if (cmd === 'help' || cmd === '-h' || cmd === '--help') {
    console.log(`
Vant Thought Resolution

Mark thoughts as resolved, deprecated, or rejected.
Tracks changes with deltas. Supports TTL for auto-expiry.

Commands:
  vant resolution status                Show resolution summary
  vant resolution list [status] [file]  List resolutions
  vant resolution deltas <file> [N]      Show file deltas
  vant resolution resolve <f> <e> <r> [--ttl ms]  Mark as resolved
  vant resolution deprecate <f> <e> <r> [--ttl ms] Mark as deprecated
  vant resolution reject <f> <e> <r> [--ttl ms]  Mark as rejected
  vant resolution is-active <f> <e>   Check if still active
  vant resolution evict              Remove expired resolutions
  vant resolution help              Show this help

TTL: Use --ttl to set expiry (e.g., --ttl 86400000 = 24 hours)
     Expired resolutions are treated as ACTIVE again

Status Values:
  resolved   - Solved, case closed
  deprecated - Outdated, no longer valid
  rejected   - Explicitly rejected (ethics, etc)

Examples:
  vant resolution status
  vant resolution list resolved
  vant resolution resolve fears "fear of rejection" overcame via therapy
  vant resolution deprecate goals "old goal" superseded by new approach
  vant resolution deltas identity 5
`);
} else {
    if (cmd && String(cmd).startsWith('-')) usageError('Unknown option: ' + cmd, 'Usage: vant resolution help');
    console.error('Unknown command. Use: vant resolution help');   // (T1031)
    process.exit(2);
}
