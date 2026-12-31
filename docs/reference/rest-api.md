---
version: 0.8.6
permalink: /reference/rest-api
layout: default
title: Headless Server & REST API
nav_order: 115
description: The headless server - booting, security chain, and every built-in plus registered route, verified against lib/server.js and the REST_ROUTES table in lib/api.js.
---

# Headless Server & REST API

The headless server is the embedder door: plain HTTP routes on `lib/server.js`. The `server` face (`vant server`) serves only the built-in endpoints below. The REST rows (brain, streams, trust, market) are registered by `lib/api.js` and armed programmatically with `api.startREST()` or `api.startAll()`; each registered route is a thin proxy to an MCP tool, so a response is simply that tool's result JSON. The MCP door (port 3457) stays the tool catalog; the REST sidecar's own `/tools` is retired (`410 Gone`, issue #187).

Vant has three wire surfaces, and all three default to loopback: the MCP tool door on port 3457 (see [MCP Server](/vant/runtime/mcp)), this REST sidecar on port 3456, and the signed crew bus between nodes (see [Agora](/vant/operations/agora)). The MCP door and REST sidecar are HTTP; the crew bus carries HMAC-signed webhook envelopes.

## Booting it

The bare server face (built-ins only, no REST rows):

```bash
vant server

# With TLS (production)
vant server --cert /path/to/cert.pem --key /path/to/key.pem
```

The REST rows require the programmatic API:

```javascript
const api = require('vant-os/lib/api');

// REST routes only (default port 3456)
await api.startREST({ port: 3456 });

// REST + MCP together (REST 3456, MCP 3457)
await api.startAll();
```

A standalone Node process does not load `.env` for you: export the keys from `.env` before you run it (the `vant` CLI loads a 0600 `.env` itself, direct imports do not).

The `lib/server.js` class is also directly constructable:

```javascript
const { Server } = require('vant-os/lib/server');

const server = new Server({
  port: 3456,
  host: '0.0.0.0',
  cert: '/path/to/cert.pem',
  key: '/path/to/key.pem',
  authRequired: true,
});

server.on('listening', (addr) => {
  console.log(`Server on ${addr.host}:${addr.port}`);
});

await server.listen();
```

## Environment variables

| Variable | Description | Default |
|----------|------------|---------|
| `VANT_SERVER_PORT` | REST port | 3456 |
| `VANT_MCP_PORT` | MCP door port | 3457 |
| `VANT_SERVER_BIND` | Bind address | 127.0.0.1 |
| `VANT_SERVER_CERT` | TLS certificate path | unset |
| `VANT_SERVER_KEY` | TLS key path | unset |
| `VANT_SERVER_INSECURE` | Set to `1` to allow plain HTTP | unset |
| `VANT_SERVER_AUTH_REQUIRED` | Set to `1` to require auth on the whole pod (the same posture `VANT_MCP_REQUIRE_KEY` sets) | unset |
| `VANT_AUTH_KEY` | The API key callers must present | unset |
| `VANT_SERVER_CORS_ORIGINS` | Comma-separated origins allowed to call this door from a browser | unset (no origin) |

TLS turns on automatically when `VANT_SERVER_CERT` and `VANT_SERVER_KEY` are both set. Plaintext HTTP is allowed on a loopback bind; `VANT_SERVER_BIND` widening that bind off loopback is refused at `listen()` unless TLS is configured or `VANT_SERVER_INSECURE=1` (or `--insecure`) accepts the risk explicitly, so a plaintext network bind is never silent.

## Request pipeline

Every request passes the server's security chain before a route runs:

1. **VAF** - input validation on the URL and the body (path traversal, injection, size guards)
2. **QoS** - rate limiting plus concurrency: per-client rate limit (60/min default), a circuit breaker that opens after 5 consecutive failures and retries after 60s, and a bulkhead capping concurrent requests at 10. Responses carry `X-RateLimit-Limit` and `X-RateLimit-Remaining` headers (remaining is always `0` today)
3. **API key check** - the transport posture (`config.transportAuthPosture()`), which is ON when any of `VANT_MCP_REQUIRE_KEY=true` / `mcp.requireKey`, `VANT_SERVER_AUTH_REQUIRED=1` / `server.authRequired`, or `vant server --auth` says so. Either knob keys the whole pod: this door and the MCP door read the same posture, so `VANT_MCP_REQUIRE_KEY=true` protects `POST /call` (the tool surface) as well as `/mcp/exec`. When it is on, **every** path requires the credential, `/health` included - there is no unauthenticated path on a keyed door, so a probe or monitor sends the key like any other client (the image HEALTHCHECK does). The check runs **before routing**, so an unauthenticated caller gets `401` and learns nothing about which routes, verbs or tools exist. Send the key as `x-api-key: <key>` or `Authorization: Bearer <key>`. `VANT_AUTH_KEY` is the canonical source; the optional OS keychain (`VANT_KEYCHAIN=1` or `true`) is consulted next; `VANT_API_KEY` and `VANT_MCP_API_KEY` still work as deprecated aliases (warn-once), and a persisted `mcp.apiKey` in the brain config is consulted last. A keyed posture with no resolvable key fails closed (every path is refused) rather than falling back to open.
4. **Escrow** - budget tracking for mutating requests: every POST to `/call`, every POST to `/bridges` that `isWrite()` grades as a write, and every matched `POST`, `PUT`, `PATCH`, or `DELETE` route checks `canSpend('request', 10)` and is refused (`429`, `ESCROW_DENIED`) when the budget is exhausted. `GET` routes are not charged. For `/bridges`, `isWrite()` decodes the action segment as the handler does, so `POST /bridges/<lane>/%73end` (or `st%61rt`) is charged like `send` (or `start`). A segment that cannot be decoded is charged fail-closed.
5. Every response carries an `X-Request-Id` header for tracing and the rate-limit headers above; every POST answer (2xx or refusal) also carries `Cache-Control: no-store` and `Pragma: no-cache`, so a mutated write can never be replayed from a shared cache

`Server` applies its `this._securityHeaders` map at the start of every request, before CORS and before the `OPTIONS` 204. Every answer carries `Content-Security-Policy: default-src 'self'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `X-XSS-Protection: 1; mode=block`, `Strict-Transport-Security: max-age=31536000; includeSubDomains`, and `Referrer-Policy: strict-origin-when-cross-origin`. Live responses also carry `X-Request-Id`, the two rate-limit headers, and `Content-Type`.

Cross-origin browser access is opt-in. The door sends no `Access-Control-Allow-Origin` at all unless the caller's `Origin` is listed in `VANT_SERVER_CORS_ORIGINS` (or `server.corsOrigins`), and it never sends a blanket `*`. A page the operator happens to visit therefore cannot read this door's answers or drive `POST /call`, which runs any registered tool. Scripts, curl and local processes are unaffected: CORS is a browser rule, not an authentication rule.

A refusal the door RAISES keeps its class rather than collapsing into a 200: an unknown tool is `404` (`NOT_FOUND`), a missing or invalid API key is `401`, a capability or permission denial (a sandbox `canWrite` refusal, an RLS denial) is `403` with its own code, a malformed body or a JSON-RPC shape violation is `400`, and rate/escrow pressure is `429` with `Retry-After`. The hint comes from one table (`errors.RETRY_AFTER_RULES`): a refusal that knows its window puts `details.retryAfterSeconds` on the error and that value wins; otherwise the code's rule applies - the limiter's TTL for the QoS codes, the seconds to the next `escrow.dayReset` boundary for `E_DAILY_CAP_EXCEEDED`, 60s for the budget family and the 1-minute limiters, 1h for the escrow quota window (`ESCROW_LIMIT`), and 1s for `E_SHED`. A hard cap that waiting cannot clear (`E_QUOTA`, `E_MAX_LEDGER`, a step or wall-clock agent ceiling) sends NO `Retry-After`, and no code gets a silent default.

A refusal a tool RETURNS is different. **A returned refusal keeps its 200.** Many tools answer with a refusal object instead of throwing one: `{ ok: false, code }`, `{ error, code }`, or the schema gate's `{ error: "MCP_INPUT_INVALID" }`. The door answers `200` and puts that object in the body, because the object is the tool's answer, not the door's verdict. A 4xx would replace the body with a door error body, so the caller would lose the workId, the batch rows or the partial result it asked for. The code is still classed by `httpStatusFor`, so a client that wants a status can map it. See [Returned Refusals Keep Their 200](/vant/reference/errors#returned-refusals-keep-their-200).

The QoS knobs are administrable in-process:

```javascript
const { QoS } = require('vant-os/lib/qos');

const qos = new QoS({
  maxPerMinute: 120,   // rate limit
  threshold: 5,        // circuit breaker: failures before open
  timeout: 60000,      // ms before the breaker retries
  concurrency: 10,     // bulkhead max concurrent
});

await qos.check('client-id', 'read');
await qos.execute(async () => someOperation());
qos.getLayerStatus();
```

---

## Which face am I on?

Vant serves HTTP from three doors. The machine-readable contract is `docs/openapi.yaml`; each path there carries an `x-face:` field that names the door(s) that serve it, and `tests/rest-faces.test.js` walks the spec against the real route tables. The tables below describe the same doors in prose.

| Face | Started by | Module | Default port | Serves |
|------|-----------|--------|--------------|--------|
| `api` | `api.startREST()` / `api.startAll()`, **programmatic only** | `lib/api.js` onto `lib/server.js` | 3456 | the built-ins below **plus** every REST row (brain, streams, trust, market) |
| `server` | `vant server`; bare `vant api` via `startFull({ mode: 'api' })` | `lib/server.js` bare | 3456 | the built-ins below only |
| `mcp` | `vant mcp`; `api.startMCP()` | `lib/mcp.js` (its own http server); `lib/server.js` + `/mcp/tools`,`/mcp/exec` when started by `startMCP()` | 3457 | `/tools`, `/mcp/tools`, `/mcp/exec`, `/mcp/events`, `/health` |

`vant api` has two forms. Bare `vant api` starts the bare server face through `startFull({ mode: 'api' })` (the built-ins below, no REST rows). `vant api status|routes|tools|call|docs` runs the utility CLI in `bin/api.js`. The REST rows are armed programmatically (`api.startREST` or `api.startAll`); `vant server` is the bare face. `vant all` starts the MCP door plus the bare server face; it does not arm the REST rows.

`api.startMCP()` also registers `/mcp/tools` and `/mcp/exec` on a `lib/server.js` face. That REST-face `/mcp/exec` enforces `mcp.requireKey` on its own: when the gate is on, it accepts only the shared API key (`x-api-key` or `Authorization: Bearer`) and refuses identity tokens (`vguest_...`, `vopcap_...`, `vant_...`) with `401`, because that face has no guest role, seat allowlist, or RLS subject binding. The MCP door (port 3457) accepts valid identity tokens with their limits. `/mcp/tools` stays readable on both faces.

Every face's `/health` names the face it answered from, so a client that hit the wrong port can see it:

```jsonc
// api / server faces - liveness
{ "face": "api", "version": "0.8.6", "status": "ok", "uptime": 1234 }

// mcp door
{ "face": "mcp", "version": "0.8.6", "status": "ok", "timestamp": 1700000000000 }
```

`GET /health?deep=1` (api/server faces) is the **verdict**, not the ping: it runs the same health report as `vant health --json` and answers `{ face, version, ok, generatedAt, brainPath, brainSource, checks: [...] }` within a 3s budget. Deep checks are opt-in on purpose - a probe every few seconds should not read the disk nine times.

There are no other health endpoints. Before #459 the REST table carried a second `/health` handler that was unreachable (the server's built-in branch answers the path before the router is consulted); it is gone, so the one name has one meaning per face.

## Built-in endpoints

Every `lib/server.js` instance (the `api` and `server` faces) serves these before any registered route runs:

| Method | Path | What |
|--------|------|------|
| GET | `/tools` | RETIRED (issue #187): `410 Gone` with a pointer to the MCP door's `/tools` - no dashboard-owned parallel tool catalog survives (the MCP door is the API) |
| GET | `/health` | Liveness ping with identity: `{ face, version, status: "ok", uptime }` |
| GET | `/health?deep=1` | The health report (`vant health --json` shape) plus `face`/`version`, 3s budget |
| GET | `/mcp` | Status alias: `{ vant: "running", face, version }` - **not** the MCP tool surface |
| GET | `/islands` | Status alias: `{ vant: "running", face, version }` - island verbs are MCP tools |
| GET | `/brain` | RETIRED on a face with no router (`server`): `410 Gone` with a pointer to the MCP brain verbs; the `api` face's router serves the `/brain*` rows below instead |
| POST | `/call` | Execute ONE tool; accepts the JSON-RPC 2.0 `tools/call` envelope or flat `{ "tool", "args" }` (see [the endpoint pair](#the-endpoint-pair-call-and-toolscall)) |
| GET | `/bridges` | The lane roster (orgchart assignments) plus the shared lane/traveller contract |
| GET | `/bridges/capabilities` | The shared contract on its own: lane shape, the `tr/1` traveller row, the lane permissions |
| GET | `/bridges/<lane>` | One lane: its members, their roles and an agent's live state |
| GET | `/bridges/<lane>/read` | The lane's transcript (`?limit=1-1000`) |
| POST | `/bridges/<lane>/send` | Send `{ "text" }` into the lane's channel |
| POST | `/bridges/<lane>/start` | Start an agent in the lane (needs `canSpawn`) |

`POST /call` answers `200` when the tool returns a refusal object. The refusal is the tool's answer; the door keeps the transport honest. A refusal the door raises still answers its mapped status. See [Returned Refusals Keep Their 200](/vant/reference/errors#returned-refusals-keep-their-200).

```bash
curl http://localhost:3456/health

curl -X POST http://localhost:3456/call \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": {
      "name": "vant_get_memory",
      "arguments": { "category": "learnings", "filename": "lessons" }
    },
    "id": 1
  }'
