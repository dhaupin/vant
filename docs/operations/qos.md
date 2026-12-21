---
version: 0.8.6
permalink: /operations/qos
layout: default
title: QoS
description: QoS - rate budgets, circuit breakers, and request costs across every door.
nav_order: 59
---

# QoS

Quality of Service features: rate limiting, throttling, circuit breaking, and bulkhead isolation.

## What

Vant includes built-in QoS features to protect against:

- Rate limiting - prevent API abuse
- Throttling - control call frequency
- Circuit breaking - fail fast on errors
- Bulkhead isolation - limit concurrency
- Debouncing - coalesce rapid calls

## Quick Start

Import QoS:

```javascript
const { QoS } = require('./lib/qos');
const qos = new QoS();
```

## Rate Limiter

Sliding-window rate limiting per client id, plus one global minute and hour window across all clients.

Create a rate limiter:

```javascript
const { RateLimiter } = require('./lib/qos');

const limiter = new RateLimiter({
    windowMs: 60000,      // 1 minute window
    maxPerMinute: 100,    // max requests per minute (default: 60)
    maxPerHour: 3600      // max requests per hour (default: 3600)
});

// Check an operation - returns true when admitted, false when a window is full
const allowed = await limiter.check('client-1', 'read');

// Inspect current settings + unique clients
console.log(limiter.getStatus());
```

`check(clientId, operation)` is async and returns `true` when admitted and `false` when a global or client minute or hour window is full. The global windows stop a caller from bypassing the cap by rotating client ids. It records the request when allowed and emits `qos:rate-limit` on the global and hourly refusals; the per-client minute refusal returns `false` without an event. The caller decides whether to throw. The `QoS` facade's `check()` throws `RATE_LIMIT_EXCEEDED` with `details.retryAfterSeconds`. There is no separate `isAllowed()`/`consume()` API. Reset a client with `limiter.reset(clientId)`.

Defaults come from `VANT_QOS_MAX_PER_MINUTE` (60), `VANT_QOS_MAX_PER_HOUR` (3600) and `VANT_QOS_WINDOW_MS` (60000) when options are omitted.

### Durations use the monotonic clock

Every window, timeout and uptime in this module is a duration ("how long since"), so the arithmetic runs on `clock.nowMono()`, never on the wall clock. A clock step therefore cannot empty a rate window for free or stretch a breaker's open window by the length of the step. Absolute stamps - a persisted breaker row's `lastFailure`, a `qos:rate-limit` event's `timestamp` - stay wall time, because they must survive the process; a row loaded from disk is compared with a clamped elapsed, so a backwards step reads as zero elapsed (still open) rather than a negative number that reopens early.

`qos.clockSkew()` reports `{totalMs, events, lastMs, lastDirection}`: how far this process has watched the wall move against monotonic time, clamped per event to 24h. A machine with a flapping clock is then visible instead of merely slow to recover. A clock source that answers `NaN` throws `E_CLOCK_SOURCE_INVALID` instead of poisoning a comparison (`NaN > timeout` is false for every timeout, which would be a breaker that never opens). The freshness half of the same problem - "is this nonce inside its TTL?" - still refuses through `lib/clock-guard.js`; see [The clock](/vant/operations/clock).

### Use with Sandbox

The sandbox wires rate limiters for you - read/write quotas become per-minute `RateLimiter`s:

```javascript
const sandbox = require('./lib/sandbox');

const s = sandbox.create({
    readQuota: 100,   // reads per minute
    writeQuota: 20    // writes per minute
});
```

### Options

| Option | Default | What |
|--------|---------|------|
| windowMs | 60000 | Time window (ms) |
| maxPerMinute | 60 | Max requests per minute |
| maxPerHour | 3600 | Max requests per hour |

## Circuit Breaker

Prevent cascade failures. When failures pile up, the circuit opens.

Create a circuit breaker:

```javascript
const { CircuitBreaker } = require('./lib/qos');

const breaker = new CircuitBreaker({
    threshold: 5,    // open after 5 failures (default: 5)
    timeout: 60000   // recovery window (default: 60s)
});
```

### States

| State | What |
|-------|------|
| CLOSED | Normal operation |
| OPEN | Failing - calls are refused until the timeout elapses |

