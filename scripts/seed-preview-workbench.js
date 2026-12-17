#!/usr/bin/env node
/**
 * seed-preview-workbench.js — repeatable Workbench preview fixture seed.
 *
 * Uses real pod tools only (agent_list, agent_spawn, work_assign,
 * vant_audit_list) so the Workbench shows real agents and work:assigned rows.
 * Safe to run more than once: agents are reused by name, and a sample task is
 * skipped when a work:assigned audit row already carries the same text.
 *
 * Usage:
 *   node scripts/seed-preview-workbench.js \
 *     --origin http://127.0.0.2:5467 --token-file /tmp/seat-token
 *
 * Or with environment:
 *   VANT_SEED_ORIGIN=http://127.0.0.2:5467 VANT_SEED_TOKEN=... \
 *     npm run preview:seed:workbench
 *
 * Never prints the token. Fails with a clear error when the pod refuses a
 * tool or cannot be reached; it does not invent fixture state.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_ORIGIN = 'http://127.0.0.2:5467';

const SAMPLE_AGENTS = [
  { name: 'atlas', role: 'reviewer' },
  { name: 'nova', role: 'builder' },
];

const SAMPLE_TASKS = [
  {
    task: 'Preview workbench task: review the changed brain files',
    agentName: 'atlas',
  },
  {
    task: 'Preview workbench task: build the next dashboard change',
    agentName: 'nova',
  },
];

function usage() {
  return [
    'Usage: node scripts/seed-preview-workbench.js [options]',
    '',
    'Options:',
    '  --origin <url>        Pod door origin (default: VANT_SEED_ORIGIN or http://127.0.0.2:5467)',
    '  --token <token>       Guest or operator seat token (prefer --token-file or env)',
    '  --token-file <path>   File holding the token (default: VANT_SEED_TOKEN_FILE)',
    '  -h, --help            Show this help',
    '',
    'Environment: VANT_SEED_ORIGIN, VANT_SEED_TOKEN, VANT_SEED_TOKEN_FILE',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {
    origin: process.env.VANT_SEED_ORIGIN || DEFAULT_ORIGIN,
    token: process.env.VANT_SEED_TOKEN || '',
    tokenFile: process.env.VANT_SEED_TOKEN_FILE || '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--origin' || arg === '--token' || arg === '--token-file') {
      const next = argv[i + 1];
      if (!next) throw new Error(`${arg} needs a value`);
      if (arg === '--origin') opts.origin = next;
      else if (arg === '--token') opts.token = next;
      else opts.tokenFile = next;
      i += 1;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function resolveToken(opts) {
  if (opts.token) return opts.token.trim();
  if (opts.tokenFile) {
    const file = path.resolve(process.cwd(), opts.tokenFile);
    if (!fs.existsSync(file)) throw new Error(`token file not found: ${file}`);
    const token = fs.readFileSync(file, 'utf8').trim();
    if (!token) throw new Error(`token file is empty: ${file}`);
    return token;
  }
  return '';
}

function headersFor(token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function callTool(origin, token, tool, args = {}) {
  let res;
  try {
    res = await fetch(`${origin.replace(/\/+$/, '')}/mcp/exec`, {
      method: 'POST',
      headers: headersFor(token),
      body: JSON.stringify({ tool, args }),
    });
  } catch (error) {
    throw new Error(`cannot reach the pod at ${origin}: ${error.message}`);
  }
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const code = body && typeof body.code === 'string' ? `${body.code}: ` : '';
    const detail = body && (body.error || body.message) ? body.error || body.message : text.slice(0, 200);
    throw new Error(`${tool} refused (HTTP ${res.status}) ${code}${detail}`);
  }
  if (body && body.error) {
    const err = body.error;
    const code = err && typeof err === 'object' && typeof err.code === 'string' ? `${err.code}: ` : '';
    const message = err && typeof err === 'object' && err.message ? err.message : String(err);
    throw new Error(`${tool} refused: ${code}${message}`);
  }
  const result = body && typeof body === 'object' && 'result' in body ? body.result : body;
  if (result && typeof result === 'object') {
    const refused = result.ok === false || result.isError === true ||
      (typeof result.error === 'string' && result.error.trim().length > 0);
    if (refused) {
      const code = typeof result.code === 'string' ? `${result.code}: ` : '';
      const message = typeof result.error === 'string' && result.error.trim()
        ? result.error
        : 'the tool refused this call';
      throw new Error(`${tool} refused: ${code}${message}`);
    }
  }
  return result;
}

function rosterOf(result) {
  if (Array.isArray(result)) return result;
  if (result && typeof result === 'object' && Array.isArray(result.agents)) return result.agents;
  return [];
}

function agentIdOf(agent) {
  if (!agent || typeof agent !== 'object') return null;
  if (typeof agent.id === 'string') return agent.id;
  if (typeof agent.agentId === 'string') return agent.agentId;
  if (agent.agent && typeof agent.agent === 'object' && typeof agent.agent.id === 'string') return agent.agent.id;
  return null;
}

function agentNameOf(agent) {
  return agent && typeof agent.name === 'string' ? agent.name : '';
}

function assignedTasksOf(audit) {
  const entries = audit && typeof audit === 'object' && Array.isArray(audit.entries) ? audit.entries : [];
  const tasks = new Set();
  for (const entry of entries) {
    if (!entry || entry.action !== 'work:assigned') continue;
    const data = entry.data && typeof entry.data === 'object' ? entry.data : null;
    if (data && typeof data.task === 'string' && data.task.trim()) tasks.add(data.task.trim());
  }
  return tasks;
}

async function seed({ origin, token }) {
  const report = { origin, agents: [], tasks: [], skippedTasks: [] };

  const rosterResult = await callTool(origin, token, 'agent_list', {});
  const agents = rosterOf(rosterResult);
  const byName = new Map();
  for (const agent of agents) {
    const name = agentNameOf(agent);
    const id = agentIdOf(agent);
    if (name && id) byName.set(name, id);
  }

  for (const sample of SAMPLE_AGENTS) {
    const existingId = byName.get(sample.name);
    if (existingId) {
      report.agents.push({ name: sample.name, id: existingId, action: 'reused' });
      continue;
    }
    const spawned = await callTool(origin, token, 'agent_spawn', {
      name: sample.name,
      role: sample.role,
    });
    const id = agentIdOf(spawned);
    if (!id) throw new Error(`agent_spawn returned no agent id for ${sample.name}`);
    byName.set(sample.name, id);
    report.agents.push({ name: sample.name, id, action: 'spawned' });
  }

  const audit = await callTool(origin, token, 'vant_audit_list', { limit: 200 });
  const existingTasks = assignedTasksOf(audit);

  for (const sample of SAMPLE_TASKS) {
    if (existingTasks.has(sample.task)) {
      report.skippedTasks.push(sample.task);
      continue;
    }
    const agentId = byName.get(sample.agentName);
    if (!agentId) throw new Error(`missing seeded agent ${sample.agentName}`);
    const assigned = await callTool(origin, token, 'work_assign', {
      task: sample.task,
      agentId,
    });
    report.tasks.push({
      task: sample.task,
      agentName: sample.agentName,
      agentId,
      workId: assigned && typeof assigned.workId === 'string' ? assigned.workId : null,
    });
    existingTasks.add(sample.task);
  }

  return report;
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(`seed-preview-workbench: ${error.message}`);
    console.error(usage());
    return 1;
  }
  if (opts.help) {
    console.log(usage());
    return 0;
  }
  let token;
  try {
    token = resolveToken(opts);
  } catch (error) {
    console.error(`seed-preview-workbench: ${error.message}`);
    return 1;
  }
  try {
    const report = await seed({ origin: opts.origin, token });
    console.log('seed-preview-workbench: done');
    for (const agent of report.agents) {
      console.log(`  agent ${agent.name} (${agent.id}) — ${agent.action}`);
    }
    for (const task of report.tasks) {
      console.log(`  assigned ${task.workId ?? 'work'} to ${task.agentName}: ${task.task}`);
    }
    for (const task of report.skippedTasks) {
      console.log(`  already assigned: ${task}`);
    }
    return 0;
  } catch (error) {
    console.error(`seed-preview-workbench: ${error.message}`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

module.exports = { parseArgs, resolveToken, rosterOf, assignedTasksOf, seed, main };