```

With the JSON-RPC envelope the response wraps as `{ "jsonrpc": "2.0", "id": 1, "result": ... }` (or carries `error`); flat shapes return the tool result directly.

### The endpoint pair: `/call` and `tools/call`

`POST /call` and the JSON-RPC method `tools/call` are the same act - run one tool with arguments - and this face serves them as ONE route with two spellings:

| Spelling | Body | Answer |
|---|---|---|
| Flat (the REST verb) | `{ "tool": "brain_list", "args": {} }` (legacy `{ "method": "<tool>", "params": {} }` still works) | the tool result, unwrapped |
| JSON-RPC (the MCP method) | `{ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "brain_list", "arguments": {} } }` | `{ "jsonrpc": "2.0", "id": 1, "result": ... }` or `error` |

The pair is a pair of SPELLINGS, not of surfaces. `/call` runs one tool and nothing else: `tools/list`, `initialize`, `ping` and every other MCP method belong to the MCP faces - the door (`GET /mcp/tools`, `POST /mcp/exec`) or the stdio transport (`vant mcp --stdio`). A JSON-RPC body whose `method` is anything but `tools/call` is refused `400 API_CALL_METHOD_UNSUPPORTED`, and the refusal names both spellings and where the other method lives, rather than reporting a params error for a method this endpoint never served.

A refusal the tool RETURNS keeps HTTP 200 and carries `isError: true` in the MCP result shape; a refusal the door RAISES answers its mapped status. See [Returned Refusals Keep Their 200](/vant/reference/errors#returned-refusals-keep-their-200).

### The bridges door

`/bridges` is the lane model that bridgestruct reads, served on both the `api` and `server` faces. A lane is an orgchart node. The roster comes from `lib/teams.js` assignments, the transcript comes from `lib/msg.js`, and a start calls `lib/agents.js` spawn with Vant's delegation attenuation (the child's capabilities are parent and request intersected).

The door is consulted by name in the request chain, not registered on `Server.Router`. A router branch runs before `/brain`, `/mcp` and `/islands`; a route mounted there would shadow those answers. The door inherits the full chain (VAF, QoS, `x-api-key` when `authRequired`, escrow). It reads no credential and never sends `401` itself.

A lane address has five kinds, from shallowest to deepest: `org|dept|team|role|agent`. Any prefix is a valid lane. In a URL, `/` separates the same segments because VAF refuses a literal `|`:

```bash
curl http://localhost:3456/bridges
curl http://localhost:3456/bridges/org_1/dept_1/team_1
curl -X POST http://localhost:3456/bridges/org_1/dept_1/team_1/send \
  -H "Content-Type: application/json" -d '{ "text": "lane ping" }'