In the default mode, an OPEN breaker rejects calls until `timeout` has elapsed; `execute()` then closes it, while `recordSuccess()` and `reset()` close it immediately. `mode: 'full'` adds per-provider state with exponential backoff, optional persistence, and a retry once the backoff expires; a successful call then closes that provider's breaker.

### Record Outcomes

The breaker does not wrap your function - you record outcomes:

```javascript
const breaker = new CircuitBreaker({ threshold: 5 });

if (breaker.isClosed('api')) {
    try {
        await fetch('https://api.example.com/data');
        breaker.recordSuccess('api');
    } catch (e) {
        breaker.recordFailure('api');  // 5th failure opens the circuit
    }
} else {
    console.log('Circuit open for api');
}
```

Calling a gated operation while open throws a retryable `SANDBOX_CIRCUIT_OPEN` error.

### Inspect

```javascript
breaker.getState();        // default: 'CLOSED' | 'OPEN'; full mode: { providers }
breaker.getStatus('api');  // status object; in full mode this names the key's row
breaker.reset('api');      // clear failures (and close the breaker)
```

## Bulkhead

Limit concurrent operations.

Create a bulkhead:

```javascript
const { Bulkhead } = require('./lib/qos');

const bulkhead = new Bulkhead({
    concurrency: 5    // max concurrent (default: 10)
});
```

### Run

Execute through the bulkhead - excess calls queue instead of failing:

```javascript
const result = await bulkhead.run(async () => {
    return await doHeavyOperation();
});
```

There is no `execute()` method or `BULKHEAD_REJECTED` rejection: calls beyond `concurrency` wait in the queue until a slot frees up. The queue has no depth cap here. For the bounded per-surface registry with typed `E_SHED` refusals, see [Bulkheads](/vant/operations/bulkheads).

### Options

| Option | Default | What |
|--------|---------|------|
| concurrency | 10 | Max concurrent |

## Throttler

Control call frequency.

Create a throttler:

```javascript
const { Throttler } = require('./lib/qos');

const throttler = new Throttler({
    limit: 10,     // max 10 calls
    window: 1000   // per 1 second
});
```

### Wrap

Wrap a function:

```javascript
const throttled = throttler.throttle(myFunction);

// Only first 10 calls per second execute
throttled();
throttled();
```

### Stats

Get throttler stats:

```javascript
console.log(throttler.stats());
// { tracked: 5, uptime: 5000 }
```

## Debouncer

Coalesce rapid calls.

Create a debouncer:

```javascript
const { Debouncer } = require('./lib/qos');

const debouncer = new Debouncer({
    wait: 100  // wait 100ms before executing
});
```

### Wrap

Wrap a function:

```javascript
const debounced = debouncer.debounce(myFunction, 150);

// Calls within 150ms get coalesced
debounced(arg1);  // queued
debounced(arg2); // replaced
debounced(arg3);  // replaced - only last runs after 150ms
```

### Cancel

Cancel the pending call for a function:

```javascript
debouncer.cancel(myFunction);
```

## Combined Usage

Use multiple QoS primitives together:

```javascript
const { RateLimiter, CircuitBreaker, Bulkhead } = require('./lib/qos');

const limiter = new RateLimiter({ windowMs: 60000, maxPerMinute: 50 });
const breaker = new CircuitBreaker({ threshold: 5 });
const bulkhead = new Bulkhead({ concurrency: 3 });

async function apiCall(url, clientId) {
    // 1. Rate limit (returns false when either window is full)
    if (!(await limiter.check(clientId, 'api'))) throw new Error('Rate limit exceeded');
    
    // 2. Bulkhead the concurrency, breaker-guard the failures
    if (!breaker.isClosed('api')) throw new Error('Circuit open');
    return bulkhead.run(() => fetch(url));
}
```

The `QoS` facade class combines the three for server pipelines - see `getLayerStatus()` / `check(clientId, operation)` on it.

## Integration

QoS integrates with sandbox:

```javascript
const sandbox = require('./lib/sandbox');

const s = sandbox.create({
    maxConcurrent: 3,
    readQuota: 100,
    writeQuota: 20
});
```

See [Sandbox](/vant/security/sandbox) for details.

---

## Related

- [Sandbox](/vant/security/sandbox) - Execution isolation
- [Security](/vant/security/) - VAF and encryption
- [REST API](/vant/reference/rest-api) - HTTP server with QoS