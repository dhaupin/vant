/**
 * Islands CLI (v0.8.6)
 * 
 * CLI wrapper using runtime - lib/islands.js and lib/mcp.js
 * 
 * Usage:
 *   vant islands status (or --status)              Count available and hydrated islands
 *   vant islands list                              List islands via runtime
 *   vant islands create <name> [--triggers x,y]    Create via runtime
 *   vant islands trigger <query>                   Find triggers via runtime
 *   vant islands mcp                               Start MCP server
 */

const path = require('path');
const REPO_ROOT = path.join(__dirname, '..');

// Load runtime modules properly
const islands = require(path.join(REPO_ROOT, 'lib', 'islands'));
const brain = require(path.join(REPO_ROOT, 'lib', 'brain'));

// CLI commands using runtime
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const cmd = process.argv[2];
const opts = process.argv.slice(3);
const ISL_USAGE = 'Usage: vant islands <status|list|create <name> [--triggers x,y]|trigger <query>|load <name> [--as <agentId>]|boundaries|mcp>';
const ISL_HINT = 'Run `vant islands --help` for usage.';

(async () => {
    try {
        rejectUnknownFlags(opts, ['-h', '--help', '--triggers', '--as', '--status'], ISL_USAGE, ISL_HINT);
        for (let i = 0; i < opts.length; i++) {
            if (opts[i] === '--triggers' || opts[i] === '--as') {
                const v = opts[++i];
                if (v === undefined || String(v).startsWith('-')) refuseUsage(opts[i - 1] + ' needs a value.', ISL_USAGE, ISL_HINT);
            } else if (String(opts[i]).startsWith('-')) {
                refuseUsage('Unknown option: ' + opts[i], ISL_USAGE, ISL_HINT);
            }
        }
        switch (cmd) {
            case 'status':
            case '--status': {
                // `vant islands --status` was never implemented: bin/test-all.js
                // "passed" it because the usage text contains the word Islands
                // and the old default branch exited 0. A smoke test that grades
                // help output is not a smoke test.
                const list = islands.getAvailable();
                const hydrated = islands.getHydrated ? islands.getHydrated() : [];
                console.log(`Islands: ${list.length} available, ${hydrated.length} hydrated`);
                for (const island of list) {
                    const hot = hydrated.includes(island.key) ? ' [hydrated]' : '';
                    console.log(`  - ${island.key} (${island.type})${hot}`);
                }
                break;
            }
            case 'list': {
                const list = islands.getAvailable();
                const m = await islands.getManifest();
                console.log(`[islands] ${list.length} islands:`);
                for (const island of list) {
                    console.log(`  - ${island.key} (${island.type}) triggers=[${island.triggers?.join(', ') || 'none'}]`);
                }
                break;
            }
            case 'create': {
                const name = opts[0];
                if (!name) {
                    console.error('Usage: vant islands create <name> [--triggers x,y,z]');
                    process.exit(2);
                }
                const triggersIdx = opts.indexOf('--triggers');
                const triggers = triggersIdx >= 0 
                    ? opts[triggersIdx + 1]?.split(',') || []
                    : [];
                const result = islands.createIsland(name, { type: 'static', triggers });
                console.log(`[islands] Created:`, result);
                break;
            }
            case 'trigger': {
                const query = opts.join(' ');
                const matches = islands.findTriggers(query);
                console.log(`[islands] Query: "${query}"`);
                console.log(`[islands] Matching: ${matches.join(', ') || 'none'}`);
                break;
            }
            case 'load': {
                const name = opts[0];
                if (!name) {
                    console.error('Usage: vant islands load <name> [--as <agentId>]');
                    process.exit(2);
                }
                // (pass 85) --as <agentId>: load AS a specific agent - its
                // habitat identity becomes the RLS subject, so gated islands
                // enforce against the agent's workspace/roles, not anonymous.
                const asIdx = opts.indexOf('--as');
                const asId = asIdx >= 0 ? opts[asIdx + 1] : null;
                const loadOpts = {};
                if (asId) {
                    const agents = require(path.join(REPO_ROOT, 'lib', 'agents'));
                    const ctx = agents.agentContext(asId);
                    if (!ctx) {
                        console.error('[islands] No habitat identity for agent: ' + asId);
                        console.error('        (unknown agent, or it was never spawned/provisioned)');
                        process.exit(1);
                    }
                    loadOpts.userCtx = ctx;
                    console.log(`[islands] Acting as: ${ctx.agentId} (workspace: ${ctx.workspace || 'none'})`);
                }
                // (round 54) load() answers null for an unknown island AND for a
                // known-but-empty one, so this printed "Loaded no-such-island:
                // empty" and exited 0 - a missing island read as a successful
                // empty load. loadVerdict names which null it was.
                const verdict = await islands.loadVerdict(name, loadOpts);
                if (!verdict.found) {
                    console.error(`[islands] Island not found: ${name}`);
                    console.error('        (no manifest entry and no corpus file - try `vant islands list`)');
                    process.exit(1);
                }
                const data = verdict.data;
                if (data && data.refused === true) {
                    console.error(`[islands] Loaded ${name}: refused (${data.code || 'unknown'}) - ${data.error || 'source refused'}`);
                    process.exit(1);
                }
                const body = data?.content?.slice(0, 100)
                    || (verdict.reason === 'empty' ? 'empty (known island, no data yet)' : 'empty');
                console.log(`[islands] Loaded ${name}:`, body);
                break;
            }
            case 'boundaries': {
                // (pass 85) Boundary introspection: which islands are RLS-gated
                // and with what rules. Mirrors islands.listBoundaries().
                const list = islands.listBoundaries();
                if (!list.length) {
                    console.log('[islands] 0 gated islands (no boundary policies set).');
                    console.log('        Set one with: vant habitat policy');
                    break;
                }
                console.log(`[islands] ${list.length} gated islands:`);
                for (const b of list) {
                    console.log(`  - ${b.island} readableBy=[${b.readableBy.join(', ') || 'public'}] writableBy=[${b.writableBy.join(', ') || 'none'}] container=${b.container}`);
                }
                break;
            }
            case 'mcp': {
                const mcp = require(path.join(REPO_ROOT, 'lib', 'mcp'));
                // (pass 127) Fallback was 3100 - Grafana Loki's home port.
                const port = parseInt(process.env.VANT_MCP_PORT || '3457');
                console.log(`[mcp] Starting on port ${port}...`);
                await mcp.start();
                console.log(`[mcp] Running on port ${port}`);
                const tools = mcp.listTools().filter(t => t.name.includes('island'));
                console.log(`[mcp] Island tools: ${tools.length}`);
                for (const t of tools) {
                    console.log(`  - ${t.name}`);
                }
                break;
            }
            default:
                console.log(`
Islands CLI (runtime wrapper)

Usage:
  vant islands status (or --status)      Count available and hydrated islands
  vant islands list                      List islands via lib/islands.js
  vant islands create <name> [--triggers x,y]  Create via runtime
  vant islands trigger <query>           Find triggers
  vant islands load <name> [--as <agentId>]  Load content (optionally as an agent)
  vant islands boundaries                List RLS-gated islands + rules
  vant islands mcp                       Start MCP server

Runtime: lib/islands.js + lib/mcp.js
                `);
                if (cmd && !/^(-h|--help|help)$/.test(cmd)) process.exit(2);
        }
    } catch (e) {
        console.error('[islands] Error:', e.message);
        process.exit(1);
    }
})();