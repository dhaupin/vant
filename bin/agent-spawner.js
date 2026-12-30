/**
 * Agent Spawner (v0.0.1)
 * 
 * CLI for multi-agent management via MCP or direct library.
 * 
 * Usage:
 *   vant spawn spawn --name Claude --role Assistant
 *   vant spawn list
 *   vant spawn delegate <agentId> <task>
 *   vant spawn kill <agentId>
 *   vant spawn mcp     # Start MCP server
 */

const path = require('path');

// Try MCP first, fall back to direct
let agents = null;
let mcp = null;

async function loadModules() {
    try {
        mcp = require('../lib/mcp');
        console.log('[agent] Using MCP module');
    } catch (e) {
        console.log('[agent] MCP not available, using direct');
    }
    
    try {
        agents = require('../lib/agents');
        console.log('[agent] Using agents module');
    } catch (e) {
        console.error('[agent] No agent module:', e.message);
    }
}

/**
 * Spawn new agent
 */
async function spawnAgent(options = {}) {
    if (!agents) await loadModules();
    if (!agents) throw new Error('No agent module');
    
    const result = await agents.spawn(options);
    console.log(`[spawn]`, result);
    return result;
}

/**
 * List agents
 */
async function listAgents() {
    if (!agents) await loadModules();
    if (!agents) return [];
    
    // agents.list() is async (reloads from storage) - the old sync call
    // logged "Found undefined agents" and crashed iterating a promise.
    const list = await agents.list();
    console.log(`[list] Found ${list.length} agents:`);
    for (const a of list) {
        console.log(`  - ${a.id}: ${a.name} (${a.role}) state=${a.state}`);
    }
    return list;
}

/**
 * Delegate task to agent
 */
async function delegateTask(agentId, task) {
    if (!agents) await loadModules();
    if (!agents) throw new Error('No agent module');
    
    const taskObj = {
        operation: () => task,
        options: {}
    };
    
    const result = await agents.delegate(agentId, taskObj);
    console.log(`[delegate]`, result);
    return result;
}

/**
 * Fork current agent
 */
async function forkAgent(options = {}) {
    if (!agents) await loadModules();
    if (!agents) throw new Error('No agent module');
    
    const result = await agents.fork(options);
    console.log(`[fork]`, result);
    return result;
}

/**
 * Kill agent
 */
async function killAgent(agentId) {
    if (!agents) await loadModules();
    if (!agents) throw new Error('No agent module');
    
    const result = agents.terminate(agentId);
    console.log(`[kill] agent ${agentId}: ${result}`);
    return result;
}

/**
 * Get agent info
 */
async function getAgent(agentId) {
    if (!agents) await loadModules();
    if (!agents) return null;
    
    const agent = agents.get(agentId);
    console.log(`[get]`, agent);
    return agent;
}

/**
 * Start MCP server
 */
async function startMCP(options = {}) {
    const { port = 3100 } = options;
    
    if (!mcp) await loadModules();
    if (!mcp) throw new Error('No MCP module');
    
    console.log(`[mcp] Starting server on port ${port}...`);
    const result = await mcp.start({ port });
    console.log(`[mcp] Server running on port ${result.port}`);
    console.log(`[mcp] Tools: ${mcp.listTools().length}`);
    return result;
}

/**
 * List MCP tools
 */
async function listTools() {
    if (!mcp) await loadModules();
    if (!mcp) throw new Error('No MCP module');
    
    const tools = mcp.listTools();
    console.log(`[tools] ${tools.length} available:`);
    for (const t of tools.slice(0, 10)) {
        console.log(`  - ${t.name}: ${t.description}`);
    }
    if (tools.length > 10) {
        console.log(`  ... and ${tools.length - 10} more`);
    }
    return tools;
}

/**
 * Emit event to agents
 */
async function emitEvent(event, data = {}) {
    if (!agents) await loadModules();
    if (!agents) throw new Error('No agent module');
    
    agents.emit(event, data);
    console.log(`[emit] Sent ${event} to listeners`);
    return { event, data };
}

// CLI
const cmd = process.argv[2];
const opts = process.argv.slice(3);

function usage() {
    console.log(`
Agent Spawner CLI - Multi-agent management

Usage:
  vant spawn spawn --name <name> [--role <role>]    Spawn new agent
  vant spawn list                                   List active agents
  vant spawn delegate <id> <task>                   Delegate task to agent
  vant spawn fork                                   Fork current agent
  vant spawn kill <id>                              Kill agent
  vant spawn get <id>                               Get agent info
  vant spawn mcp [port]                             Start MCP server (default port 3100)
  vant spawn tools                                  List MCP tools
  vant spawn emit <event> [data]                    Emit event

Notes:
  - Agent quota comes from agents.maxAgents config (default 10)
  - Agents share brain context
`);
}

