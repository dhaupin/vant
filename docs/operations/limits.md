---
version: 0.8.6
permalink: /operations/limits
layout: default
title: Size caps
nav_order: 71
description: The one size-cap policy for every door, stream and relayed payload, the caps that exist today, and the refusals each one answers.
---

# Size caps

> A cap that lives in one door is not a policy. A caller picks the door with the weakest number, and a relay forwards a payload the receiving door refuses. `lib/limits.js` holds the numbers and the one refusal path.

## Why one module

Each door grew its own ceiling: the REST door at 1 MiB, the MCP door at 1 MiB, the webhook receiver at 1 MiB, the traveler at 512 KiB of slots, the outbound transport at 32 MiB of response, and the stream shard at 90000 chars. Each number was correct on its own. The danger was the set: nothing said which door was cheapest, and nothing stopped a new door from starting at "unbounded".

`lib/limits.js` answers three questions in one place:

- what the cap is for a named surface, and which module owns that number,
- whether a payload is over the cap (one refusal, one code),
- which surfaces still have **no** cap, so nobody assumes one.

## The caps that exist today

These numbers come from the modules themselves. The census pin parses both sides and fails when they disagree, so a door that changes its cap cannot leave the policy behind.

| Surface | Cap | Unit | Door |
|---|---|---|---|---|
| `rest.body` | 1 MiB | bytes | the REST door (`lib/server.js`) |
| `rest.headers` | 16 KiB | bytes | the REST door (`lib/server.js`) - request line + header block |
| `rest.response` | 1 MiB | chars | the REST door (`lib/server.js`) - the serialized answer |
| `mcp.body` | 1 MiB | bytes | the MCP door (`lib/mcp.js`) |
| `webhook.body` | 1 MiB | bytes | the webhook receiver (`lib/webhooks.js`) |
| `traveler.slots` | 524288 | chars | a traveler packet's state slots (`lib/traveler.js`) |
| `provider.response` | 32 MiB | chars | a model provider response (`lib/remote.js`) |
| `network.response` | 32 MiB | chars | the shared outbound transport (`lib/network.js`) |
| `stream.shard` | 90000 | chars | one shard document of a stream queue (`lib/stream.js`) |
| `stream.queue` | 1000 | items | the live queue of one stream in one scope (`lib/stream.js`) |

## Units are not optional

A cap in bytes and a cap in chars are different caps. `Buffer.byteLength(text)` and `text.length` answer different numbers for any non-ASCII payload, so every surface names its unit and `enforce()` compares a measurement in that unit:

- **bytes** - raw protocol length, what `chunk.length` on a Buffer or a `Content-Length` header gives.
- **chars** - JavaScript string length (UTF-16 code units), what `body.length` and `JSON.stringify(value).length` give.
- **items** - a COUNT of rows, for a surface whose bound is depth rather than size. A queue depth cannot be measured in bytes or chars without serializing the whole queue on every write, so `stream.queue` names the count it actually grades.

## No uncapped surface remains

`UNCAPPED` is empty since `T1270-VANT-M4Q2Z`. The three rows that lived there are capped, and each says what a refusal looks like on the wire:

| Surface | Was | Now |
|---|---|---|
| `rest.headers` | Node's `--max-http-header-size` default was the only bound, and that is a PROCESS flag: one `--max-http-header-size=1m` raised it for every route. | 16 KiB enforced by the door itself. Over the cap answers **431** with `E_REST_HEADERS_TOO_LARGE` and the measured size, before routing. |
| `rest.response` | The door wrote `JSON.stringify(result)` straight to the socket, so a handler that serialized a whole brain wrote an unbounded body. | 1 MiB of chars, enforced before `writeHead`. Over the cap answers **413** with `LIMIT_EXCEEDED` and the surface name; the payload is never sent and never silently truncated. |
| `stream.queue` | Sharding bounded one document; nothing bounded the live queue, and the rate limiter bounds enqueue RATE, not the queued total. | 1000 rows per stream per scope. The enqueue past the cap returns a typed refusal (`LIMIT_EXCEEDED`, `surface: 'stream.queue'`, `queued`, `cap`) and adds no row. |

The mechanism stays: a new door that carries a payload with no number belongs in `UNCAPPED` with its reason, and `enforce()` refuses there rather than pretending a cap ran.

## Using the policy

```js
const limits = require('./lib/limits');

// throws a typed VantError when over the cap, returns the room left otherwise
const room = limits.enforce('rest.body', bodySize, { requestId });

// ask first, when a caller wants to answer before reading anything
const cap = limits.capOf('webhook.body').bytes;
```

| Code | Meaning |
|---|---|
| `LIMIT_EXCEEDED` | the measurement is over the cap (details carry surface, measured, cap, unit, source) |
| `LIMIT_UNKNOWN_SURFACE` | the surface name is not in the policy, so a typo cannot read as "no limit" |
| `LIMIT_UNCAPPED_SURFACE` | the surface has no cap yet, and the refusal names why |
| `LIMIT_MEASUREMENT_INVALID` | not a finite non-negative number, which is a broken probe, not a pass |

## What is wired today

The REST door, the MCP door and the relay hop read their number from this module. A door has no cap literal of its own to drift:

- `lib/server.js` and `lib/mcp.js` take the body cap from `capOf()`. A declared `Content-Length` over the cap answers **413 before one body byte is read**; a streamed body (no `Content-Length`) still stops at the cap.
- `lib/server.js` accepts an explicit `requestLimit` only as a **tightening**. An option above the policy is clamped to the policy, so a caller cannot pick the weakest door.
- `lib/api.js` caps the relay hop's outbound answer at 512 KiB (matching the relay edges), while the pod door-answer reader uses the `rest.body` 1 MiB cap. An answer over the cap is **refused** (`ok: false`, and the error names the cap); it is never returned as a silently truncated body.
- `lib/server.js` reads `rest.headers` and `rest.response` from the policy. The header block is measured from `rawHeaders` (request line plus framing) before routing and answered **431** over the cap; a handler answer is serialized once, measured, and answered **413** over the cap before `writeHead`, so nothing oversize reaches the socket. Both are measured the same way a mounted route's `.json()` answer is, because the route wrapper is a door writer too.
- `lib/stream.js` reads `stream.shard` and `stream.queue` from the policy. Sharding still splits a persisted queue under the shard cap; the enqueue now refuses past the depth cap instead of growing one stream without bound.

The webhook receiver, the traveler, the provider transport and the network transport still compare against their own number. The census test (`tests/limits-census.test.js`) lists each one with the exact call still to add, and fails when a door starts reading the policy without leaving that list.

This is a stated limit, not a finished control: the numbers are one policy, and the wiring lands door by door. Read the cap table as the set of ceilings, and `LIMIT_UNCAPPED_SURFACE` as the set of doors that have none (empty today).