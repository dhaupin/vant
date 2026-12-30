#!/usr/bin/env node
/**
 * Vant Agents CLI — REAL subcommands over lib/agents (prime #106/#107).
 *
 * The pre-88 CLI was a stub: spawn/kill printed "Spawning agent: X" without
 * touching lib/agents, status/info handlers were duplicated (second branch
 * dead), and subcommand-level --help was eaten as the agent name. Every
 * subcommand now runs the real library path, and mutating subcommands
 * (spawn/kill/prune) drain the serialized save chain before exit — the
 * fire-and-forget save used to race process exit and silently lose the
 * mutation (issue #109).
 *
 * CAPABILITIES (prime #108): invoking `spawn`/`kill` IS operator intent, so
 * those subcommands boot the security chain and grant the operator caps
 * in-process (same pattern as `vant org demo`). For grants that PERSIST
 * across processes, run `vant org grant` once — boot now hydrates
 * orgchart.operatorCapabilities in every fresh process.
 *
 * Usage:
 *   vant agents list                        List agents
 *   vant agents spawn <name> [--role r] [--brain b] [--parent id]   Spawn an agent
 *   vant agents kill <id>                   Terminate an agent
 *   vant agents info <id>                   Show one agent record
 *   vant agents status                      Registry status
 *   vant agents prune                       Drop stale idle agents
 *
 * Operational limits: agents.maxAgents (VANT_AGENTS_MAX, default 10) and
 * agents.spawnRateLimit (VANT_AGENTS_SPAWN_RATE, default 10/min).
 */

const args = process.argv.slice(2).filter(a => a !== '-h' && a !== '--help');
const subcmd = args[0] || 'list';

function usage() {
    console.log(`
Vant Agents CLI - real subcommands over lib/agents

Usage:
  vant agents list                              List agents
  vant agents spawn <name> [--role r] [--brain b] [--parent id]   Spawn an agent
  vant agents kill <id>                         Terminate an agent
  vant agents info <id>                         Show one agent record
  vant agents status                            Registry status
  vant agents prune                             Drop stale idle agents

Limits: agents.maxAgents (VANT_AGENTS_MAX, default 10) concurrent agents;
agents.spawnRateLimit (VANT_AGENTS_SPAWN_RATE, default 10/min). Agents share
brain context.

Grants: spawn/kill self-grant caps in-process (operator intent). For a
grant that persists across processes run: vant org grant
`);
}

// Subcommand-level --help (prime #107): previously only args[0] was guarded,
// so `vant agents spawn --help` tried to spawn an agent named "--help".
if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help' || process.argv.includes('--help') || process.argv.includes('-h')) {
    usage();
    process.exit(0);
}

const { refuseUsage } = require('../lib/cli-args');
const AGENTS_USAGE = 'Usage: vant agents <list|spawn <name> [--role r] [--brain b] [--parent id]|kill <id>|info <id>|status|prune>';
const AGENTS_HINT = 'Run `vant agents --help` for usage.';
const KNOWN_AGENT_COMMANDS = new Set(['list', 'ls', 'all', 'status', 'info', 'get', 'show', 'spawn', 'create', 'new', 'kill', 'stop', 'terminate', 'prune']);
if (!KNOWN_AGENT_COMMANDS.has(subcmd)) refuseUsage('Unknown subcommand: ' + subcmd, AGENTS_USAGE, AGENTS_HINT);
const agentRest = args.slice(1);
if (['spawn', 'create', 'new'].includes(subcmd)) {
    const pos = [];
    for (let i = 0; i < agentRest.length; i++) {
        const a = String(agentRest[i]);
        if (a === '--role' || a === '--brain' || a === '--parent') {
            const v = agentRest[i + 1];
            if (v === undefined || v === '' || String(v).startsWith('-')) refuseUsage(a + ' needs a value', AGENTS_USAGE, AGENTS_HINT);
            i++;
        } else if (a.startsWith('-')) {
            refuseUsage('Unknown option: ' + a, AGENTS_USAGE, AGENTS_HINT);
        } else {
            pos.push(a);
        }
    }
    if (pos.length > 1) refuseUsage('Unexpected argument: ' + pos[1], AGENTS_USAGE, AGENTS_HINT);
} else if (['list', 'ls', 'all', 'status', 'prune'].includes(subcmd)) {
    if (agentRest.length) {
        const bad = String(agentRest.find((a) => String(a).startsWith('-')) || agentRest[0]);
        refuseUsage((bad.startsWith('-') ? 'Unknown option: ' : 'Unexpected argument: ') + bad, AGENTS_USAGE, AGENTS_HINT);
    }
} else {
    const badFlag = agentRest.find((a) => String(a).startsWith('-'));
    if (badFlag) refuseUsage('Unknown option: ' + badFlag, AGENTS_USAGE, AGENTS_HINT);
    if (agentRest.length > 1) refuseUsage('Unexpected argument: ' + agentRest[1], AGENTS_USAGE, AGENTS_HINT);
}

function flagValue(name) {
    const i = args.indexOf(name);
    return (i !== -1 && args[i + 1] && !args[i + 1].startsWith('--')) ? args[i + 1] : undefined;
}

