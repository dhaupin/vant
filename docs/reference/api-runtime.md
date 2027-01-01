---
version: 0.8.6
permalink: /reference/api-runtime
layout: default
title: Runtime API Reference
description: The runtime API reference - init, think, learn, remember, act, and state, with signatures and returns.
nav_order: 119
---

# Runtime API Reference

Programmatic API for the runtime module, `lib/vant.js`.

## Main Export

```javascript
const pkg = require('vant-os');
const vant = pkg.vant;   // the runtime module (lib/vant.js)
```

The package entry point is `index.js`. It exports the runtime module as `.vant` and exposes the main module objects directly (`brain`, `memory`, `search`, `storage`, `agents`, `mcp`, and others). It also re-exports `init`, `think`, `learn`, and `remember` at the top level. The other functions on this page (`act`, `actWithRetry`, `getState`) must be called on `pkg.vant`. The module name is `vant-os`; the plain `vant` package on npm is unrelated.

From a checkout without installing the package, use `require('./lib/vant')` for the runtime module, or `require('./index').vant`.

## Functions

### init(options)

Initialize the agent and its security, habitat, and brain layers.

```javascript
await vant.init({ name, role, id, debug })
```

| Param | Type | Default | What |
|-------|------|---------|------|
| name | string | `'Vant'` | Agent name (the brain identity can override it) |
| role | string | `'AI Agent'` | Agent role (the brain identity can override it) |
| id | string | auto | Agent ID |
| debug | boolean | `false` | Print startup diagnostics |

**Returns:** the agent state object (`id`, `name`, `role`, `version`, `session`, `context`, `goals`, `memory`, `tools`, `enabled`, `status`) or `{ error: 'Already <status>', state, code: 'CONFLICT' }` when the runtime is not stopped.

---

### think(query, opts)

Query the brain and hydrate matching islands.

```javascript
await vant.think(query, { topK, maxTokens, verbose })
```

| Param | Type | Default | What |
|-------|------|---------|------|
| query | string | required | Search query |
| topK | number | `10` | Results count |
| maxTokens | number | `2000` | Token budget passed to the brain search |
| verbose | boolean | `false` | Return the result object instead of text |

**Returns:** `{ query, triggers, insights, memories, islands, tokens, agent }` when `verbose` is true. Otherwise returns a readable summary string.

---

### learn(key, content, options?)

Store a learned document and memoize it.

```javascript
await vant.learn(key, content, { ttl, expiresAt })
```

| Param | Type | What |
|-------|------|------|
| key | string | `category/filename` (no slash: the key is the category and `default.md` is the file) |
| content | string | Content to store |
| options.ttl | number | TTL in milliseconds (clamped to 1 minute through 100 years) |
| options.expiresAt | Date | Absolute expiry; overrides `ttl` |

**Returns:** `{ success: true, key, ttl }`. An audit failure is emitted as `learn:audit:failed` and does not turn the completed write into an error.

---

### remember(key, content?, options?)

Store or recall a memory value.

```javascript
await vant.remember(key, content)   // store
await vant.remember(key)            // recall
```

| Param | Type | What |
|-------|------|------|
| key | string | Memory key |
| content | string? | Omit to recall |
| options.ttl | number | TTL in milliseconds |
| options.expiresAt | Date | Absolute expiry |

**Store returns:** `{ success: true, key, content, ttl }` once `memory/<key>.md` has landed. If that write fails the call answers
`{ success: false, persisted: false, persistError, key, content, ttl }` — the value stays cached for this process, but it was not saved.
**Recall returns:** the cached or brain-stored content string, or `undefined` on a miss.

---

### act(operation, opts)

Run an operation through the security chain, under the brain authorization lease and an in-process serializer.

```javascript
await vant.act(() => doWork(), { validation })
```

| Param | Type | Default | What |
|-------|------|---------|------|
| operation | function or value | required | Work to run (a value is returned as-is) |
| validation.schema | object | none | Optional VAF schema checked before execution |

**Returns:** `{ success: true, result, duration }`, or `{ error, code }` where `code` is `VAF_DENIED`, `RATE_LIMIT`, `ESCROW_LIMIT`, `LOCKED`, or `ERROR`. Rate and escrow refusals can also carry `retryAfterSeconds`.

The legacy `_timeout` and `_retries` option names are accepted but are not enforced by `act`. Use `actWithRetry` for retries.

---

### actWithRetry(operation, opts)

Retry `act` with exponential backoff.

```javascript
await vant.actWithRetry(() => doWork(), { retries: 3, backoff: 1000 })
```

This wrapper retries only when `act` throws. The normal operation-failure paths in `act` return `{ error, code: 'ERROR' }` instead of throwing, so a returned refusal ends the loop on the first try; only an unexpected throw reaches `retries`.

| Param | Type | Default | What |
|-------|------|---------|------|
| retries | number | `3` | Number of retries after the first attempt |
| backoff | number | `1000` | Base delay in milliseconds (`backoff * 2^i`) |

**Returns:** the `act` result, or `{ error, code: 'RETRY_EXHAUSTED' }`.

---

### getState()

Get the current agent state.

```javascript
vant.getState()
```

**Returns:** the agent state fields plus `uptime`, `memoizeSize`, and `lockStatus`.

---

### getStatus()

Get a summary of the runtime status.

```javascript
vant.getStatus()
```

**Returns:** `{ agent, version, enabled, brain, search, islands, mcp: { enabled, tools }, config }`.

---

## Lazy modules

The runtime module exposes lazy accessors. Property getters return the module object; function exports must be called.

```javascript
const pkg = require('vant-os');
const vant = pkg.vant;

vant.brain        // Brain module (getter)
vant.storage      // Storage module (getter)
vant.search       // Search module (getter)
vant.islands      // Islands module (getter)
vant.mcp          // MCP module (getter)
vant.agents       // Agents module (getter)
vant.msg          // Messaging module (getter)
vant.audit        // Audit module object

vant.config()     // Config module
vant.cache()      // In-process cache (memoize)
vant.memoize()    // Memoization helper
vant.lock()       // Brain-lock module
vant.sync()       // Sync module
vant.pipeline()   // Pipeline module
vant.habitat()    // Shared habitat instance (after init)
vant.nature()     // Shared nature instance (after init)
```

The runtime module has no `getBrain()`, `getSearch()`, `getIslands()`, `getLock()`, `getAudit()`, `getConfig()`, or `getMemoize()` exports. The properties and functions above are the public surface.

## Constants and state

```javascript
vant.version              // version string (for example '0.8.6')
vant.getState().status    // stopped | starting | running | dreaming | sleeping | stopping
```

There is no exported `VANT` version constant and no exported `AGENT_STATE` object. Use `vant.version` and `vant.getState()`.

## Error codes

| Code | What |
|------|------|
| `LOCKED` | Another agent holds the brain lease |
| `ERROR` | The operation threw inside `act` |
| `RETRY_EXHAUSTED` | `actWithRetry` used all retries |
| `VAF_DENIED` | Input validation refused the operation |
| `RATE_LIMIT` | QoS rate limit refused the operation |
| `ESCROW_LIMIT` | Escrow quota refused the operation |

---

## Related

- [Runtime](/vant/runtime/runtime) - the conceptual API overview
- [CLI](/vant/reference/cli) - the command surface over the same core
- [Errors](/vant/reference/errors) - interpreting thrown codes in code
