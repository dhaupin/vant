#!/usr/bin/env node
/**
 * Vant API CLI
 * API utilities
 * 
 * Usage:
 *   vant api status                # Show API status
 *   vant api routes               # List the REST route table
 *   vant api tools                # List the MCP tools
 *   vant api call <tool>          # Call one MCP tool with empty args
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'status';

// Bare `node bin/api.js` (the CI smoke invocation) shows the usage screen.
// `vant api` with no subcommand is handled by bin/vant.js as all-mode; the
// utility CLI requires a subcommand (status/routes/tools/call/docs).
if (args.length === 0 || subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant API CLI - API utilities

Usage:
  vant api status                   Show API status
  vant api routes                   List the REST route table (capability per route)
  vant api tools                    List the MCP tools
  vant api call <tool>              Call one MCP tool with empty args
  vant api docs                     Show API docs summary (MCP tool count)
`);
    process.exit(0);
}

async function run() {
    const api = require('../lib/api');
    const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
    const usage = 'Usage: vant api <status|routes|tools|call <tool>|docs>';
    const hint = 'Run `vant api --help` for usage.';
    rejectUnknownFlags(args.slice(1), [], usage, hint);
    const noExtras = () => {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], usage, hint);
    };

    if (subcmd === 'status' || subcmd === 'stat' || subcmd === 'info') {
        noExtras();
        const status = await api.getStatus();
        // pass 80: status.running/.port never existed on API.getStatus()
        // ({mode, requests, errors, uptime}) — the hardcoded-zeros genre the
        // bin-truthfulness gate now blocks. Truthful fields only.
        console.log('API Status:');
        console.log('  Mode:', status.mode || 'N/A');
        console.log('  Requests:', status.requests ?? 'N/A');
        console.log('  Errors:', status.errors ?? 'N/A');
        console.log('  Uptime (s):', Math.round((status.uptime || 0) / 1000));
    } else if (subcmd === 'routes' || subcmd === 'list' || subcmd === 'ls') {
        noExtras();
        // (#601) `vant api routes` listed MCP TOOL NAMES - a different surface
        // than the one it named, and only the first ten of them. The REST
        // door's own table is data now (lib/api.js REST_ROUTES), so print it:
        // method, path, the tool it backs onto, and the capability DERIVED
        // from the same write classifier the MCP chain runs.
        const table = api.routeTable();
        if (!table.ok) {
            console.error('REST route table REFUSED to mount:');
            table.problems.forEach(p => console.error('  - ' + p));
            process.exit(1);
        }
        console.log('REST routes:', table.rows.length);
        const width = Math.max(...table.rows.map(r => r.method.length));
        table.rows.forEach(r => {
            console.log('  ' + r.method.padEnd(width) + ' ' + r.path.padEnd(26) + ' ' +
                r.capability.padEnd(6) + ' ' + (r.tool || '-'));
        });
        const writes = table.rows.filter(r => r.capability === 'write').length;
        console.log('  ' + writes + ' write, ' + (table.rows.length - writes) + ' read');
    } else if (subcmd === 'tools' || subcmd === 'mcp-tools') {
        noExtras();
        // The MCP tool census (what `routes` used to print).
        const mcp = require('../lib/mcp');
        const tools = mcp.listTools();
        console.log('MCP tools:', tools.length);
        tools.forEach(t => console.log('  ' + t.name));
    } else if (subcmd === 'call' || subcmd === 'request' || subcmd === 'get') {
        const endpoint = args[1];
        if (!endpoint) refuseUsage('Missing tool name.', 'Usage: vant api call <tool>', hint);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant api call <tool>', hint);
        const mcp = require('../lib/mcp');
        const { statusForResult, formatRefusal } = require('../lib/status-result');
        const result = await mcp.call(endpoint, {});
        console.log('Result:', JSON.stringify(result, null, 2));
        // (round 122) a returned refusal must not read as success: print the
        // JSON contract (above) AND the mapped class on stderr, then exit 1.
        let verdict = statusForResult(result);
        // A door refusal marked isError without a code key (e.g. an unknown
        // tool: { error:'not found', tool, isError:true }) is still a refusal.
        if (!verdict.refusal && result && result.isError === true) {
            verdict = statusForResult(Object.assign({}, result, { ok: false }));
        }
        if (verdict.refusal) {
            const detail = verdict.detail || verdict.message || 'refused';
            const problems = result && Array.isArray(result.problems) && result.problems.length
                ? ' (' + result.problems.join('; ') + ')' : '';
            console.error('vant api call ' + endpoint + ': ' + detail + ' ' + formatRefusal(verdict) + problems);
            process.exit(1);
        }
    } else if (subcmd === 'docs' || subcmd === 'documentation') {
        noExtras();
        const mcp = require('../lib/mcp');
        const tools = mcp.listTools();
        console.log('API Docs:');
        console.log('  Total MCP tools:', tools.length);
    } else {
        refuseUsage('Unknown api command: ' + subcmd, usage, hint);
    }
}

run().catch(err => {
    // (round 122) a THROWN refusal prints its mapped class and exits non-zero
    // instead of dumping the error object and leaving rc 0.
    const errors = require('../lib/error');
    const { formatRefusal } = require('../lib/status-result');
    const code = err && typeof err.code === 'string' && err.code ? err.code : null;
    const status = errors.httpStatusFor(err);
    const retryAfterSeconds = status === 429 ? errors.retryAfterFor(err, {}) : null;
    const msg = err && err.message ? err.message : String(err);
    console.error('vant api ' + subcmd + ': ' + msg + ' ' + formatRefusal({ code, status, retryAfterSeconds }));
    process.exit(1);
});