// flush()/save verdicts: a refused roster save is {ok:false, reason, aborted}
// (or an older {persisted:false, code} shape); both mean the mutation is
// memory-only and must not print as persisted.
function saveRefused(saved) {
    return !!(saved && typeof saved === 'object' && (saved.ok === false || saved.persisted === false));
}

function saveRefusalReason(saved, fallback) {
    return (saved && typeof saved === 'object' && (saved.reason || saved.code)) || fallback || 'lock unavailable';
}

// (prime #108, option 2) Mutation = operator intent: boot the security chain
// and grant the operator caps in-process, mirroring `vant org demo`.
function grantOperator() {
    require('../lib/boot').init({ taskId: 'agents-cli', scopes: ['read', 'write', 'spawn', 'execute'], debug: false });
    require('../lib/sandbox').defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });
}

async function run() {
    const agents = require('../lib/agents');

    switch (subcmd) {
        case 'list':
        case 'ls':
        case 'all': {
            const list = await agents.list();
            console.log('Active Agents:');
            if (!list || list.length === 0) {
                console.log('  (none)');
            } else {
                for (const a of list) {
                    console.log(`  ${a.id}: ${a.name} (${a.state || 'idle'})` + (a.brain ? ' brain:' + a.brain : '') + (a.workspace ? ' ws:' + a.workspace : ''));
                }
            }
            break;
        }

        case 'status': {
            const s = agents.getStatus();
            const list = await agents.list();
            console.log(JSON.stringify({ ...s, listed: (list || []).length }, null, 2));
            break;
        }

        case 'info':
        case 'get':
        case 'show': {
            const id = args[1];
            if (!id) { console.error('Usage: vant agents info <id>'); process.exit(2); }
            const agent = agents.get(id);
            if (!agent) { console.error('Agent ' + id + ' not found'); process.exit(1); }
            console.log(JSON.stringify(agent, null, 2));
            break;
        }

        case 'spawn':
        case 'create':
        case 'new': {
            const name = args[1];
            if (!name || name.startsWith('--')) { console.error('Usage: vant agents spawn <name> [--role r] [--brain b] [--parent id]'); process.exit(2); }
            const role = flagValue('--role');
            const brain = flagValue('--brain');
            const parent = flagValue('--parent');
            grantOperator();
            const a = await agents.spawn({ name, ...(role ? { role } : {}), ...(brain ? { brain } : {}), ...(parent ? { parent } : {}) });
            if (a && a.error) {
                console.error('✗ Spawn failed:', a.error);
                await agents.flush();
                process.exit(1);
            }
            console.log('✓ Spawned agent:', a.id, '-', a.name, '(role: ' + a.role + (a.brain ? ', brain: ' + a.brain : '') + (a.workspace ? ', workspace: ' + a.workspace : '') + ')');
            // (prime #109) Drain the serialized save chain — the fire-and-
            // forget write used to lose the agent on exit. A refused save
            // must exit 1 instead of claiming persistence.
            const saved = await agents.flush();
            if (saveRefused(saved)) {
                console.error('⚠ Spawned agent:', a.id, '- save REFUSED (' + saveRefusalReason(saved) + '); roster not persisted');
                process.exit(1);
            }
            console.log('  persisted (agents.json); list it with: vant agents list');
            break;
        }

        case 'kill':
        case 'stop':
        case 'terminate': {
            const id = args[1];
            if (!id || id.startsWith('--')) { console.error('Usage: vant agents kill <id>'); process.exit(2); }
            grantOperator();
            const ok = await agents.kill(id);
            const saved = await agents.flush();
            if (!ok) { console.error('✗ Agent ' + id + ' not found'); process.exit(1); }
            // (pass 116) The kill outcome is now honest: a truthy refusal
            // object means the termination is memory-only until a later save;
            // the follow-up flush retries and its verdict is the final state.
            const killRefused = typeof ok === 'object' && ok.persisted === false;
            const flushOk = !!(saved && typeof saved === 'object' && saved.ok === true);
            if (saveRefused(saved) || (killRefused && !flushOk)) {
                console.error('⚠ Terminated agent:', id, '- save REFUSED (' + saveRefusalReason(saved, killRefused ? (ok.reason || ok.code) : null) + '); roster not persisted');
                process.exit(1);
            }
            console.log('✓ Terminated agent:', id, '(persisted)');
            break;
        }

        case 'prune': {
            grantOperator();
            const r = await agents.prune();
            const saved = await agents.flush();
            // (round 15) `await agents.flush()` returns the raw save verdict
            // ({ok:false, reason, aborted} on a refused roster write), while
            // prune() reports {persisted:false, code, reason}; check both and
            // let a successful retry be the final word.
            const pruneRefused = !!(r && typeof r === 'object' && r.persisted === false);
            const flushOk = !!(saved && typeof saved === 'object' && saved.ok === true);
            if (saveRefused(saved) || (pruneRefused && !flushOk)) {
                console.error('⚠ Pruned', r.pruned, 'stale idle agents — save REFUSED (' + saveRefusalReason(saved, pruneRefused ? (r.reason || r.code) : null) + '); roster not persisted');
                process.exit(1);
            }
            console.log('✓ Pruned', r.pruned, 'stale idle agents (persisted)');
            break;
        }

        default:
            usage();
            process.exit(2);
    }
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
