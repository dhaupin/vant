---
version: 0.8.6
permalink: /runtime/mcp
layout: default
title: MCP Server
description: The Vant MCP door - HTTP JSON endpoints, MCP stdio transport, tool tiers, authentication, and the security chain.
nav_order: 33
---
# MCP Server

Vant exposes its tool registry through an HTTP JSON door on port 3457 and an MCP stdio transport. The door lists the exposed tools, runs one tool per request, and applies authentication, tool tiers, and the shared security pipeline. `vant mcp --stdio` speaks MCP over newline-delimited JSON-RPC (`initialize`, `tools/list`, `tools/call`) for Claude Code, Codex, and other MCP clients, and still accepts a legacy one-shot JSON or YAML request.

## Quick Start

```bash
# Start the HTTP door (default port 3457)
vant mcp

# Or run the bin directly
node bin/mcp.js --server

# Check health and list the exposed tools
curl -s http://127.0.0.1:3457/health
curl -s http://127.0.0.1:3457/mcp/tools
```

The default port is **3457** and the default bind address is `127.0.0.1`.

A port that is already taken is a refusal, not a fallback: `vant mcp` and `vant headless` never kill the holder and never hop to another port. They exit 1 with one typed line (`[PORT_IN_USE 409]`) that names the port, the knob that moves it (`VANT_MCP_PORT` for the door, `VANT_SERVER_PORT` for the REST listener) and `vant network port <n>` - the command that shows what holds it (it binds, and on Linux names the holder pid from `ss`).

That is the whole line, so the refusal is recognisable when it is met:

```text
[PORT_IN_USE 409] port 4599 (MCP door on 127.0.0.1) is already in use: set VANT_MCP_PORT (or --port) to a free port, or run `vant network port 4599` to see what holds it. Nothing was killed and nothing moved.
```

## HTTP Endpoints

| Method | Path | What it does |
|--------|------|--------------|
| GET | `/mcp/tools` | List the exposed tools with their input schemas and `guestClass` |
| GET | `/tools` | Legacy alias. Returns the same tool array without the `{ tools }` wrapper |
| POST | `/mcp/exec` | Execute one tool |
| GET | `/mcp/events` | Server-sent event stream (alias: `/events`) |
| GET | `/health` | Liveness check with `face`, `version`, `status`, and `timestamp` |

`GET /mcp` and `POST /mcp` are not endpoints: both answer HTTP 404 with `{"error":"not found","endpoints":["GET /mcp/tools","POST /mcp/exec","GET /mcp/events","GET /health"]}`. This HTTP door is a Vant JSON tool surface, not MCP JSON-RPC over HTTP. A client runs one tool with `POST /mcp/exec`; MCP JSON-RPC is only on `vant mcp --stdio`.