```

`GET /bridges` returns the shared contract as data. The contract contains the lane shape and the `tr/1` traveller envelope (`lib/traveler.js`: `av: 2`, `maxSteps: 512`, `maxBytes: 524288`, `onExpire: "refuse"`). The door reads these values from the module, so both sides use one vocabulary. `GET /bridges/capabilities` returns the same contract alone. The prefix differs from bridgestruct's own `GET /capabilities` because Vant has its own root namespace. The first segment `capabilities` is reserved, so a lane whose first segment is that word is addressed by id (`org_*`).

**Escrow budget.** A `POST` to `/bridges/<lane>/send` or `/bridges/<lane>/start` spends `10` from the request budget, like any other write. The escrow check calls `isWrite()` in `lib/bridges.js`. `isWrite()` decodes the action segment the same way `handle()` does, so an encoded action such as `POST /bridges/<lane>/%73end` or `/st%61rt` is charged like `send` or `start`. A segment that cannot be decoded is charged fail-closed. With a zero budget, the request gets `429` `ESCROW_DENIED` before any channel write or spawn. Reads are not charged.

---

## Endpoints

Every section below is served by the **`api` face** (`api.startREST()`, port 3456 - armed programmatically, not by a CLI).

### Brain

| Method | Path | Backs onto | What |
|--------|------|------------|------|
| GET | `/brain` | `brain_state` | Current brain state |
| GET | `/brain/ls` | `brain_list` | List brain files |
| GET | `/brain/:name` | `brain_load` | Load a brain file |
| POST | `/brain/:name` | `brain_save` | Save a brain file |

```bash
curl http://localhost:3456/brain/identity
curl -X POST http://localhost:3456/brain/identity \
  -H "Content-Type: application/json" \
  -d '{"content": "# NAME: Nova"}'
