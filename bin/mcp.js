#!/usr/bin/env node
/**
 * Vant MCP Server
 *
 * CLI entry point - delegates to lib/mcp.js
 * Format: JSON request via the tool-payload text gate; YAML via format.js
 *
 * Usage:
 *   vant mcp -h|--help
 *   vant mcp -s|--stdio
 *   vant mcp -S|--server [-p|--port <port>]
 */

// lib/mcp and lib/format are required after the --help exit below: loading
// lib/mcp builds the whole tool registry (99 modules), which -h never uses.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// Parse args
const args = process.argv.slice(2);
let mode = 'server';
let port = parseInt(process.env.VANT_MCP_PORT || '3457');
let help = false;

// (usability pass) parseInt swallows a typo: `--port banana` used to bind the
// DEFAULT port with no error, so the operator thought the door had moved and
// then debugged a client pointed at a port nothing was listening on. A bad
// value is a usage error (exit 2) that names the flag and the value.
function _parsePort(flag, raw, envName) {
    const n = Number(raw);
    // (leftovers) 0 is legal: it means "bind an ephemeral port", which the smoke
    // batch and the habitat-token e2e both use. Rejecting it was a usage error
    // where the caller asked for the standard test idiom.
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
        const how = envName
            ? `vant mcp: ${envName}=${JSON.stringify(raw)} is not a port (0-65535)`
            : `vant mcp: ${flag} needs a port number 0-65535 (got ${raw === undefined ? 'no value' : JSON.stringify(raw)})`;
        console.error(how);
        process.exit(2);
    }
    return n;
}
if (process.env.VANT_MCP_PORT !== undefined && process.env.VANT_MCP_PORT !== '') {
    port = _parsePort('-p/--port', process.env.VANT_MCP_PORT, 'VANT_MCP_PORT');
}

for (let i = 0; i < args.length; i++) {
    if (args[i] === '-h' || args[i] === '--help') help = true;
    else if (args[i] === '-s' || args[i] === '--stdio') mode = 'stdio';
    else if (args[i] === '-S' || args[i] === '--server') mode = 'server';
    else if (args[i] === '-p' || args[i] === '--port') port = _parsePort('-p/--port', args[++i]);
}

if (help) {
    console.log(`
Vant MCP Server

Usage:
  vant mcp [options]

Options:
  -h, --help     Show this help
  -s, --stdio    Read one JSON or YAML request from stdin, write one response, exit
  -S, --server   Run as HTTP server (default)
  -p, --port     Port for server mode (default: 3457)

Environment:
  VANT_MCP_PORT            Port (default: 3457)
  VANT_MCP_BIND            Bind address (default: 127.0.0.1)
  VANT_MCP_REQUIRE_KEY     Require a credential (default: false)
  VANT_AUTH_KEY            Canonical shared key; VANT_API_KEY and VANT_MCP_API_KEY
                           are deprecated aliases
  VANT_KEYCHAIN            Set to 1 or true to read the auth key from the OS
                           keychain after VANT_AUTH_KEY
  VANT_MCP_RATE_LIMIT      Requests per 30s window per client (default: 240; 0 disables)
  VANT_MCP_TRUST_PROXY     Set to 1/true/yes/on to trust the first X-Forwarded-For
                           hop for the limiter
  VANT_MCP_SERVE_WEB       Frontend directory with dist/index.html to serve at /
  VANT_TOOL_TIER           Exposed tier: core (default), extended, or all
  GITHUB_TOKEN             GitHub auth for sync

Authentication:
  When mcp.requireKey / VANT_MCP_REQUIRE_KEY is true, POST /mcp/exec and
  GET /mcp/events require a credential. GET /mcp/tools, GET /tools, and
  GET /health stay readable.
  Send a shared key as X-API-Key: <key> or Authorization: Bearer <key>.
  A habitat token, guest token, or operator seat token also satisfies the door.

  Set key in config:
    vant config set mcp.requireKey true
    vant config set mcp.apiKey "your-secret-key"

  Or environment:
    export VANT_AUTH_KEY=your-secret-key
    export VANT_MCP_REQUIRE_KEY=true

Endpoints (server mode):
  GET  /mcp/tools   List the exposed tools with input schemas
  GET  /tools       Legacy alias; returns the tool array directly
  POST /mcp/exec    Execute one tool ({tool, args} or {method, params})
  GET  /mcp/events  Server-sent events stream (alias: /events)
  GET  /health      Liveness check

Related:
  vant headless   Boot the combined pod (MCP door plus health-only REST)
  Docs:           docs/runtime/mcp.md
`);
    process.exit(0);
}

// A door on a throwaway brain has a throwaway identity: refuse unless the
// caller is a test harness (VANT_ALLOW_SCRATCH_BRAIN) or opts out explicitly.
try {
    require('../lib/brain').assertServiceBrain('the MCP door');
} catch (e) {
    if (e && e.code === 'E_BRAIN_SCRATCH') {
        console.error(e.message);
        process.exit(3);
    }
    throw e;
}

const mcp = require('../lib/mcp');
const errors = require('../lib/error');
const format = require('../lib/format');
const toolPayload = require('../lib/tool-payload');

/**
 * (vant#633) The stdio lane read its request with `JSON.parse`, so it inherited
 * the argument gate inside `_executeTool` but never the duplicate-key scan: a
 * `{"a":1,"a":2}` body was collapsed by the parser before any gate saw it.
 * A JSON body now goes through the SAME text gate the HTTP door uses (size,
 * duplicate keys, depth, per-string caps). A YAML body goes through
 * format.parse instead; the duplicate-key text gate is JSON-only.
 */
