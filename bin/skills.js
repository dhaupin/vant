#!/usr/bin/env node
/**
 * Vant Skills CLI
 *
 * (audit round 20) `search`, `add`, `remove` and `info` printed intent and
 * exited 0 while never calling lib/skills.js - "Removing skill: x" removed
 * nothing. `list`/`info`/`remove` now call the lib (list also stops printing
 * "[object Object]" now that the lib answers records, not names). `search`
 * and `add` refuse by name: the lib has no skill registry search (findTriggers
 * matches a PROMPT, not a query) and no URL installer (register() takes a
 * definition object).
 *
 * Exit codes: 0 ok · 1 not found or refusal · 2 usage error.
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'list';

const USAGE = `Vant Skills CLI - skill management

Usage:
  vant skills list               List installed skills
  vant skills info <name>        Show one skill record (rc 1 when absent)
  vant skills remove <name>      Unregister a skill from the manifest
  vant skills search <query>     Refused: no registry search exists
  vant skills add <url>          Refused: no URL installer exists

Skills are stored in .agents/skills/
Exit codes: 0 ok · 1 not found or refusal · 2 usage error`;

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help' || args.includes('-h') || args.includes('--help')) {
    console.log(USAGE);
    process.exit(0);
}

function refuse(verb, why) {
    console.error('Refused: ' + verb + ' is not implemented. ' + why);
    process.exit(1);
}

function fail(msg) {
    console.error('\u2717 ' + msg);
    process.exit(1);
}

function usageError(msg) {
    console.error('\u2717 ' + msg);
    console.error(USAGE);
    process.exit(2);
}

function requireExactArgs(expected, usage) {
    if (args.length > expected) {
        const extra = args[expected];
        usageError((String(extra).startsWith('-') ? 'Unknown option: ' : 'Unexpected argument: ') + extra);
    }
    if (args.length < expected) usageError(usage);
    if (String(args[expected - 1]).startsWith('-')) usageError('Unknown option: ' + args[expected - 1]);
}

(async () => {
    const skills = require('../lib/skills');

    if (subcmd === 'list' || subcmd === 'ls') {
        // Bare `vant skills` (args empty) defaults to list and is a valid control.
        if (args.length > 1) {
            const extra = args[1];
            usageError((String(extra).startsWith('-') ? 'Unknown option: ' : 'Unexpected argument: ') + extra);
        }
        const list = await skills.list();
        const rows = Array.isArray(list) ? list : [];
        console.log('Installed skills: ' + rows.length);
        for (const s of rows) {
            if (s && typeof s === 'object') console.log(' - ' + (s.name || '(unnamed)') + (s.version ? ' (' + s.version + ')' : ''));
            else console.log(' - ' + s);
        }
        process.exit(0);
    }

    if (subcmd === 'info') {
        requireExactArgs(2, 'Usage: vant skills info <name>');
        const name = args[1];
        const record = await skills.get(name);
        if (!record) fail('skill not installed: ' + name);
        console.log(JSON.stringify(record, null, 2));
        process.exit(0);
    }

    if (subcmd === 'remove' || subcmd === 'rm' || subcmd === 'uninstall') {
        requireExactArgs(2, 'Usage: vant skills remove <name>');
        const name = args[1];
        const r = await skills.unregister(name);
        if (r && r.error) fail('remove: ' + r.error);
        console.log(JSON.stringify(r, null, 2));
        process.exit(0);
    }

    if (subcmd === 'search') {
        requireExactArgs(2, 'Usage: vant skills search <query>');
        return refuse('skills search',
            'lib/skills.js findTriggers() matches a PROMPT against installed triggers; ' +
            'there is no registry/query search.');
    }

    if (subcmd === 'add' || subcmd === 'install') {
        requireExactArgs(2, 'Usage: vant skills add <url>');
        return refuse('skills add',
            'lib/skills.js register(def) takes a skill DEFINITION object; there is no ' +
            'fetch-and-install path for a URL.');
    }

    console.error('Unknown skills command: ' + subcmd);
    console.error(USAGE);
    process.exit(2);
})().catch(err => {
    console.error('Skills error: ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
});
