#!/usr/bin/env node
/**
 * Wave v22 real MCP client pin (T1247-VANT-DZS7F).
 *
 * Real Claude Code / Codex-style client config: writes a `.mcp.json` with an
 * `mcpServers.vant` entry (command, args, env), then a real MCP JSON-RPC 2.0
 * stdio client reads that config, launches the configured server command, and
 * performs the real handshake and calls over stdout/stdin lines:
 *
 *   M1  initialize + notifications/initialized + tools/list over a
 *       Claude Code-style .mcp.json (protocol version, serverInfo, tool list)
 *   M2  every exposed tool has a non-empty description and a valid object
 *       inputSchema; the fresh-user tools have explicit required fields and
 *       model-readable descriptions (list/read/write/search/exec)
 *   M3  tools/call list -> read -> write -> read-back -> search -> exec all
 *       answer the MCP content-block shape; exec is a clear policy refusal in
 *       the default rules posture, not a crash or raw protocol error
 *   M4  malformed arguments and missing required fields return clear, typed
 *       refusals (isError=true or JSON-RPC -32602), never a raw TypeError
 *   M5  stdout stays pure newline-delimited JSON-RPC (no banner lines) and the
 *       server exits cleanly when the client closes stdin
 *
 * Local binary note: this VM has no `claude` or `codex` executable, so the
 * client here is a faithful MCP stdio protocol client driven by the real
 * Claude Code-style config file; it is not Claude Code itself.
 *
 * Run: VANT_GATE_STRICT=0 VANT_GATE_QUIET=1 node tests/wave-v22-mcp-client.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-v22-mcp-'));
const WORKDIR = path.join(SCRATCH, 'project');
const MODELS = path.join(WORKDIR, 'models');
const BRAIN_DIR = path.join(MODELS, 'private', 'vant');
const NOTE_SUFFIX = String(process.pid);
const NOTE_NAME = 'wave-v22-client-note-' + NOTE_SUFFIX;
const IDENTITY_TEXT = '# identity\n\nwave-v22 MCP client identity\n';

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        const msg = name + ': ' + ((e && e.message) || e);
        failures.push(msg);
        console.log('  \u2717 ' + msg.split('\n')[0]);
    }
}

function cleanEnv() {
    return {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: WORKDIR,
        TMPDIR: WORKDIR,
        TMP: WORKDIR,
        TEMP: WORKDIR,
        VANT_NODE_PARITY: 'off'
    };
}

function writeFixture() {
    fs.mkdirSync(BRAIN_DIR, { recursive: true });
    fs.writeFileSync(path.join(BRAIN_DIR, 'identity.md'), IDENTITY_TEXT);
    fs.writeFileSync(path.join(MODELS, 'state.json'), JSON.stringify({
        stack: ['vant'],
        currentBrain: 'vant',
        currentBrainType: 'private'
    }));
}

/**
 * Read a Claude Code-style `.mcp.json` and launch the exact configured server
 * command, args and env. This is the real client-config consumption path.
 */
function connectFromClaudeConfig(configPath, cwd) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const server = config && config.mcpServers && config.mcpServers.vant;
    assert(server && typeof server === 'object', '.mcp.json has no mcpServers.vant entry');
    assert.strictEqual(typeof server.command, 'string', '.mcp.json server.command is not a string');
    assert(Array.isArray(server.args), '.mcp.json server.args is not an array');

    const env = Object.assign(cleanEnv(), server.env || {});
    const child = spawn(server.command, server.args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe']
    });

    let buffer = '';
    let stderr = '';
    let exited = null;
    const pending = new Map();
    const notifications = [];
    const protocolErrors = [];

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.on('error', (e) => {
        // A closed child rejects any caller waiting on it; do not crash the
        // harness with an unhandled EPIPE.
        for (const [, p] of pending) {
            clearTimeout(p.timer);
            p.reject(new Error('MCP server stdin error: ' + e.message));
        }
        pending.clear();
    });
    child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, idx).replace(/\r$/, '');
            buffer = buffer.slice(idx + 1);
            if (!line.trim()) continue;
            let msg;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                protocolErrors.push(line);
                continue;
            }
            if (msg && msg.id !== undefined && msg.id !== null && pending.has(String(msg.id))) {
                const p = pending.get(String(msg.id));
                pending.delete(String(msg.id));
                clearTimeout(p.timer);
                p.resolve(msg);
            } else if (msg && msg.id !== undefined && msg.id !== null) {
                protocolErrors.push('unexpected response id ' + JSON.stringify(msg.id) + ': ' + line.slice(0, 200));
            } else {
                notifications.push(msg);
            }
        }
    });
    child.on('exit', (code, signal) => {
        exited = { code, signal };
        for (const [, p] of pending) {
            clearTimeout(p.timer);
            p.reject(new Error('MCP server exited before replying (exit ' + code + '): ' + stderr.slice(-300)));
        }
        pending.clear();
    });

    let nextId = 1;
    function request(method, params) {
        const id = nextId++;
        return new Promise((resolve, reject) => {
            if (exited) {
                reject(new Error('MCP server already exited'));
                return;
            }
            const timer = setTimeout(() => {
                pending.delete(String(id));
                reject(new Error('MCP request timed out: ' + method + ' (stderr: ' + stderr.slice(-300) + ')'));
            }, 30000);
            pending.set(String(id), { resolve, reject, timer });
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
    }
    function notify(method, params) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    }
    function close() {
        return new Promise((resolve) => {
            if (exited) return resolve(exited);
            const timer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
            }, 5000);
            child.once('exit', (code, signal) => {
                clearTimeout(timer);
                resolve({ code, signal });
            });
            try { child.stdin.end(); } catch (e) { /* already closed */ }
        });
    }
    return {
        request,
        notify,
        close,
        child,
        get stderr() { return stderr; },
        notifications,
        protocolErrors
    };
}