if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help' || opts.includes('--help') || opts.includes('-h')) {
    usage();
    process.exit(0);
}
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const AP_USAGE = 'Usage: vant spawn <spawn [--name N] [--role R]|list|delegate <id> <task>|fork|kill <id>|get <id>|emit <event> [data]|mcp [port]|tools>';
const AP_HINT = 'Run `vant spawn --help` for usage.';
rejectUnknownFlags(opts, ['-h', '--help', '--name', '--role'], AP_USAGE, AP_HINT);
const _posOpts = [];
for (let i = 0; i < opts.length; i++) {
    const a = opts[i];
    if (a === '--name' || a === '--role') {
        const v = opts[++i];
        if (v === undefined || String(v).startsWith('-')) refuseUsage(a + ' needs a value.', AP_USAGE, AP_HINT);
    } else if (String(a).startsWith('-')) {
        refuseUsage('Unknown option: ' + a, AP_USAGE, AP_HINT);
    } else {
        _posOpts.push(a);
    }
}
const KNOWN_COMMANDS = new Set(['spawn', 'list', 'delegate', 'fork', 'kill', 'get', 'mcp', 'tools', 'emit']);
if (!KNOWN_COMMANDS.has(cmd)) {
    refuseUsage('Unknown subcommand: ' + cmd, AP_USAGE, AP_HINT);
}
if (['list', 'fork', 'tools'].includes(cmd) && _posOpts.length > 0) {
    refuseUsage('Unexpected argument: ' + _posOpts[0], AP_USAGE, AP_HINT);
}
if (cmd === 'mcp' && _posOpts.length > 1) refuseUsage('Unexpected argument: ' + _posOpts[1], AP_USAGE, AP_HINT);
if (cmd === 'mcp' && _posOpts[0] !== undefined && (!/^[0-9]+$/.test(String(_posOpts[0])) || Number(_posOpts[0]) < 1 || Number(_posOpts[0]) > 65535)) {
    refuseUsage('Invalid port: ' + _posOpts[0] + ' (expected 1-65535)', AP_USAGE, AP_HINT);
}

(async () => {
    await loadModules();
    
    try {
        switch (cmd) {
            case 'spawn': {
                // Parse args: --name X --role Y
                const options = {};
                for (let i = 0; i < opts.length; i++) {
                    if (opts[i] === '--name' && opts[i + 1]) {
                        options.name = opts[i + 1];
                        i++;
                    } else if (opts[i] === '--role' && opts[i + 1]) {
                        options.role = opts[i + 1];
                        i++;
                    }
                }
                await spawnAgent(options);
                break;
            }
            case 'list': {
                await listAgents();
                break;
            }
            case 'delegate': {
                const agentId = opts[0];
                const task = opts.slice(1).join(' ');
                if (!agentId || !task) refuseUsage('Missing agentId or task.', 'Usage: vant spawn delegate <agentId> <task>', AP_HINT);
                await delegateTask(agentId, task);
                break;
            }
            case 'fork': {
                await forkAgent();
                break;
            }
            case 'kill': {
                const agentId = opts[0];
                if (!agentId) refuseUsage('Missing agentId.', 'Usage: vant spawn kill <agentId>', AP_HINT);
                if (_posOpts.length > 1) refuseUsage('Unexpected argument: ' + _posOpts[1], 'Usage: vant spawn kill <agentId>', AP_HINT);
                await killAgent(agentId);
                break;
            }
            case 'get': {
                const agentId = opts[0];
                if (!agentId) refuseUsage('Missing agentId.', 'Usage: vant spawn get <agentId>', AP_HINT);
                if (_posOpts.length > 1) refuseUsage('Unexpected argument: ' + _posOpts[1], 'Usage: vant spawn get <agentId>', AP_HINT);
                await getAgent(agentId);
                break;
            }
            case 'mcp': {
                const port = parseInt(opts[0]) || 3100;
                await startMCP({ port });
                break;
            }
            case 'tools': {
                await listTools();
                break;
            }
            case 'emit': {
                const event = opts[0];
                const data = opts.slice(1).join(' ');
                if (!event) refuseUsage('Missing event.', 'Usage: vant spawn emit <event> [data]', AP_HINT);
                await emitEvent(event, { message: data });
                break;
            }
            default:
                console.error('Unknown subcommand: ' + cmd);
                usage();
                process.exit(2);
        }
    } catch (e) {
        console.error('[agent] Error:', e.message);
        process.exit(1);
    }
})();