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

// Parse args
const args = process.argv.slice(2);
let mode = 'server';
let port = parseInt(process.env.VANT_MCP_PORT || '3457', 10);
let portFromArg = false;

const USAGE = 'Usage: vant mcp [-h|--help] [-s|--stdio] [-S|--server] [-p|--port <port>]';

function usageRefusal(message) {
    console.error('vant mcp: ' + message);
    console.error(USAGE);
    process.exit(2);
}

// (usability pass) parseInt swallows a typo: `--port banana` used to bind the
// DEFAULT port with no error, so the operator thought the door had moved and
// then debugged a client pointed at a port nothing was listening on. A bad
// value is a usage error (exit 2) that names the flag and the value.
function _parsePort(flag, raw, envName) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        const how = envName
            ? `vant mcp: ${envName}=${JSON.stringify(raw)} is not a port (0-65535)`
            : `vant mcp: ${flag} needs a port number 0-65535 (got no value)`;
        console.error(how);
        console.error(USAGE);
        process.exit(2);
    }
    const text = String(raw).trim();
    const n = Number(text);
    // (leftovers) 0 is legal: it means "bind an ephemeral port", which the smoke
    // batch and the habitat-token e2e both use. Rejecting it was a usage error
    // where the caller asked for the standard test idiom.
    if (!/^[0-9]+$/.test(text) || !Number.isInteger(n) || n < 0 || n > 65535) {
        const how = envName
            ? `vant mcp: ${envName}=${JSON.stringify(raw)} is not a port (0-65535)`
            : `vant mcp: ${flag} needs a port number 0-65535 (got ${JSON.stringify(raw)})`;
        console.error(how);
        console.error(USAGE);
        process.exit(2);
    }
    return n;
}

function printHelp() {
    console.log(`
Vant MCP Server

Usage:
  vant mcp [options]

Options:
  -h, --help     Show this help
  -s, --stdio    Speak MCP JSON-RPC 2.0 on stdio (initialize, tools/list,
                 tools/call; stays open until stdin closes), or read one legacy
                 JSON or YAML request and exit
  -S, --server   Run the HTTP JSON tool door (default)
  -p, --port     Port for server mode (default: 3457); a busy port is a refusal
                 (PORT_IN_USE 409, exit 1): set VANT_MCP_PORT (or --port) to a
                 free port, or run \`vant network port <n>\` to see what holds it

HTTP protocol (default server mode):
  This is the Vant HTTP JSON tool door, NOT MCP JSON-RPC over HTTP.
  POST /mcp and GET /mcp are not endpoints: both return HTTP 404 with
  {"error":"not found","endpoints":["GET /mcp/tools","POST /mcp/exec","GET /mcp/events","GET /health"]}.
  A client must call one of the endpoints below; POST /mcp/exec executes one
  tool with {"tool":"<name>","args":{...}} or {"method":"<name>","params":{...}}
  (method is the tool name, not a JSON-RPC method such as tools/call).
  MCP JSON-RPC is only on the stdio transport (--stdio).

Stdio protocol:
  -s/--stdio accepts either:
    1. the legacy one-shot JSON or YAML request (method = exposed tool name), or
    2. a standard MCP stdio client: newline-delimited JSON-RPC 2.0 with
       initialize, notifications/initialized, tools/list and tools/call.
  A Claude Code-style .mcp.json entry for an installed package looks like:
    {"mcpServers":{"vant":{"command":"node","args":["node_modules/vant-os/bin/mcp.js","--stdio"],"env":{"VANT_TOOL_TIER":"extended"}}}}
  From a source checkout, use the checkout form instead:
    {"mcpServers":{"vant":{"command":"node","args":["bin/mcp.js","--stdio"],"env":{"VANT_TOOL_TIER":"extended"}}}}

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
  POST /mcp/exec    Execute one tool ({tool, args} or {method, params}; method = tool name)
  GET  /mcp/events  Server-sent events (SSE) stream (alias: GET /events)
  GET  /health      Liveness check

Related:
  vant headless   Boot the combined pod (MCP door plus the REST sidecar:
                  /health, POST /call, the registered routes)
  Docs:           docs/runtime/mcp.md
`);
}

// Help wins over every other argument, including a bad env port.
if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    printHelp();
    process.exit(0);
}

for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-s' || a === '--stdio') mode = 'stdio';
    else if (a === '-S' || a === '--server') mode = 'server';
    else if (a === '-p' || a === '--port') {
        const raw = args[++i];
        port = _parsePort('-p/--port', raw);
        portFromArg = true;
    } else if (String(a).startsWith('--port=')) {
        port = _parsePort('--port', String(a).slice('--port='.length));
        portFromArg = true;
    } else if (String(a).startsWith('-')) {
        usageRefusal('Unknown option: ' + a);
    } else {
        usageRefusal('Unexpected argument: ' + a);
    }
}

