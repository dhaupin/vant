---
version: 0.8.6
permalink: /operations/network
layout: default
title: Network
description: Network - fetch, retry, latency, domain allowlist, SSRF controls, and circuit state.
nav_order: 60
---

# Network

Network layer for external connections (lib/network.js).

## What

The network layer handles HTTP/HTTPS communication:

- Fetch with timeout, cache, circuit breaker and SSRF controls (`fetch`, `fetchJson`)
- Retry wrapper with exponential backoff (`retry`)
- Latency tracking (`measureLatency`, `getLatencyStats`)
- Domain whitelist (`setAllowedDomains` / `isDomainAllowed`)
- Online state (`isOnline`, `checkOnline`)

Circuit breaking lives in `lib/qos.js` (`CircuitBreaker`). This module keeps its own in-memory GET response cache (`network.cache` is on by default; TTL comes from `network.cacheTTL`, default 60 seconds). Credential-bearing requests bypass the cache.

## Quick Start

Import network:

```javascript
const network = require('./lib/network');
```

## Fetch

Make HTTP requests - `fetch` resolves to the response BODY STRING on 2xx and rejects on non-2xx (there is no `{ json, status }` wrapper):

```javascript
const body = await network.fetch('https://api.example.com/data');
// body is a string; parse JSON yourself or use fetchJson

const data = await network.fetchJson('https://api.example.com/data');
// fetchJson refuses a body that does not parse (NETWORK_BAD_JSON),
// so a caller never reads properties off an HTML error page
```

### Options

Configure fetch:

```javascript
const response = await network.fetch('https://api.example.com/data', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'value' }),
    timeout: 30000,          // per-request timeout
    cache: true,             // GET responses are cached (default)
    circuit: true,           // route through the circuit breaker (default)
    system: false            // true opts system-initiated calls out of
                             // the per-call sandbox canNetwork gate
});
```

Redirects (3xx + Location) are followed automatically, and every hop is a new URL: the domain allowlist and the DNS/IP wall run again on it, up to `MAX_REDIRECTS` (10). An HTTPS request refuses a redirect to plain HTTP (`NETWORK_BLOCKED`), and a cross-origin hop strips credential-bearing headers before the next request.

`skipDomainCheck` is a trust decision about the URL **you** name. A hop does not inherit it, because an open redirect on a peer you trust must not admit an address you never named. An allowlisted target passes the wall, so an allowlisted chain still works. `tests/ssrf-redirect-hops.test.js` pins this.

## Retry

Retry is a separate export that wraps any function with exponential backoff (there is no `fetchWithRetry`):

```javascript
const result = await network.retry(
    () => network.fetch('https://api.example.com/data'),
    { retries: 3, backoff: 1000, maxBackoff: 30000 }  // 1s, 2s, 4s...
);
// throws the last error when retries are exhausted
```

## Latency

Track API latency:

```javascript
const stats = network.getLatencyStats();
console.log(stats);  // { avg, min, max, samples } from measureLatency() samples

await network.measureLatency('https://api.example.com');
```

## Online Check

Check if online:

```javascript
const online = await network.checkOnline();
console.log(online); // true | false
```

(`isOnline()` reads the cached flag; `checkOnline()` probes.)

## Domain Restrictions

Whitelist allowed domains:

```javascript
network.setAllowedDomains(['api.github.com', 'api.openai.com']);

const allowed = network.isDomainAllowed('https://api.github.com/user');
console.log(allowed);      // true
console.log(network.getAllowedDomains());
```

## Circuit Breaker

Network routes external calls through a circuit breaker (shared with QoS):

```javascript
const stats = network.getCircuitStatus();
console.log(stats.state);  // one row per origin: { failures, open, backoff, lastFailure }

const one = network.getCircuitStatus('https://api.example.com');
console.log(one.state.state);  // 'open' | 'closed' | 'unknown'
```

Network runs the breaker in full mode with one row per origin. After repeated failures an origin opens; it uses exponential backoff (1s base, 30s ceiling) and retries when the backoff expires. A successful call closes that origin's breaker. `fetch` throws `NETWORK_CIRCUIT_OPEN` while an origin is open. Internal/reserved addresses are additionally guarded by `resolveAndCheckIP` (SSRF gate). The IPv6 internal set covers loopback, ULA (`fc00::/7`), link-local (`fe80::/10`), deprecated site-local (`fec0::/10`) and multicast (`ff00::/8`), and the private-LAN carve-out never admits site-local.

---

## Integration

Network integrates with sandbox: when the sandbox denies `canNetwork`, per-call fetches are refused (system-initiated calls can opt out with `system: true`). Domain restrictions are enforced inside network.js on every request plus an IP-resolution SSRF gate:

```javascript
network.setAllowedDomains(['api.github.com']);

await network.fetch('https://evil.com');
// refused by the domain whitelist
```

See [Security](/vant/security/) for details.

---

## Related

- [Sandbox](/vant/security/sandbox) - Execution isolation
- [REST API](/vant/reference/rest-api) - HTTP server
- [Security](/vant/security/) - VAF and encryption