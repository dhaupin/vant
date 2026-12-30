#!/usr/bin/env node
/**
 * vant tools - the effective MCP tool surface (vant#684).
 *
 * A fresh install exposes the CORE tier only. The rest of the catalog is
 * extended (opt-in per brain) or admin (an explicit grant). The MCP HTTP door
 * lists and runs only the exposed set; a non-exposed tool answers exactly as an
 * unknown one, so the door carries no existence oracle.
 *
 * Usage:
 *   vant tools                      list the surface (name + tier + exposed)
 *   vant tools list [--tier]        group by tier
 *   vant tools list --json          machine output
 *   vant tools enable <name>        expose an extended tool
 *   vant tools enable --grant <name>  expose an admin tool (explicit grant)
 *   vant tools disable <name>       remove an opt-in
 *
 * Enable/disable writes an audit row (tool:tier:enable / :disable) for non-core
 * tools. Enabling a core tool returns early; disabling one is refused (exit 1).
 * Neither core case writes an audit row.
 */

'use strict';

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const USAGE = 'Usage: vant tools [list [--tier] [--json] | status | enable [--grant] <name> | disable <name>]';
const HINT = 'Run `vant tools --help` for usage.';

function usage(code = 2) {
    if (code === 0) { console.log(USAGE); console.log(HINT); }
    else { console.error(USAGE); console.error(HINT); }
    process.exit(code);
}

function printList(asJson, byTier) {
    const surface = require('../lib/mcp').toolSurface();
    if (asJson) {
        process.stdout.write(JSON.stringify(surface, null, 2) + '\n');
        return;
    }
    console.log('MCP tool surface: tier=' + surface.tier
        + '  exposed=' + surface.exposed + '/' + surface.total);
    console.log('  core=' + surface.counts.core
        + '  extended=' + surface.counts.extended
        + '  admin=' + surface.counts.admin);
    if (byTier) {
        for (const tier of ['core', 'extended', 'admin']) {
            const rows = surface.tools.filter((t) => t.tier === tier);
            console.log('\n' + tier + ' (' + rows.length + '):');
            for (const t of rows) {
                console.log('  ' + (t.exposed ? '[x] ' : '[ ] ') + t.name);
            }
        }
        return;
    }
    const shown = surface.tools.filter((t) => t.exposed);
    console.log('\nexposed:');
    for (const t of shown) console.log('  ' + t.name + '  (' + t.tier + ')');
}

function main(argv) {
    // (vant#684) --help is a success (cli-smoke and every other routed CLI).
    if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') usage(0);
    rejectUnknownFlags(argv, ['--tier', '--json', '--grant'], USAGE, HINT);
    const [sub, ...rest] = argv;
    const asJson = rest.includes('--json') || argv.includes('--json');
    const grant = rest.includes('--grant') || argv.includes('--grant');
    const names = rest.filter((a) => !a.startsWith('-'));
    const name = names[0];

    if (!sub || sub === 'list') {
        if (grant) refuseUsage('--grant is only valid with enable.', 'Usage: vant tools list [--tier] [--json]', HINT);
        if (names.length > 0) refuseUsage('Unexpected argument: ' + names[0], 'Usage: vant tools list [--tier] [--json]', HINT);
        printList(asJson, rest.includes('--tier'));
        return;
    }
    if (sub === 'status') {
        if (rest.length > 0) refuseUsage('Unexpected argument: ' + rest[0], 'Usage: vant tools status', HINT);
        const s = require('../lib/mcp').toolSurface();
        console.log('tier=' + s.tier + ' exposed=' + s.exposed + '/' + s.total);
        return;
    }
    if (sub === 'enable') {
        if (asJson || rest.includes('--tier')) refuseUsage('Unexpected option for enable (only --grant is valid).', 'Usage: vant tools enable [--grant] <name>', HINT);
        if (!name) usage();
        if (names.length > 1) refuseUsage('Unexpected argument: ' + names[1], 'Usage: vant tools enable [--grant] <name>', HINT);
        const out = require('../lib/mcp').enableTool(name, { grant, actor: 'cli' });
        console.log('tool ' + out.tool + ': tier=' + out.tier
            + ' enabled=' + out.enabled + ' granted=' + out.granted
            + ' exposed=' + out.exposed + ' audited=' + out.audited
            + (out.already ? ' (core, always exposed)' : ''));
        if (!out.exposed) {
            console.log('  still hidden: an admin tool needs --grant');
        }
        return;
    }
    if (sub === 'disable') {
        if (grant || asJson || rest.includes('--tier')) refuseUsage('Unexpected option for disable.', 'Usage: vant tools disable <name>', HINT);
        if (!name) usage();
        if (names.length > 1) refuseUsage('Unexpected argument: ' + names[1], 'Usage: vant tools disable <name>', HINT);
        const out = require('../lib/mcp').disableTool(name, { actor: 'cli' });
        const line = 'tool ' + out.tool + ': tier=' + out.tier
            + ' enabled=' + out.enabled + ' exposed=' + out.exposed
            + ' audited=' + out.audited;
        if (out.refused) {
            // A refusal is not a success: the operator asked for a state that
            // cannot exist, and exit 0 told a script the tool was hidden.
            console.error(line + ' — ' + out.reason);
            process.exitCode = 1;
            return;
        }
        console.log(line);
        return;
    }
    usage();
}

try {
    main(process.argv.slice(2));
} catch (e) {
    console.error('vant tools: ' + (e && e.message ? e.message : e));
    process.exit(e && e.code === 'NOT_FOUND' ? 1 : 2);
}