if (!portFromArg && process.env.VANT_MCP_PORT !== undefined && process.env.VANT_MCP_PORT !== '') {
    port = _parsePort('-p/--port', process.env.VANT_MCP_PORT, 'VANT_MCP_PORT');
}

// A door on a throwaway brain has a throwaway identity: refuse unless the
// caller is a test harness (VANT_ALLOW_SCRATCH_BRAIN) or opts out explicitly.
function assertDoorBrain() {
    try {
        require('../lib/brain').assertServiceBrain('the MCP door');
    } catch (e) {
        if (e && e.code === 'E_BRAIN_SCRATCH') {
            console.error(e.message);
            process.exit(3);
        }
        throw e;
    }
}

/**
 * (vant#633) The stdio lane read its request with `JSON.parse`, so it inherited
 * the argument gate inside `_executeTool` but never the duplicate-key scan: a
 * `{"a":1,"a":2}` body was collapsed by the parser before any gate saw it.
 * A JSON body now goes through the SAME text gate the HTTP door uses (size,
 * duplicate keys, depth, per-string caps). A YAML body goes through
 * format.parse instead; the duplicate-key text gate is JSON-only.
 */
function makeRequestParser(toolPayload, format) {
    return function parseRequest(text) {
        const first = String(text || '').trimStart()[0];
        if (first === '{' || first === '[') {
            return toolPayload.parse(text, { where: 'the MCP stdio request' });
        }
        const parsed = format.parse(text, { validate: false });
        return parsed.data || JSON.parse(text);
    };
}