```

A load answers the file's read result - `{ name, content, format, source, ... }`, plus a parsed `data` object for a JSON/YAML file - and a save answers `{ saved: true, name, path }`. The path segment is the brain name, which `brain_load` takes as its required `brains` param (a single name or an array; `name` is not in its schema).

### Streams (work items)

| Method | Path | Backs onto | What |
|--------|------|------------|------|
| GET | `/streams` | `stream_list` | List streams |
| POST | `/streams` | `stream_create` | Create a stream |
| GET | `/streams/:id` | `stream_info` | Stream info |
| POST | `/streams/:id/enqueue` | `stream_enqueue` | Enqueue work |
| POST | `/streams/:id/poll` | `stream_poll` | Poll for work |

### Trust

| Method | Path | Backs onto | What |
|--------|------|------------|------|
| GET | `/trust/score/:entity` | `trust_getScore` | Score for an entity |
| POST | `/trust/record` | `trust_record` | Record a trust event |
| GET | `/trust/leaderboard` | `trust_leaderboard` | Trust leaderboard |

### Market

| Method | Path | Backs onto | What |
|--------|------|------------|------|
| GET | `/market/listings` | `market_search` | Search listings (query params) |
| POST | `/market/list` | `market_list` | List listings |
| POST | `/market/bid` | `market_bid` | Place a bid |
| POST | `/market/trade` | `market_trade` | Execute a trade |
| GET | `/market/stats` | `market_stats` | Market stats |
| GET | `/market/listing/:id` | `market_get` | One listing by id |

## The MCP door's own routes

The `mcp` face (`vant mcp`, port 3457) is a different http server; it does not serve the REST rows. Its full surface:

| Method | Path | What |
|--------|------|------|
| GET | `/tools` | Legacy tool-list alias; returns the tool array directly (unwrapped), not the `{ tools: [...] }` object |
| GET | `/mcp/tools` | `{ tools: [...] }` - the catalog |
| POST | `/mcp/exec` | Execute a tool: `{ tool, args }`; credential-gated when `mcp.requireKey` is on (shared key or a valid habitat, guest, or operator seat token) |
| GET | `/mcp/events` | Sanitized, throttled SSE event tap (`/events` alias); 15s beat, pod cap 32 |
| GET | `/health` | `{ face: "mcp", version, status, timestamp }` |

---

## Related

- [Agora](/vant/operations/agora) - the signed crew bus between nodes
- [MCP Server](/vant/runtime/mcp) - running and securing the tool door
- [CLI Reference](/vant/reference/cli) - `vant api` and the `bin/api.js` utility CLI
- [Docker](/vant/integrations/docker) - containerized deployment of the server