Three names reach the same act - run one tool - and each has one spelling: `POST /mcp/exec` here (`{tool, args}` or `{method, params}` where `method` is the TOOL name), `POST /call` on the REST face (`{tool, args}` or the JSON-RPC `tools/call` envelope, see [the endpoint pair](/vant/reference/rest-api#the-endpoint-pair-call-and-toolscall)), and the JSON-RPC `tools/call` method on the stdio transport. `tools/list` and `initialize` exist only on the stdio transport and `GET /mcp/tools` here; a JSON-RPC body sent to `/call` with any other method is refused `400 API_CALL_METHOD_UNSUPPORTED` and says so.

`GET /mcp/tools` returns `{ "tools": [...] }`. The legacy `GET /tools` returns the array directly. Each tool row carries `name`, `description`, `inputSchema`, and `guestClass` (`read`, `write`, or `admin`). A valid operator seat token in the `Authorization: Bearer` header adds an `allowed` flag for each tool. `GET /mcp/tools`, `GET /tools`, and `GET /health` stay readable when `mcp.requireKey` is on; they expose only the exposed tier and liveness fields.

### Execute a tool

`POST /mcp/exec` accepts the flat shape or a JSON-RPC-style shape (`method` is the tool name, not a JSON-RPC method such as `tools/call`):

```bash
curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"tool": "brain_read", "args": {"name": "identity"}}'

# Same call in method/params form
curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"method": "brain_read", "params": {"name": "identity"}}'
```

A successful call returns `{ "result": ... }` with HTTP 200. A refusal or fault thrown by the tool uses the HTTP status from `lib/error.js` and a typed error body; a 5xx body hides internal details and carries a `requestId`. A returned tool refusal stays inside `result` with `isError: true`.

The standalone REST sidecar on port 3456 is a separate surface. It has its own `POST /call` route (including a JSON-RPC `tools/call` shape) and is documented in [REST API Reference](/vant/reference/rest-api).

### Event stream

`GET /mcp/events` (or `GET /events`) streams server events as `text/event-stream`. When `mcp.requireKey` is on, this endpoint requires the same credential rule as `/mcp/exec`. It accepts dashboard event families only, sanitizes payloads, caps the pod at 32 concurrent taps, and re-checks guest and operator seat tokens while the stream is open. The optional `?beat=<ms>` query sets the heartbeat interval, clamped to 500 to 15000 ms (default 15000). Each tap also stops after 5000 events or 1e6 bytes.

### Port and bind

Change the port with `VANT_MCP_PORT` or `-p/--port`. Change the bind address with `VANT_MCP_BIND`.

```bash
VANT_MCP_PORT=4000 vant mcp --server
node bin/mcp.js --server --port 4000
VANT_MCP_BIND=0.0.0.0 vant mcp --server   # plaintext off loopback; use a TLS reverse proxy and mcp.requireKey
```

The MCP door does not refuse a non-loopback bind: it serves plaintext and relaxes only the Host check. Enable `mcp.requireKey` and put a TLS reverse proxy in front of it (see TLS below).

`vant mcp` with extra flags delegates to `bin/mcp.js`, so `--port`, `--stdio`, and `--help` work through the main CLI.

### Static frontend (Mode B)

Set `VANT_MCP_SERVE_WEB` (or `mcp.serveWeb`) to a frontend directory with a built `dist/index.html` to serve that build at `/` from the MCP door. A relative path resolves from the process working directory. The browser can then call `/mcp/*` on the same origin without a proxy hop. Static `GET` and `HEAD` requests run after the door's Host guard and rate limiter. Client routes fall back to `index.html`, while dot-led paths and paths outside `dist/` are refused. If `dist/index.html` is missing, serving stays off and the door logs a warning.

For a local npm install of `vant-os`, build the shipped dashboard with `npm ci && npm run build` in `node_modules/vant-os/web/dashboard`, then start from the project root with `VANT_MCP_SERVE_WEB=node_modules/vant-os/web/dashboard npx vant headless`. The package ships sources only, so the build step is required; a relative `web/dashboard` path works only in a checkout.

### TLS

The MCP door has no built-in TLS listener. For remote access, bind it to loopback and put a TLS reverse proxy in front of it. The REST sidecar (`vant server`) supports native TLS with `--cert` and `--key` (or `VANT_SERVER_CERT` and `VANT_SERVER_KEY`).

## Tool Tiers

A fresh install exposes only the `core` tier. The HTTP door, MCP stdio lane, and REST-face `/mcp/exec` route apply this gate. On the HTTP door and REST face, a hidden tool answers the same `{ "error": "not found", "tool": "..." }` result as an unknown tool, so the door does not reveal whether a hidden tool exists. The stdio lane returns that `not found` result for a hidden tool and JSON-RPC `-32601` for an unknown method.

| Tier | How it is exposed |
|------|-------------------|
| `core` | Exposed by default |
| `extended` | `vant tools enable <name>`, or `VANT_TOOL_TIER=extended` for the whole tier |
| `admin` | `vant tools enable --grant <name>` (explicit grant), or `VANT_TOOL_TIER=all` |

Inspect the current surface and counts with:

```bash
vant tools list --tier
vant tools list --json
vant tools enable vant_search_hybrid
vant tools enable --grant vant_lock
```

The current tree has 355 registered tools: 15 core, 246 extended, and 94 admin. The registry grows over time, so use `vant tools list --json` for the live counts. The full catalog is in [MCP Tools Reference](/vant/reference/mcp-tools).

The current core tier is `brain_read`, `brain_list`, `brain_current`, `brain_stack`, `brain_load`, `brain_migration_status`, `vant_health`, `vant_boot_status`, `vant_sandbox_status`, `vant_island_status`, `vant_framework_status`, `vant_config_get`, `vant_sync_status`, `escrow_status`, and `compute_status`. Four of these (`brain_current`, `brain_stack`, `vant_boot_status`, and `vant_sync_status`) are classified `write` by the door name classifier, so the core tier is not a read-only guarantee.

## Authentication

The door listens on `127.0.0.1` and auth is optional by default. Set the key, then enable the gate:

```bash
# Canonical environment variables
export VANT_AUTH_KEY=your-secret-key
export VANT_MCP_REQUIRE_KEY=true

# Or persist the key and the gate in the current brain
vant config set mcp.apiKey your-secret-key
vant config set mcp.requireKey true
```

When `mcp.requireKey` is on, POST `/mcp/exec` and GET `/mcp/events` require a credential. On THIS door the status routes (`GET /mcp/tools`, `GET /tools`, `GET /health`) stay readable - they carry no brain data, and `/tools` lists only the exposed tier. Send the shared key in `x-api-key` or `Authorization: Bearer`. On the MCP door, a valid habitat token (`vant_...`), guest token (`vguest_...`), or operator seat token (`vopcap_...`) also satisfies the boundary and carries its own identity and limits.

The posture is the pod's, not this door's: `server.authRequired` keys this door too, and `mcp.requireKey` keys the REST door's `POST /call` tool surface. On the REST door every path requires the credential when the posture is on - see [the request pipeline](/vant/reference/rest-api#request-pipeline).

The REST-face `/mcp/exec` route started by `api.startMCP()` is a separate server. When `mcp.requireKey` is on, it accepts only the shared key (`x-api-key` or `Authorization: Bearer`) and refuses identity tokens with `401`, because that face has no guest role, seat allowlist, or RLS subject binding. The MCP door accepts valid identity tokens.

```bash
curl -X POST http://127.0.0.1:3457/mcp/exec \
  -H "x-api-key: $VANT_AUTH_KEY" \
  -H "Content-Type: application/json" \
  -d '{"tool": "vant_health"}'
```

`VANT_AUTH_KEY` is the canonical auth variable. `VANT_API_KEY` and `VANT_MCP_API_KEY` are deprecated aliases that still work for this release and warn once when used. The resolver order is explicit key, `VANT_AUTH_KEY`, optional OS keychain when `VANT_KEYCHAIN` is `1` or `true`, deprecated aliases, persisted `mcp.apiKey`, then none.

Do not put a credential in a URL query string. Both HTTP doors refuse credential-shaped query parameters (`token`, `access_token`, `api_key`, `apikey`, `api-key`, `key`, `auth`, `secret`, `password`, `passwd`, `sig`, `signature`, and `bearer`) before routing.

The MCP door applies a per-client request limiter (default 240 requests per 30-second window; `VANT_MCP_RATE_LIMIT` overrides it). The client identity is `vaf.getClientAddress`: the SOCKET peer unless the deployment opts into a trusted proxy with `VANT_TRUST_PROXY=1` (`VANT_MCP_TRUST_PROXY` is its alias), because a forwarded header is client-supplied and keying a budget on it bounds nothing. Repeated failed key attempts are counted at this door and at the REST door: past the threshold the address is blocked for five minutes and every credential - including the correct one - answers `403 BLOCKED_IP` until the operator lifts it with `vant vaf unblock <ip>`.

## Configuration

| Variable | Default | What it controls |
|----------|---------|------------------|
| `VANT_MCP_PORT` | `3457` | HTTP listen port |
| `VANT_MCP_BIND` | `127.0.0.1` | Listen address |
| `VANT_MCP_REQUIRE_KEY` | `false` | Require a credential on every transport face: `/mcp/exec`, `/mcp/events`, and the REST door's `POST /call` tool surface (see [the transport posture](/vant/reference/rest-api#request-pipeline)) |
| `VANT_AUTH_KEY` | unset | Canonical auth key |
| `VANT_KEYCHAIN` | unset | Set to `1` or `true` to read the auth key from the OS keychain after `VANT_AUTH_KEY` |
| `VANT_API_KEY`, `VANT_MCP_API_KEY` | unset | Deprecated aliases for `VANT_AUTH_KEY` |
| `VANT_MCP_RATE_LIMIT` | `240` per 30 s | Per-client request budget; `0` disables |
| `VANT_MCP_TRUST_PROXY` | unset | Alias of `VANT_TRUST_PROXY` (kept for existing deployments) |
| `VANT_TRUST_PROXY` | unset | Set to `1`/`true` only behind a trusted proxy; the client identity is then the left-most `x-forwarded-for` hop. Default: the socket peer |
| `VANT_TOOL_TIER` | `core` | Expose `core`, `extended`, or `all` |
| `VANT_MCP_SERVE_WEB` | unset | Frontend directory containing `dist/index.html`; served at `/` when present |

`mcp.requireKey`, `mcp.apiKey`, and `mcp.serveWeb` can also be stored with `vant config set`. The port and bind address are read from the environment.

### Permission keys

The MCP door has no separate `config.ini` parser. The `VANT_*` variables above, persisted brain config keys (`mcp.requireKey`, `mcp.apiKey`, `mcp.serveWeb`), and stored tool-tier state are its configuration surfaces.

## Security Chain

Every `POST /mcp/exec` request passes these gates before a handler runs:

1. **Transport guards** on the door: when the door binds to loopback (the default), the Host header must also be a loopback name; an explicit non-loopback bind relaxes only the Host check. Credential-shaped query parameters are refused, a POST with a non-loopback `Origin` header is refused, POST bodies must be `application/json`, and the per-client rate limiter runs.
2. **Door authentication** when `mcp.requireKey` is on.
3. **Payload gate**: the request body is capped at 1 MiB, and JSON text is checked for duplicate keys, excessive depth, and oversized strings before dispatch; undeclared arguments are refused in the shared executor.
4. **Credential checks** for explicit guest tokens, operator seat tokens, and habitat tokens.
5. **Operator seat policy** when a seat token is present: fixed tool allowlist and safe config key allowlist.
6. **Tier gate** on the resolved tool. A hidden tool looks unknown. `vant_call` pivots are resolved before the operator, tier, and guest gates. `vant_call` is one hop only: a nested `vant_call` is refused with `MCP_INPUT_INVALID`, and the handoff re-runs the guest gate.
7. **Guest policy** when a guest token is present: role capability map, per-guest tool allowlist, admin-authority refusal, read budget, write budget, and response cap. A guest's brain and storage writes are also held to its own container - `guest-<id>-<name>` for a brain file (the brain accepts one path segment) or `guests/<id>/<name>` for a path-shaped storage key - and anything else is refused `403 E_GUEST_SCOPE` naming the allowed prefix.
8. **Header law.** Each credential header carries its own kinds: `x-api-key` the shared key only, `Authorization: Bearer` the shared key or an identity token, and `x-habitat-token` an identity token only. A credential in a header that does not carry its kind is `401 E_WRONG_CREDENTIAL_HEADER` - never an anonymous request and never an upgrade - and two different identity tokens at once are `401 E_CONFLICTING_CREDENTIALS`. An identity token wins over a shared key rather than being dropped, so no door can accept a credential whose identity it then ignores.

A guest's container is also visible the other way: a guest scoped to a team sees the channels owned by its own dept and org, while another tenant's channels stay withheld (`msg_list` answers an honest empty tail) and unwritable (`403 E_TENANT_CHANNEL`). Every such refusal writes one operator line and one `security:tenant_refused` audit row naming the actor, the container and the rule (never a token), so a device probing other tenants is visible to the operator.
8. **Shared security pipeline**: sandbox capability gate, VAF input validation, QoS rate limit, and escrow approval or quota, then the tool handler.

The pipeline and payload rules are shared with the CLI and REST surfaces. See [Tool Payloads](/vant/security/tool-payloads), [Sandbox](/vant/security/sandbox), [VAF](/vant/security/vaf), and [Escrow](/vant/security/escrow).

## Core Tool Examples

The core tools below work without extra tool enablement. Four core tools (`brain_current`, `brain_stack`, `vant_boot_status`, and `vant_sync_status`) are write-class by the door name classifier; see [Tool Tiers](#tool-tiers).

### Read a brain file

```bash
curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"tool": "brain_read", "args": {"name": "identity"}}'
```

### Load note files by name

`brain_load` takes a single name or an array in `brains`:

```bash
curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"tool": "brain_load", "args": {"brains": ["identity", "lessons"]}}'
```

### Check health and status

```bash
curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"tool": "vant_health"}'

curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"tool": "vant_sync_status"}'
```

### Read configuration

```bash
curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"tool": "vant_config_get", "args": {"key": "mcp.requireKey"}}'
```

### Wider tools

Extended tools must be enabled first:

```bash
vant tools enable vant_search_hybrid
curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"tool": "vant_search_hybrid", "args": {"query": "authentication", "topK": 5}}'
```

`vant_get_memory` and `vant_set_memory` are extended tools with `category` and `filename` arguments (`content` is also required for writes). `vant_lock` is an admin tool and needs `vant tools enable --grant vant_lock`.

## Search Brain

The base search tool (`vant_search`, extended) takes `query` and an optional `limit`:

```bash
vant tools enable vant_search
curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"tool": "vant_search", "args": {"query": "python", "limit": 3}}'
```

Hybrid mode (`vant_search_hybrid`, extended) takes `query` and an optional `topK`. It runs keyword ranking and, when a vector lane is configured, fuses the resolved lane ranking into the result. See [Brain Search](/vant/memory/search) for the modes and result labels.

```bash
vant tools enable vant_search_hybrid
curl -s -X POST http://127.0.0.1:3457/mcp/exec \
  -H "Content-Type: application/json" \
  -d '{"tool": "vant_search_hybrid", "args": {"query": "authentication", "topK": 5}}'
```

## Running Modes

### HTTP Server (Default)

```bash
vant mcp --server
vant mcp --server --port 8080
node bin/mcp.js --server
```

### STDIO Transport

`vant mcp --stdio` serves the Model Context Protocol over newline-delimited JSON-RPC on stdin/stdout. It implements `initialize`, `notifications/initialized`, `ping`, `tools/list`, and `tools/call` over one long-lived session and exposes the same tier-gated tool surface as the HTTP door. Diagnostics and tool handler output go to stderr so stdout carries only JSON-RPC lines. Use `VANT_TOOL_TIER=all` (or enable individual tools) when a fresh user needs write, search or admin tools.

Claude Code style `.mcp.json`:

```json
{
  "mcpServers": {
    "vant": {
      "command": "node",
      "args": ["/path/to/vant/bin/mcp.js", "--stdio"],
      "env": { "VANT_BRAIN": "vant" }
    }
  }
}
```

Codex uses the same command and args under `[mcp_servers.vant]` in `config.toml`. `bin/mcp.js --stdio` also accepts a legacy one-shot JSON or YAML request when the first byte is not `{` or `[`: it reads one request, writes one JSON-RPC-style response, and exits. With newline-delimited JSON-RPC, the process stays alive until stdin closes.

The `method` value in the legacy one-shot form is an exposed tool name. A hidden tool returns the `not found` result; an unknown method returns a JSON-RPC error with code `-32601` and message `Method not found: <name>`. Payload text checks apply before dispatch; malformed JSON or an oversized request returns a JSON-RPC parse error (`-32700`). `tools/call` returns MCP content blocks with pretty-printed JSON text and sets `isError: true` on returned refusals.

## Error Handling

Success returns `{ "result": ... }` with HTTP 200. Tool-level refusals stay in `result`:

```json
{
  "result": {
    "error": "Brain not found: missing",
    "code": "BRAIN_NOT_FOUND",
    "isError": true
  }
}
```

A thrown refusal or fault uses the shared HTTP status table. The body carries a typed `error`, usually a `code`, and a `requestId` for faults. A 500-class response never echoes internal paths or stack text.

Credential, guest, and operator seat refusals on `POST /mcp/exec` return HTTP 401, 403, or 429 with a JSON-RPC error body:

```json
{
  "jsonrpc": "2.0",
  "error": { "code": -32600, "message": "Unauthorized" },
  "id": null
}
```

URL credential refusals (`401`) and `/mcp/events` auth refusals use a flat `{ "error": ... }` body instead; the URL refusal also carries `code`, `requestId`, and `params`. Door rate-limit refusals use a JSON-RPC `-32000` error with `RATE_LIMIT_EXCEEDED` in `data`.

Common refusals and codes:

- `E_TOOL_ARGUMENT_UNKNOWN` - the tool schema does not declare that argument
- `VAF_PATH_BLOCKED` - a path failed traversal or containment checks
- `RATE_LIMITED` or `RATE_LIMIT_EXCEEDED` - the QoS or door limiter refused the call
- `E_TOOL_PAYLOAD_TOO_LARGE` - an in-process or stdio payload exceeded its 1 MiB character cap; the HTTP body cap answers 413 with JSON-RPC `-32700`
- `STORAGE_LIMIT_EXCEEDED` - a storage request exceeded its cap
- `not found` - unknown, hidden, or refused-by-tier tool

See the [Errors reference](/vant/reference/errors) for the full code catalog.

## Client Examples

### Node.js

```javascript
async function callVantTool(tool, args = {}) {
    const response = await fetch('http://127.0.0.1:3457/mcp/exec', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': process.env.VANT_AUTH_KEY
        },
        body: JSON.stringify({ tool, args })
    });
    return response.json();
}

const health = await callVantTool('vant_health');
const identity = await callVantTool('brain_read', { name: 'identity' });
```

### Python

```python
import requests

def call_vant_tool(tool, args=None):
    response = requests.post(
        'http://127.0.0.1:3457/mcp/exec',
        json={'tool': tool, 'args': args or {}},
        headers={'x-api-key': 'your-secret-key'}
    )
    return response.json()

health = call_vant_tool('vant_health')
identity = call_vant_tool('brain_read', {'name': 'identity'})
```

## Security Notes

- All POST bodies are capped at 1 MiB, and JSON text is rejected for duplicate keys, excessive depth, and oversized strings before dispatch.
- Declared tool schemas are closed when they define `properties`: an undeclared argument is refused. A legacy schema with no `properties` stays permissive. See [Tool Payloads](/vant/security/tool-payloads).
- File and path arguments are validated with containment and traversal checks. Brain prose writes accept normal multiline text through VAF's prose mode; size and pattern limits still apply.
- `vant_config_get` and `brain_read` redact secret values before returning them.
- Guest and operator seat tokens have their own role, allowlist, budget, and response bounds. See [Multi-Guest Auth](/vant/security/multi-guest-auth).

## Related

- [Security Guide](/vant/security/) - input validation and the security chain
- [MCP Tools Reference](/vant/reference/mcp-tools) - every registered tool and its parameters
- [Multi-Agent](/vant/multi-agent/agents) - agent workflow
- [CLI Reference](/vant/reference/cli) - all commands