function parseRequest(text) {
    const first = String(text || '').trimStart()[0];
    if (first === '{' || first === '[') {
        return toolPayload.parse(text, { where: 'the MCP stdio request' });
    }
    const parsed = format.parse(text, { validate: false });
    return parsed.data || JSON.parse(text);
}

if (mode === 'stdio') {
    // STDIO mode - read JSON/YAML from stdin, write to stdout.
    // Stdout is the JSON-RPC wire: keep the one raw writer for responses and
    // route every other stdout write (handler console.log, library banners)
    // to stderr so a chatty tool cannot corrupt the client's framing.
    const rawStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = function (...args) { return process.stderr.write(...args); };
    const reply = (obj) => rawStdoutWrite(JSON.stringify(obj) + '\n');
    let buffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => buffer += chunk);
    process.stdin.on('end', async () => {
        // Hoisted so the error reply below can echo it: JSON-RPC 2.0 says
        // the error response carries the request's id whenever it could be
        // read (null only for parse errors / invalid requests).
        let id;
        try {
            // Use format.js for flexible parsing (yaml/json); a JSON body is
            // graded by the tool-payload text gate first (#633).
            const request = parseRequest(buffer);
            if (!request || typeof request !== 'object' || Array.isArray(request)) {
                reply({
                    jsonrpc: '2.0',
                    error: { code: -32600, message: 'Invalid Request: body must be a JSON object', isError: true },
                    id: null
                });
                return;
            }
            const { method, params = {} } = request;
            id = request.id;
            const idOut = id === undefined ? null : id;
            if (typeof method !== 'string' || !method.trim()) {
                reply({
                    jsonrpc: '2.0',
                    error: { code: -32600, message: 'Invalid Request: method must be a non-empty string', isError: true },
                    id: idOut
                });
                return;
            }

            const tools = mcp.methods;
            // Method names in tools map have prefixes (brain_, context_, etc.)
            // Don't strip prefixes - use method name as-is
            if (!tools.has(method)) {
                // (round 116) the unknown-method refusal carries isError: true like every
                // other returned refusal (round 115). The JSON-RPC error shape stays:
                // -32601, the same message and the same id.
                reply({ jsonrpc: '2.0', error: { code: -32601, message: 'Method not found: ' + method, isError: true }, id });
                return;
            }

            // (vant#684) The stdio lane is an external face, so it answers the
            // exposed surface only. A hidden tool gets EXACTLY the unknown
            // answer - no forbidden/unknown split (no existence oracle).
            if (typeof mcp.isToolExposed === 'function' && !mcp.isToolExposed(method)) {
                // (round 116) the hidden-tool answer is a returned refusal, so it carries
                // isError: true. The body is still EXACTLY the unknown answer (vant#684):
                // error: 'not found' and the tool name, no forbidden/unknown split.
                reply({ jsonrpc: '2.0', result: { error: 'not found', tool: method, isError: true }, id });
                return;
            }

            // Dispatch through the ONE validated executor (rules gate ->
            // declared inputSchema -> security chain -> handler), exactly
            // like the HTTP door. Calling tool.handler(params) directly
            // here skipped all three: a rules-denied tool (cron_run) ran,
            // and a brain_read with no name reached the handler.
            const result = await mcp.execute(method, params);
            reply({ jsonrpc: '2.0', result, id });
        } catch (e) {
            // (round 116) A refused payload is a JSON-RPC parse error (-32700),
            // the same answer the HTTP door gives; the typed code rides `reason`.
            const idOut = id === undefined ? null : id;
            const refusal = e && typeof e.code === 'string' && e.code.indexOf('E_TOOL_PAYLOAD_') === 0;
            if (refusal) {
                reply({ jsonrpc: '2.0', error: { code: -32700, message: e.message, reason: e.code, isError: true }, id: idOut });
                return;
            }
            // (round 119) Any OTHER thrown error is classified by the ONE status
            // table, like the HTTP doors. A classified 4xx refusal answers
            // JSON-RPC -32000 (the implementation-defined server error range)
            // with the typed code as `reason`, the status in `data` and
            // isError: true; a message from the catalogue, never raw internals.
            // A 5xx/unclassified fault answers -32603 with a generic message and
            // NO code (the raw detail stays off the stdio wire).
            const status = errors.httpStatusFor(e);
            const code = e && typeof e.code === 'string' ? e.code : null;
            if (status >= 400 && status < 500) {
                const error = {
                    code: -32000,
                    message: errors.doorMessageFor(code, status),
                    data: { code, status },
                    isError: true
                };
                if (code) error.reason = code;
                reply({ jsonrpc: '2.0', error, id: idOut });
                return;
            }
            reply({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: idOut });
        }
    });
} else {
    // Server mode - pass port to mcp.start()
    // (leftovers) `-p 0` is the ephemeral-port idiom (the smoke batch and the
    // habitat-token e2e both bind one), so 0 must reach mcp.start() rather
    // than being read as "no port".
    const options = port !== undefined ? { port } : {};
    mcp.start(options).then(({ port }) => {
        console.log(`[MCP] Server running on port ${port}`);
        console.log(`[MCP] Tools: ${mcp.listTools().length} available`);
    }).catch(err => {
        console.error('[MCP] Failed to start:', err.message);
        process.exit(1);
    });
}
