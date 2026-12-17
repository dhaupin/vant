---
version: 0.8.6
permalink: /operations/bulkheads
layout: default
title: Bulkheads
nav_order: 72
description: The four named bulkheads, the caps and their reasons, the shed policy, the wired surface, and the measured call sites still to wire.
---

# Bulkheads

> A bulkhead is only isolation if it is *separate*. Four surfaces sharing one
> queue look protected and are not: a wedged provider takes the storage slots
> with it. `lib/bulkhead.js` keeps one primitive per surface, caps the queue,
> and refuses with a typed shed instead of growing.

## The primitive, and the one thing it lacked

`lib/qos.js` already has `Bulkhead`: a concurrency cap that queues the rest.
The primitive was honest but unbounded - `run()` queued forever, and every
queue entry holds a closure over its payload, so a slow provider converted
"slow" into "out of memory". `lib/bulkhead.js` does not write a second
primitive. It wraps the existing one, one instance per surface, and adds a
bounded queue, a typed shed, and counts.

## The map

| surface | `concurrency` | `queue` | shed policy | what sheds, and why that is the right answer |
| --- | --- | --- | --- | --- |
| `provider` | `8` | `32` | refuse `E_SHED` | An LLM or embed call holds a socket, a response stream and a timer for seconds. 8 in flight keeps the socket table and memory bounded under a burst, and still lets one agent's parallel tool calls proceed without queueing. 32 waiting covers a burst of 40; the 41st sheds. |
| `mesh` | `8` | `16` | refuse `E_SHED` | Sends are small, but a wedged peer holds its slot until the transport timeout (~10s in `lib/network.js`). 8 slots tolerate 8 wedged peers, and 16 waiting absorbs a re-announce. |
| `storage` | `16` | `64` | refuse `E_SHED` | Local disk is fast but the device queue is real. 16 positions keep it busy. This queue is the largest of the four because a shed here is a lost write, and the payloads are small. |
| `webhooks` | `4` | `32` | refuse `E_SHED` | Delivery targets are third-party URLs the operator does not control; a slow or hostile endpoint holds its slot for the full timeout. 4 keeps one bad consumer out of the outbound pool, and 32 waiting lets a batch ride out a slow consumer. |

**One shed policy, four reasons.** Every surface refuses rather than drops. A
dropped write is data loss, a dropped webhook is a lost event, and a dropped
provider call returns nothing to the producer that could retry. A refusal is
visible, counted, and the producer decides.

## What a shed looks like

```js
const bulkheads = require('./lib/bulkhead');

try {
    const answer = await bulkheads.run('provider', () => provider.chat(prompt));
} catch (e) {
    if (e.code === 'E_SHED') {
        // e.retryable === true, e.statusCode === 429 (status table; Retry-After 1s)
        // e.details = { surface: 'provider', concurrency: 8, queueCap: 32, depth: 32 }
    }
    throw e;
}
```

The refusal names the surface, the cap and the depth at the moment of the shed,
so a log line answers "was it slow or was it saturated" without a second query.
A shed increments `shed` on its surface; a task that throws increments `failed`
and rethrows **as itself** (no wrapping), and releases its slot.

## Counts, for a metrics reader

`counts()` returns one frozen row per surface, with bounded label values (the
four fixed names - no user input reaches a label):

```js
{
  provider: { surface: 'provider', concurrency: 8, queueCap: 32,
              running: 0, queued: 0, admitted: 12, shed: 0, completed: 12, failed: 0 },
  /* mesh, storage, webhooks */
}
```

`registry().shedTotal()` is the one number to alert on. A shed rate that stays
above zero means a surface is undersized for the load or a dependency is
hanging - and a shed rate that goes to zero after being non-zero is worth a
look too, because it can mean the surface stopped being used at all.

## The pins that make this a property

`tests/bulkhead.test.js` (12 pins) fails on the shapes that look right:

- **P1 / P6** - four *distinct* primitives, and a saturated `provider` while
  `storage` still serves with zero queue depth. A registry that shares one
  semaphore fails both.
- **P2** - the caps in code match the table above. A cap change is a policy
  change, and it must move the row.
- **P3 / P4** - the concurrency cap holds, and the cap+1 waiting call sheds
  typed (`E_SHED`, `retryable`, `429`, `details.depth === cap`) instead of
  being accepted.
- **P5** - three sheds are counted, and after the queue drains the surface
  serves again with `running === 0` and `depth === 0`. A leaked slot wedges the
  surface shut, which is the bug the primitive's own census found once already.
- **P7 / P9** - a task's error rethrows as itself and leaks no slot; a
  non-function is refused before it can occupy one, and is not counted as
  admitted.
- **P10** - the label set is fixed. Anything free-form in a row would be an
  unbounded label.

## Wired (2026-12-13)

**webhooks** - `lib/webhooks.js` `send()` and `sendWebhook()` both run their
outbound fetch through `bulkheads.run('webhooks', ...)`. A saturated surface
refuses with `E_SHED` before a socket opens. `send()` rethrows the shed (a
saturation is not a delivery failure) and `sendWebhook()` reports it as
`{ ok: false, code: 'E_SHED' }`. Pins: `tests/bulkhead-wiring.test.js` W1-W4,
and all four fail if the wrap is removed.

## Not wired yet (measured, 2026-12-11)

The remaining sites, found by searching `lib/` for the outbound and write
paths. Every line below still bypasses the registry:

**provider** (7 sites, 3 packages + 1 inline fetch)
- `lib/remote.js:200` - the provider API request (timeout and size caps live here)
- `lib/embedders/openai.js:39`, `:70` - embed requests
- `lib/connectors/mycelium.js:74` - connector request
- `lib/connectors/pinecone.js:149` - vector upsert/query
- `lib/connectors/s3.js:250`, `:367` - signed S3 requests
- `lib/brain.js:2250` - inline `fetch` with no deadline (tracked separately)

**mesh**
- `lib/crew-bus.js:573` - the crew bus send
- `lib/api.js:1367`, `:1782` - relay and remote calls
- `lib/mcp.js:5459` - the MCP outbound fetch

**storage**
- `lib/storage/shared.js:496` (`writeJson`) and the storage writes beneath
  `lib/storage/` - a write path that is already awaited, so wrapping it is a
  call-site change, not a redesign

**webhooks** - wired (see above).

Wiring the rest is a call-site change in files this module does not own. Until
then, their counts read zero and their caps bind nothing: this page is the map,
`tests/bulkhead.test.js` proves the machinery, and
`tests/bulkhead-wiring.test.js` proves the one surface that is deployed.

## Also not covered

- **Per-tenant bulkheads.** One `provider` budget is shared by every agent in
  the process. A single tenant with a large burst can shed another tenant's
  call. Per-actor caps need the actor in the key, and that key would be an
  unbounded label - it needs a bounded actor registry first.
- **Timeouts.** A slot is held for as long as the wrapped call runs. The
  bulkhead does not impose a deadline; the transport's own timeout does.
  `lib/remote.js:200` already has one; the inline `lib/brain.js:2250` fetch
  does not.
- **Priority.** The queue is FIFO. A metadata write and a brain write wait in
  the same line.
