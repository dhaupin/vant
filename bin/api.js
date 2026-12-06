#!/usr/bin/env node
/**
 * Vant API CLI
 * API utilities
 * 
 * Usage:
 *   vant api status                # Show API status
 *   vant api routes               # List the REST route table
 *   vant api tools                # List the MCP tools
 *   vant api call <endpoint>      # Call endpoint
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'status';

if (subcmd === '-h' || subcmd === '--help') {
    console.log(`
Vant API CLI - API utilities

Usage:
  vant api status                   Show API status
  vant api routes                   List the REST route table (capability per route)
  vant api tools                    List the MCP tools
  vant api call <endpoint>         Call endpoint
  vant api docs                     Show API docs
`);
    process.exit(0);
}

async function run() {
    const api = require('../lib/api');
    
    if (subcmd === 'status' || subcmd === 'stat' || subcmd === 'info') {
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
        // The MCP tool census (what `routes` used to print).
        const mcp = require('../lib/mcp');
        const tools = mcp.listTools();
        console.log('MCP tools:', tools.length);
        tools.forEach(t => console.log('  ' + t.name));
    } else if (subcmd === 'call' || subcmd === 'request' || subcmd === 'get') {
        const endpoint = args[1];
        if (!endpoint) {
            console.error('Usage: vant api call <endpoint>');
            process.exit(2);
        }
        const mcp = require('../lib/mcp');
        const result = await mcp.call(endpoint, {});
        console.log('Result:', JSON.stringify(result, null, 2));
    } else if (subcmd === 'docs' || subcmd === 'documentation') {
        const mcp = require('../lib/mcp');
        const tools = mcp.listTools();
        console.log('API Docs:');
        console.log('  Total MCP tools:', tools.length);
    } else {
        console.log('Usage: vant api <command>');
        process.exit(2);
    }
}

run().catch(console.error);