function textOf(toolResult) {
    assert(toolResult && Array.isArray(toolResult.content), 'tools/call result has no content array: ' + JSON.stringify(toolResult).slice(0, 300));
    const block = toolResult.content.find((b) => b && b.type === 'text' && typeof b.text === 'string');
    assert(block, 'tools/call result has no text content block: ' + JSON.stringify(toolResult).slice(0, 300));
    return block.text;
}

function jsonOf(toolResult) {
    const text = textOf(toolResult);
    try {
        return JSON.parse(text);
    } catch (e) {
        throw new Error('tools/call text block is not JSON: ' + text.slice(0, 200));
    }
}

(async () => {
    console.log('\nT1247-VANT-DZS7F wave v22 real MCP client pins\n');

    writeFixture();
    const configPath = path.join(WORKDIR, '.mcp.json');
    const config = {
        mcpServers: {
            vant: {
                command: process.execPath,
                args: [path.join(ROOT, 'bin', 'mcp.js'), '--stdio'],
                env: {
                    VANT_TOOL_TIER: 'all',
                    VANT_GATE_STRICT: '0',
                    VANT_GATE_QUIET: '1',
                    VANT_ALLOW_SCRATCH_BRAIN: '1',
                    VANT_BRAIN: 'vant',
                    VANT_NODE_PARITY: 'off'
                }
            }
        }
    };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');

    let client = null;
    let tools = [];
    try {
        client = connectFromClaudeConfig(configPath, WORKDIR);

        let initResp = null;
        await check('M1 Claude Code-style .mcp.json connects; initialize handshake answers serverInfo and capabilities', async () => {
            assert.ok(fs.existsSync(configPath), '.mcp.json was not written');
            initResp = await client.request('initialize', {
                protocolVersion: '2025-06-18',
                capabilities: {},
                clientInfo: { name: 'wave-v22-mcp-client', version: '1.0.0' }
            });
            assert(!initResp.error, 'initialize answered an error: ' + JSON.stringify(initResp).slice(0, 300));
            const r = initResp.result;
            assert.strictEqual(r.protocolVersion, '2025-06-18', 'protocolVersion: ' + JSON.stringify(r.protocolVersion));
            assert.strictEqual(r.serverInfo && r.serverInfo.name, 'vant', 'serverInfo name: ' + JSON.stringify(r.serverInfo));
            assert.strictEqual(r.serverInfo && r.serverInfo.version, PKG_VERSION, 'serverInfo version mismatch');
            assert(r.capabilities && r.capabilities.tools, 'initialize did not advertise tools capability');
            assert(typeof r.instructions === 'string' && /tools\/list/i.test(r.instructions),
                'initialize instructions do not tell the model to call tools/list: ' + JSON.stringify(r.instructions));
            client.notify('notifications/initialized', {});
        });

        await check('M2 tools/list returns complete, valid tool definitions for the fresh-user tool set', async () => {
            const listResp = await client.request('tools/list', {});
            assert(!listResp.error, 'tools/list answered an error: ' + JSON.stringify(listResp).slice(0, 300));
            tools = listResp.result && listResp.result.tools;
            assert(Array.isArray(tools), 'tools/list result.tools is not an array');
            assert(tools.length >= 300, 'exposed all-tier tool count looks too small: ' + tools.length);
            const names = tools.map((t) => t.name);
            assert.strictEqual(new Set(names).size, names.length, 'tools/list contains duplicate names');
            for (const name of ['brain_list', 'brain_read', 'brain_write', 'vant_search', 'vant_search_hybrid', 'vant_shell_exec']) {
                assert(names.includes(name), 'tools/list is missing fresh-user tool ' + name);
            }
            for (const t of tools) {
                assert(typeof t.name === 'string' && t.name.trim(), 'tool with blank name');
                assert(typeof t.description === 'string' && t.description.trim(), t.name + ' has no description');
                const s = t.inputSchema;
                assert(s && typeof s === 'object' && !Array.isArray(s), t.name + ' inputSchema is not an object');
                assert(s.type === 'object', t.name + ' inputSchema root type is not object: ' + JSON.stringify(s.type));
                if (s.properties !== undefined) assert(typeof s.properties === 'object' && !Array.isArray(s.properties),
                    t.name + ' inputSchema.properties is not an object');
                if (s.required !== undefined) {
                    assert(Array.isArray(s.required), t.name + ' required is not an array');
                    for (const r of s.required) assert(s.properties && s.properties[r], t.name + ' requires undeclared field ' + r);
                }
            }
            assert(client.notifications.length === 0, 'server sent an unexpected notification/response: ' + JSON.stringify(client.notifications.slice(0, 2)).slice(0, 300));
        });

        await check('M2b fresh-user descriptions and schemas tell a model what to pass and what comes back', async () => {
            const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
            const listTool = byName.brain_list;
            assert(/List/i.test(listTool.description) && /brains/i.test(listTool.description), 'brain_list description does not say it lists brains: ' + listTool.description);
            assert(listTool.inputSchema.properties && typeof listTool.inputSchema.properties === 'object', 'brain_list schema is not an explicit object schema');

            const readTool = byName.brain_read;
            assert(/Read/i.test(readTool.description) && /active brain/i.test(readTool.description), 'brain_read description is unclear: ' + readTool.description);
            assert.deepStrictEqual(readTool.inputSchema.required, ['name'], 'brain_read required fields: ' + JSON.stringify(readTool.inputSchema.required));
            assert(readTool.inputSchema.properties.name.description, 'brain_read name has no description');

            const writeTool = byName.brain_write;
            assert(/Write or replace a note file/i.test(writeTool.description), 'brain_write description does not lead with note writing: ' + writeTool.description);
            assert(writeTool.description.length < 330, 'brain_write description is too long/confusing for a model: ' + writeTool.description.length);
            assert.deepStrictEqual(writeTool.inputSchema.required, ['name', 'content'], 'brain_write required fields: ' + JSON.stringify(writeTool.inputSchema.required));
            assert(writeTool.inputSchema.properties.name.description && writeTool.inputSchema.properties.content.description, 'brain_write fields lack descriptions');
            assert.strictEqual(writeTool.inputSchema.properties.format.default, 'md', 'brain_write format default is not stated');

            const searchTool = byName.vant_search;
            assert(/Search/i.test(searchTool.description) && /active brain/i.test(searchTool.description) && /results/i.test(searchTool.description),
                'vant_search description does not describe search + results: ' + searchTool.description);
            assert(!/queryBrain/.test(searchTool.description), 'vant_search description still exposes internal queryBrain jargon');
            assert.deepStrictEqual(searchTool.inputSchema.required, ['query'], 'vant_search required fields');
            assert(searchTool.inputSchema.properties.query.description && /default 10/i.test(searchTool.inputSchema.properties.limit.description || ''),
                'vant_search param descriptions are unclear');

            for (const name of ['vant_search_hybrid', 'vant_search_hyde', 'vant_search_multiquery']) {
                const tool = byName[name];
                assert.deepStrictEqual(tool.inputSchema.required, ['query'], name + ' does not require query: ' + JSON.stringify(tool.inputSchema.required));
                assert(tool.inputSchema.properties.query.description, name + ' query has no description');
                assert(tool.description.length > 40, name + ' description is too vague: ' + tool.description);
            }

            const execTool = byName.vant_shell_exec;
            assert.deepStrictEqual(execTool.inputSchema.required, ['cmd'], 'vant_shell_exec does not require cmd: ' + JSON.stringify(execTool.inputSchema.required));
            assert(execTool.inputSchema.properties.cmd.description, 'vant_shell_exec cmd has no description');
            assert(/admin tier/i.test(execTool.description) && /operator rule/i.test(execTool.description) && /sudo/i.test(execTool.description),
                'vant_shell_exec description omits its admin/rule/sudo requirements: ' + execTool.description);
            assert(/rule-blocked/i.test(execTool.description), 'vant_shell_exec description omits the default-policy refusal');
        });

        await check('M3 tools/call list, read, write, read-back and search work through the real stdio client', async () => {
            const listResp = await client.request('tools/call', { name: 'brain_list', arguments: {} });
            assert(!listResp.error, 'brain_list protocol error: ' + JSON.stringify(listResp).slice(0, 300));
            assert(listResp.result && listResp.result.isError !== true, 'brain_list returned isError: ' + JSON.stringify(listResp.result).slice(0, 300));
            const listed = jsonOf(listResp.result);
            assert(Array.isArray(listed.brains) && listed.brains.includes('vant'), 'brain_list output missing vant: ' + JSON.stringify(listed));

            const readResp = await client.request('tools/call', { name: 'brain_read', arguments: { name: 'identity' } });
            assert(!readResp.error, 'brain_read protocol error: ' + JSON.stringify(readResp).slice(0, 300));
            assert(readResp.result && readResp.result.isError !== true, 'brain_read failed: ' + JSON.stringify(readResp.result).slice(0, 300));
            const read = jsonOf(readResp.result);
            assert(typeof read.content === 'string' && read.content.includes('wave-v22 MCP client identity'),
                'brain_read output missing identity content: ' + JSON.stringify(read).slice(0, 300));

            const writeResp = await client.request('tools/call', {
                name: 'brain_write',
                arguments: { name: NOTE_NAME, content: 'MCP client alpha beta', format: 'md' }
            });
            assert(!writeResp.error, 'brain_write protocol error: ' + JSON.stringify(writeResp).slice(0, 300));
            assert(writeResp.result && writeResp.result.isError !== true, 'brain_write failed: ' + JSON.stringify(writeResp.result).slice(0, 300));
            const wrote = jsonOf(writeResp.result);
            assert.strictEqual(wrote.saved, true, 'brain_write did not save: ' + JSON.stringify(wrote));
            assert.strictEqual(wrote.name, NOTE_NAME, 'brain_write name mismatch: ' + JSON.stringify(wrote));
            const notePath = path.join(BRAIN_DIR, NOTE_NAME + '.md');
            assert.ok(fs.existsSync(notePath), 'brain_write did not land in the scratch brain: ' + notePath);
            assert.ok(fs.readFileSync(notePath, 'utf8').includes('MCP client alpha beta'), 'brain_write content missing on disk');
            assert.ok(!fs.existsSync(path.join(ROOT, 'models', 'private', 'vant', NOTE_NAME + '.md')),
                'brain_write leaked into the repo brain');

            const readBackResp = await client.request('tools/call', { name: 'brain_read', arguments: { name: NOTE_NAME } });
            assert(readBackResp.result && readBackResp.result.isError !== true, 'brain_read of written note failed');
            const readBack = jsonOf(readBackResp.result);
            assert(readBack.content.includes('MCP client alpha beta'), 'read-back did not return the written body: ' + JSON.stringify(readBack).slice(0, 200));

            const searchResp = await client.request('tools/call', { name: 'vant_search', arguments: { query: 'alpha', limit: 5 } });
            assert(!searchResp.error, 'vant_search protocol error: ' + JSON.stringify(searchResp).slice(0, 300));
            assert(searchResp.result && searchResp.result.isError !== true, 'vant_search failed: ' + JSON.stringify(searchResp.result).slice(0, 300));
            const search = jsonOf(searchResp.result);
            assert.strictEqual(search.query, 'alpha', 'vant_search query mismatch');
            assert(Array.isArray(search.results), 'vant_search results is not an array');
            assert(search.results.some((row) => row && JSON.stringify(row).includes('MCP client alpha beta')),
                'vant_search did not find the written note: ' + JSON.stringify(search).slice(0, 500));
        });

        await check('M3b tools/call exec returns a clear policy refusal in the default rules posture', async () => {
            const execResp = await client.request('tools/call', { name: 'vant_shell_exec', arguments: { cmd: 'echo wave-v22' } });
            assert(!execResp.error, 'vant_shell_exec answered a protocol error instead of a tool refusal: ' + JSON.stringify(execResp).slice(0, 300));
            const result = execResp.result;
            assert(result && result.isError === true, 'vant_shell_exec refusal did not set isError: ' + JSON.stringify(result).slice(0, 300));
            const body = jsonOf(result);
            assert.strictEqual(body.tool, 'vant_shell_exec', 'exec refusal lost the tool name: ' + JSON.stringify(body));
            assert.strictEqual(body.rule, 'default', 'exec refusal lost the rule id: ' + JSON.stringify(body));
            assert(/Default deny/.test(body.reason || ''), 'exec refusal lost the reason: ' + JSON.stringify(body));
            assert(/rule|default/i.test(body.error || ''), 'exec refusal error is unclear: ' + JSON.stringify(body));
        });

        await check('M4 malformed/missing tool arguments return clear typed refusals', async () => {
            const missingWrite = await client.request('tools/call', { name: 'brain_write', arguments: { name: 'only-name' } });
            assert(!missingWrite.error, 'missing write content became a protocol error');
            assert(missingWrite.result && missingWrite.result.isError === true, 'missing write content was not marked isError');
            const mw = jsonOf(missingWrite.result);
            assert(mw.error === 'MCP_INPUT_INVALID' && Array.isArray(mw.problems) && mw.problems.some((p) => /content/.test(p)),
                'missing write content refusal unclear: ' + JSON.stringify(mw));

            const missingHybrid = await client.request('tools/call', { name: 'vant_search_hybrid', arguments: {} });
            assert(!missingHybrid.error, 'missing hybrid query became a protocol error');
            assert(missingHybrid.result && missingHybrid.result.isError === true, 'missing hybrid query was not marked isError');
            const mh = jsonOf(missingHybrid.result);
            assert(mh.error === 'MCP_INPUT_INVALID' && mh.problems.some((p) => /query/.test(p)),
                'missing hybrid query refusal unclear: ' + JSON.stringify(mh));

            const wrongLimit = await client.request('tools/call', { name: 'vant_search', arguments: { query: 'alpha', limit: 'many' } });
            assert(!wrongLimit.error, 'wrong limit type became a protocol error');
            assert(wrongLimit.result && wrongLimit.result.isError === true, 'wrong limit type was not marked isError');
            const wl = jsonOf(wrongLimit.result);
            assert(wl.error === 'MCP_INPUT_INVALID' && wl.problems.some((p) => /limit.*expected number/i.test(p)),
                'wrong limit type refusal unclear: ' + JSON.stringify(wl));

            const badEnvelope = await client.request('tools/call', { name: 'brain_list', arguments: [] });
            assert(badEnvelope.error && badEnvelope.error.code === -32602 && /arguments must be a JSON object/i.test(badEnvelope.error.message),
                'bad tools/call envelope did not answer -32602 clearly: ' + JSON.stringify(badEnvelope).slice(0, 300));

            const unknown = await client.request('tools/call', { name: 'no_such_wave_v22_tool', arguments: {} });
            assert(!unknown.error, 'unknown tool became a protocol error instead of a tool refusal');
            assert(unknown.result && unknown.result.isError === true, 'unknown tool refusal did not set isError');
            const ub = jsonOf(unknown.result);
            assert(/not found/i.test(ub.error || '') && ub.tool === 'no_such_wave_v22_tool',
                'unknown tool refusal unclear: ' + JSON.stringify(ub));
        });

        await check('M5 stdout stays pure JSON-RPC and stdin close exits the server cleanly', async () => {
            assert.deepStrictEqual(client.protocolErrors, [], 'non-JSON or unexpected line on server stdout: ' + client.protocolErrors.slice(0, 2).join(' | '));
            const exit = await client.close();
            assert.strictEqual(exit.code, 0, 'server exited ' + exit.code + ': ' + client.stderr.slice(-300));
            assert.deepStrictEqual(client.protocolErrors, [], 'server wrote a protocol error before exit: ' + client.protocolErrors.slice(0, 2).join(' | '));
        });
    } finally {
        if (client) {
            try { await client.close(); } catch (e) { /* best effort */ }
        }
        try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    }

    console.log('\n=== T1247-VANT-DZS7F wave v22 MCP client: ' + passed + ' passed, ' + failed + ' failed ===\n');
    if (failed) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
})().catch((e) => {
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (e2) { /* best effort */ }
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