if (mode === 'stdio') {
    // STDIO mode. Stdout is the JSON-RPC wire: keep the one raw writer for
    // responses and route every other stdout write (handler console.log,
    // library banners from the tool registry load) to stderr so a chatty tool
    // or module cannot corrupt the client's framing. The hijack is installed
    // BEFORE lib/mcp is required for that reason.
    const rawStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = function (...writeArgs) { return process.stderr.write(...writeArgs); };
    const reply = (obj) => rawStdoutWrite(JSON.stringify(obj) + '\n');

    assertDoorBrain();
    const mcp = require('../lib/mcp');
    const errors = require('../lib/error');
    const format = require('../lib/format');
    const toolPayload = require('../lib/tool-payload');
    const parseRequest = makeRequestParser(toolPayload, format);
    const VERSION = String(require('../package.json').version);
    const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];
    const DEFAULT_PROTOCOL = SUPPORTED_PROTOCOLS[0];
    const SERVER_INSTRUCTIONS = [
        'Vant is a memory-first agent OS exposed through MCP tools.',
        'Call tools/list to see the tools exposed by this server.',
        'The default core tier exposes read/list/status tools such as brain_list and brain_read.',
        'Write/search tools (brain_write, vant_search) need the extended tier; shell exec (vant_shell_exec) needs admin tier, an operator rule allowing shell execution, and a sudo exec grant.',
        'Use tools/call with {name, arguments}; returned refusals set isError=true and carry a JSON body with error, code/reason, and the tool name.'
    ].join(' ');

    // Wrap an execute() result in the MCP tools/call result shape. The text
    // block is pretty JSON so a model can read or parse the same payload.
    function mcpToolResult(result) {
        const isObject = result !== null && typeof result === 'object';
        const text = typeof result === 'string'
            ? result
            : JSON.stringify(result === undefined ? null : result, null, 2);
        const out = { content: [{ type: 'text', text }] };
        if (isObject && result.isError === true) out.isError = true;
        return out;
    }

    function rpcError(id, code, message, extra) {
        const error = { code, message, isError: true };
        if (extra && typeof extra === 'object') Object.assign(error, extra);
        reply({ jsonrpc: '2.0', error, id: id === undefined ? null : id });
    }

    async function handleInitialize(params, id) {
        const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL;
        reply({
            jsonrpc: '2.0',
            result: {
                protocolVersion,
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'vant', version: VERSION },
                instructions: SERVER_INSTRUCTIONS
            },
            id: id === undefined ? null : id
        });
    }

    async function handleToolsList(id) {
        reply({ jsonrpc: '2.0', result: { tools: mcp.listTools({ door: true }) }, id: id === undefined ? null : id });
    }

    async function handleToolsCall(params, id) {
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
            rpcError(id, -32602, 'Invalid params: tools/call params must be an object with a string name and an object arguments field');
            return;
        }
        if (typeof params.name !== 'string' || !params.name.trim()) {
            rpcError(id, -32602, 'Invalid params: tools/call requires a non-empty string name');
            return;
        }
        if (params.arguments !== undefined && (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
            rpcError(id, -32602, 'Invalid params: tools/call arguments must be a JSON object when present');
            return;
        }
        const toolName = params.name;
        const toolArgs = params.arguments === undefined ? {} : params.arguments;
        if (typeof mcp.isToolExposed === 'function' && !mcp.isToolExposed(toolName)) {
            reply({
                jsonrpc: '2.0',
                result: mcpToolResult({ error: 'not found', tool: toolName, isError: true }),
                id: id === undefined ? null : id
            });
            return;
        }
        let result;
        try {
            result = await mcp.execute(toolName, toolArgs);
        } catch (e) {
            const status = errors.httpStatusFor(e);
            const code = e && typeof e.code === 'string' ? e.code : null;
            const message = status >= 400 && status < 500
                ? errors.doorMessageFor(code, status)
                : 'Internal error';
            result = {
                error: message,
                ...(code ? { code } : {}),
                ...(status >= 400 && status < 500 ? { status } : {}),
                isError: true
            };
        }
        reply({ jsonrpc: '2.0', result: mcpToolResult(result), id: id === undefined ? null : id });
    }

    // Shared by the legacy direct-tool dispatch and the one-shot path. Every
    // request is handled sequentially so a client's initialize -> list -> call
    // ordering is preserved and two writes never race in one stdio session.
    async function handleRequest(text) {
        let request;
        let id;
        try {
            request = parseRequest(text);
            if (!request || typeof request !== 'object' || Array.isArray(request)) {
                reply({
                    jsonrpc: '2.0',
                    error: { code: -32600, message: 'Invalid Request: body must be a JSON object', isError: true },
                    id: null
                });
                return;
            }
            const method = request.method;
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

            const params = request.params === undefined ? {} : request.params;

            // Standard MCP stdio methods. Notifications get no response per
            // JSON-RPC 2.0 / MCP; incoming requests without an id on legacy
            // direct tool calls still answer with id=null to keep the old
            // one-shot contract.
            if (String(method).startsWith('notifications/')) {
                return;
            }
            if (method === 'initialize') {
                await handleInitialize(params, id);
                return;
            }
            if (method === 'ping') {
                reply({ jsonrpc: '2.0', result: {}, id: idOut });
                return;
            }
            if (method === 'tools/list') {
                await handleToolsList(id);
                return;
            }
            if (method === 'tools/call') {
                await handleToolsCall(params, id);
                return;
            }

            // Legacy direct tool-name dispatch: `method` is an exposed tool
            // name. Preserve the existing shapes the HTTP/stdio pins check.
            const tools = mcp.methods;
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
            const idOut = (request && request.id !== undefined) ? request.id : null;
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
    }

    // Stream newline-delimited JSON-RPC requests (the real MCP stdio framing)
    // while keeping the legacy one-shot YAML/JSON path: when the first
    // non-whitespace byte is not `{` or `[`, accumulate until stdin ends and
    // parse once (YAML or a JSON scalar), exactly as the one-shot lane did.
    let buffer = '';
    let jsonLines = null;
    let queue = Promise.resolve();
    function enqueue(text) {
        queue = queue.then(() => handleRequest(text)).catch(() => { /* handleRequest owns replies */ });
    }
    function drainJsonLines() {
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, idx).replace(/\r$/, '');
            buffer = buffer.slice(idx + 1);
            if (line.trim()) enqueue(line);
        }
    }
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
        buffer += chunk;
        if (jsonLines === null) {
            const trimmed = buffer.trimStart();
            if (!trimmed) return;
            jsonLines = trimmed[0] === '{' || trimmed[0] === '[';
        }
        if (jsonLines) drainJsonLines();
    });
    process.stdin.on('end', () => {
        if (jsonLines === null) {
            const trimmed = buffer.trimStart();
            jsonLines = trimmed[0] === '{' || trimmed[0] === '[';
        }
        if (jsonLines) {
            for (const line of buffer.replace(/\r/g, '').split('\n')) {
                if (line.trim()) enqueue(line);
            }
        } else if (buffer.trim()) {
            enqueue(buffer);
        }
        buffer = '';
    });
} else {
    // Server mode - pass port to mcp.start()
    assertDoorBrain();
    const mcp = require('../lib/mcp');
    // (leftovers) `-p 0` is the ephemeral-port idiom (the smoke batch and the
    // habitat-token e2e both bind one), so 0 must reach mcp.start() rather
    // than being read as "no port".
    const options = port !== undefined ? { port } : {};
    mcp.start(options).then(({ port }) => {
        console.log(`[MCP] Server running on port ${port}`);
        console.log(`[MCP] Tools: ${mcp.listTools().length} available`);
    }).catch(err => {
        // (T1281-VANT-X80ZQ) A taken port is the one start failure an operator can fix in
        // one step, and the raw `listen EADDRINUSE` named neither the knob nor
        // a way to find the holder. The typed refusal names all three.
        const portGuard = require('../lib/port-guard');
        if (portGuard.isBindError(err)) {
            const port = options.port !== undefined ? options.port : (require('../lib/config').mcpPort() || 3457);
            const typed = portGuard.refusal('mcp', port, err, require('../lib/config').mcpBindAddress() || '127.0.0.1');
            console.error('[PORT_IN_USE 409] ' + typed.message);
            process.exit(1);
        }
        console.error('[MCP] Failed to start:', err.message);
        process.exit(1);
    });
}
